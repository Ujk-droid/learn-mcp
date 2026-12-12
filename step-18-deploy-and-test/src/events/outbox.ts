import type { TenantQuery } from "../db/client";
import type { EventName, OrderCreated } from "./catalog";

/**
 * Step 15: the TRANSACTIONAL OUTBOX (migration 0016).
 *
 * recordOrderEvents runs INSIDE the transaction that saves the order
 * (insertOrder, called by create_order, submit_draft and the import
 * consumer), so the event and the order commit or roll back together:
 *   - a refused or rolled-back order never sends an event;
 *   - a saved order always has one, even if the Worker stops right after
 *     the commit: polls read the outbox directly, and the publisher (a
 *     queue consumer, publish.ts) delivers what is still unpublished.
 *
 * Every query here runs through forTenant's TenantQuery, so the company is
 * $1 and row-level security keeps each company to its own events.
 */

/** Who caused the event: the step 7 tenant envelope, minus the company (that's $1). */
export interface EventActor {
  userId: string;
  requestId: string;
}

/**
 * ONE statement per order (one round trip, inside the order's transaction):
 *   1. insert order.created;
 *   2. read the company's monthly threshold (its default if unset) and the
 *      month's total, which already includes this order (same transaction);
 *   3. if this order took the month from below the threshold to at or above
 *      it, insert sales.threshold_reached.
 * One statement matters: a bulk import saves up to 50 orders per
 * transaction, and four round trips per order made a batch four times slower.
 *
 * "Once per month and threshold": the dedupe key is month + threshold, and
 * the outbox has a unique key on it. Two orders committed at the same moment
 * can BOTH see the month cross (each sees only its own new order); the
 * second insert then does nothing, so the event is still written once.
 *
 * $2 order.created dedupe key, $3 its payload, $4 actor, $5 request id,
 * $6 order date, $7 order total, $8 order ref, $9 default threshold.
 */
const RECORD_ORDER_EVENTS = `
  WITH created AS (
    INSERT INTO event_outbox (org_id, name, dedupe_key, payload, actor_user_id, request_id)
    VALUES ($1, 'order.created', $2, $3::jsonb, $4, $5)
    ON CONFLICT (org_id, dedupe_key) DO NOTHING
    RETURNING 1
  ),
  setting AS (
    SELECT coalesce(
             (SELECT monthly_sales_threshold FROM company_settings WHERE org_id = $1),
             $9::numeric
           ) AS threshold
  ),
  month AS (
    SELECT coalesce(sum(oi.quantity * oi.unit_price), 0)::numeric(14, 2) AS total
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1
       AND o.order_date >= date_trunc('month', $6::date)
       AND o.order_date <  date_trunc('month', $6::date) + interval '1 month'
  )
  INSERT INTO event_outbox (org_id, name, dedupe_key, payload, actor_user_id, request_id)
  SELECT $1,
         'sales.threshold_reached',
         'sales.threshold_reached:' || to_char($6::date, 'YYYY-MM') || ':' || setting.threshold::text,
         jsonb_build_object(
           'month', to_char($6::date, 'YYYY-MM'),
           'total', month.total::float8,
           'threshold', setting.threshold::float8,
           'order_ref', $8::text
         ),
         $4, $5
    FROM setting, month
   WHERE setting.threshold > 0
     AND month.total >= setting.threshold
     AND month.total - $7::numeric < setting.threshold
  ON CONFLICT (org_id, dedupe_key) DO NOTHING
  RETURNING (SELECT count(*) FROM created)::int AS created`;

/** The company default when no admin set one (src/tenant/settings.ts DEFAULT_SETTINGS). */
export const DEFAULT_MONTHLY_THRESHOLD = 10_000;

/** Writes order.created for a just-inserted order, and sales.threshold_reached if it crossed the month's threshold. */
export async function recordOrderEvents(
  query: TenantQuery,
  actor: EventActor,
  order: { orderId: string } & OrderCreated,
): Promise<void> {
  const { orderId, ...data } = order;
  await query(RECORD_ORDER_EVENTS, [
    `order.created:${orderId}`,
    JSON.stringify(data),
    actor.userId,
    actor.requestId,
    order.order_date,
    order.total,
    order.order_ref,
    DEFAULT_MONTHLY_THRESHOLD,
  ]);
}

/** One stored event, as polls, the fallback tool and the publisher read it. */
export interface StoredEvent {
  seq: string; // bigint comes back as text
  event_id: string;
  name: EventName;
  payload: Record<string, unknown>;
  occurred_at: string;
}

const EVENT_COLUMNS = `seq::text AS seq, event_id::text AS event_id, name, payload,
       to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at`;

// Events AFTER a position, oldest first, up to the settle line (see pollEvents).
// $2 name, $3 after seq, $4 min total or NULL, $5 not older than (seconds) or NULL, $6 settle seconds, $7 limit.
const EVENTS_AFTER = `
  SELECT ${EVENT_COLUMNS}
    FROM event_outbox
   WHERE org_id = $1
     AND name = $2
     AND seq > $3::bigint
     AND ($4::float8 IS NULL OR (payload->>'total')::float8 >= $4::float8)
     AND ($5::float8 IS NULL OR occurred_at >= now() - make_interval(secs => $5::float8))
     AND occurred_at <= now() - make_interval(secs => $6::float8)
   ORDER BY seq
   LIMIT $7`;

// The newest settled position: where a poll with cursor null starts ("from now").
const SETTLED_HEAD = `
  SELECT coalesce(max(seq), 0)::text AS seq
    FROM event_outbox
   WHERE org_id = $1
     AND occurred_at <= now() - make_interval(secs => $2::float8)`;

/**
 * Why a "settle" time: seq numbers are handed out when an event is
 * INSERTED, but become visible when its transaction COMMITS, and a longer
 * transaction (an import batch) can commit after a shorter one with a
 * higher seq. A cursor that jumped past the higher seq would then skip the
 * lower one for ever. So polls only read events older than the settle time
 * (EVENTS_SETTLE_SECONDS, longer than any order transaction), and a cursor
 * never passes an event that might still be committing.
 */
export async function pollEvents(
  query: TenantQuery,
  options: { name: EventName; after: string | null; minTotal: number | null; maxAgeSeconds: number | null; settleSeconds: number; limit: number },
): Promise<{ events: StoredEvent[]; head: string }> {
  const [head] = await query<{ seq: string }>(SETTLED_HEAD, [options.settleSeconds]);
  if (options.after === null) return { events: [], head: head?.seq ?? "0" };
  const events = await query<StoredEvent>(EVENTS_AFTER, [
    options.name,
    options.after,
    options.minTotal,
    options.maxAgeSeconds,
    options.settleSeconds,
    options.limit,
  ]);
  return { events, head: head?.seq ?? "0" };
}

// The fallback tool's question: recent events, newest first. $2 name or NULL, $3 hours, $4 limit.
const RECENT_EVENTS = `
  SELECT ${EVENT_COLUMNS}
    FROM event_outbox
   WHERE org_id = $1
     AND ($2::text IS NULL OR name = $2)
     AND occurred_at >= now() - make_interval(hours => $3::int)
   ORDER BY seq DESC
   LIMIT $4`;

export async function recentEvents(query: TenantQuery, options: { name: EventName | null; hours: number; limit: number }): Promise<StoredEvent[]> {
  return query<StoredEvent>(RECENT_EVENTS, [options.name, options.hours, options.limit]);
}

// ---- The publisher's side (publish.ts) ------------------------------------

// The oldest unpublished events, locked so two publishers never take the same ones.
const UNPUBLISHED = `
  SELECT ${EVENT_COLUMNS}
    FROM event_outbox
   WHERE org_id = $1
     AND published_at IS NULL
   ORDER BY seq
   LIMIT $2
   FOR UPDATE SKIP LOCKED`;

const MARK_PUBLISHED = `
  UPDATE event_outbox SET published_at = now()
   WHERE org_id = $1 AND seq = ANY($2::bigint[])`;

export async function takeUnpublished(query: TenantQuery, limit: number): Promise<StoredEvent[]> {
  return query<StoredEvent>(UNPUBLISHED, [limit]);
}

export async function markPublished(query: TenantQuery, seqs: string[]): Promise<void> {
  if (seqs.length > 0) await query(MARK_PUBLISHED, [seqs]);
}

const ONE_EVENT = `SELECT ${EVENT_COLUMNS} FROM event_outbox WHERE org_id = $1 AND event_id = $2::uuid`;

/** One event by its id, for a delivery. Another company's id simply isn't found (row-level security). */
export async function findEvent(query: TenantQuery, eventId: string): Promise<StoredEvent | null> {
  const [row] = await query<StoredEvent>(ONE_EVENT, [eventId]);
  return row ?? null;
}
