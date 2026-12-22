import { findBillingCompany, forTenant, type TenantTx } from "../db/client";
import { recordAudit } from "../security/guard";
import { tenantForService } from "../tenant/context";
import { forgetPlan, type PlanId, PLANS } from "../tenant/plan";
import { verifyStripeSignature } from "./stripe";

/**
 * Step 20: POST /stripe/webhook, Stripe telling us a payment completed or a
 * subscription ended. The ONLY thing that changes a company's plan.
 *
 * 1. SIGNATURE. Verified before anything is read (src/billing/stripe.ts).
 * 2. WHICH COMPANY. From OUR record: the session id the server stored when it
 *    created the Checkout session (or, for a cancellation, the subscription
 *    id stored when that checkout completed), through the narrow lookup in
 *    src/db/client.ts. Never from metadata, client_reference_id or anything
 *    else in the event: a session recorded for company A can only ever
 *    change company A.
 * 3. ONCE. The event id is stored (stripe_events) in the same transaction
 *    as the change; a redelivery finds it and changes nothing.
 * 4. IN ORDER. Stripe may deliver events out of order. The company's row
 *    keeps the `created` time of the last event applied, and an OLDER event
 *    is recorded as stale and ignored, so it can't undo a newer one.
 * 5. NO PERSON. It runs under the service identity "service:billing", and
 *    the audit log says so. forTenant still sets the company it found, so
 *    row-level security keeps every write to that one company.
 *
 * Answers 2xx for anything handled or deliberately ignored (so Stripe
 * stops retrying), 400 for a bad signature or body, 500 only when our
 * database failed (so Stripe retries later).
 */

export const BILLING_SERVICE_USER = "service:billing";

type StripeEvent = { id: string; type: string; created: number; data: { object: Record<string, unknown> } };

function parseEvent(raw: string): StripeEvent | null {
  try {
    const e = JSON.parse(raw) as Partial<StripeEvent>;
    if (typeof e.id !== "string" || typeof e.type !== "string" || typeof e.created !== "number" || typeof e.data?.object !== "object") return null;
    return e as StripeEvent;
  } catch {
    return null;
  }
}

export type WebhookOutcome = "applied" | "duplicate" | "stale" | "ignored" | "unknown_company";

export async function handleStripeWebhook(request: Request): Promise<Response> {
  const raw = await request.text();
  if (!(await verifyStripeSignature(raw, request.headers.get("stripe-signature")))) {
    return json(400, { error: "invalid_signature" });
  }
  const event = parseEvent(raw);
  if (!event) return json(400, { error: "invalid_event" });

  try {
    const outcome = await applyStripeEvent(event);
    return json(200, { received: true, outcome });
  } catch (error) {
    console.error("Stripe webhook failed", { eventType: event.type, name: error instanceof Error ? error.name : "unknown" });
    return json(500, { error: "try_again" });
  }
}

/** Applies one verified event. Exported for the tests, which drive it through the real route too. */
export async function applyStripeEvent(event: StripeEvent): Promise<WebhookOutcome> {
  const object = event.data.object;
  let lookup: { kind: "session" | "subscription"; id: string } | null = null;
  if (event.type === "checkout.session.completed" && typeof object.id === "string") lookup = { kind: "session", id: object.id };
  if (event.type === "customer.subscription.deleted" && typeof object.id === "string") lookup = { kind: "subscription", id: object.id };
  if (!lookup) return "ignored"; // an event type we don't act on

  const orgId = await findBillingCompany(lookup.kind, lookup.id);
  if (!orgId) {
    // Not a session or subscription this server created: nothing to change, and retrying won't help.
    console.error("Stripe event for an unknown session or subscription", { eventType: event.type });
    return "unknown_company";
  }
  const where = await tenantForService(orgId);
  if (!where) return "unknown_company";
  const tenant = { ...where, userId: BILLING_SERVICE_USER, role: "manager" as const, clientId: "stripe", requestId: event.id.slice(0, 64) };

  const outcome = await forTenant(tenant, (tx) =>
    event.type === "checkout.session.completed"
      ? applyCheckout(tx, event, lookup.id, typeof object.subscription === "string" ? object.subscription : null)
      : applyCancellation(tx, event, lookup.id),
  );
  // After COMMIT: the next tool call reads the new plan from Neon.
  if (outcome === "applied") await forgetPlan(tenant);
  await recordAudit(tenant, "stripe_webhook", outcome === "applied" ? "ok" : "refused", 0);
  return outcome;
}

const RECORD_EVENT = `
  INSERT INTO stripe_events (org_id, event_id, type, created, outcome)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (org_id, event_id) DO NOTHING
  RETURNING event_id`;
const LAST_APPLIED = `SELECT last_event_created::float8 AS created, stripe_subscription_id FROM company_plans WHERE org_id = $1 FOR UPDATE`;
const SESSION_PLAN = `SELECT plan_id FROM checkout_sessions WHERE org_id = $1 AND session_id = $2`;
const SET_PLAN = `
  INSERT INTO company_plans (org_id, plan_id, monthly_calls, background_work, status, stripe_subscription_id, last_event_created, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, now())
  ON CONFLICT (org_id) DO UPDATE
    SET plan_id = EXCLUDED.plan_id, monthly_calls = EXCLUDED.monthly_calls,
        background_work = EXCLUDED.background_work, status = EXCLUDED.status,
        stripe_subscription_id = EXCLUDED.stripe_subscription_id,
        last_event_created = EXCLUDED.last_event_created, updated_at = now()`;
const SESSION_DONE = `UPDATE checkout_sessions SET completed_at = now() WHERE org_id = $1 AND session_id = $2`;

/**
 * Records the event (or finds it was already applied) and decides whether
 * it's newer than the last one applied. Locks the company's plan row, so two
 * deliveries at once take turns.
 */
async function begin(tx: TenantTx, event: StripeEvent): Promise<{ go: false; outcome: WebhookOutcome } | { go: true; subscription: string | null }> {
  const [last] = await tx.query<{ created: number; stripe_subscription_id: string | null }>(LAST_APPLIED);
  const stale = last !== undefined && event.created < last.created;
  const inserted = await tx.query(RECORD_EVENT, [event.id, event.type.slice(0, 100), event.created, stale ? "stale" : "applied"]);
  if (inserted.length === 0) return { go: false, outcome: "duplicate" };
  if (stale) return { go: false, outcome: "stale" };
  return { go: true, subscription: last?.stripe_subscription_id ?? null };
}

async function applyCheckout(tx: TenantTx, event: StripeEvent, sessionId: string, subscriptionId: string | null): Promise<WebhookOutcome> {
  const start = await begin(tx, event);
  if (!start.go) return start.outcome;
  // The plan the SERVER recorded for this session, never what the event says.
  const [session] = await tx.query<{ plan_id: string }>(SESSION_PLAN, [sessionId]);
  if (!session) return "unknown_company";
  const plan = PLANS[session.plan_id as PlanId];
  if (!plan) return "unknown_company";
  await tx.query(SET_PLAN, [plan.planId, plan.monthlyCalls, plan.backgroundWork, "active", subscriptionId, event.created]);
  await tx.query(SESSION_DONE, [sessionId]);
  return "applied";
}

async function applyCancellation(tx: TenantTx, event: StripeEvent, subscriptionId: string): Promise<WebhookOutcome> {
  const start = await begin(tx, event);
  if (!start.go) return start.outcome;
  // Only the subscription the company is on now: an old, replaced one ending changes nothing.
  if (start.subscription !== subscriptionId) return "ignored";
  const free = PLANS.free;
  await tx.query(SET_PLAN, [free.planId, free.monthlyCalls, free.backgroundWork, "canceled", subscriptionId, event.created]);
  return "applied";
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
