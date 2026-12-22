import { env } from "cloudflare:workers";
import { inSpan } from "../observability/trace";
import { z } from "zod";
import { forTenant } from "../db/client";
import { loadAccess, tenantForService, type TenantContext } from "../tenant/context";
import { envelopeFor, parseEnvelope } from "../tenant/envelope";
import { isEventName, matches } from "./catalog";
import { checkCallbackUrl } from "./callback-url";
import { companyEvents, type Subscription } from "./company-events";
import { findEvent, markPublished, takeUnpublished, type StoredEvent } from "./outbox";
import { messageId, postSigned } from "./webhook";

/**
 * Step 15: from the outbox to webhooks, through a Queue.
 *
 *   order saved ──(same transaction)──▶ event_outbox
 *        │ after commit: publishSoon()
 *        ▼
 *   events queue: { kind: "publish", envelope }
 *        │ publishCompany(): unpublished events × the company's webhook
 *        │ subscriptions, one "deliver" message each, then mark published
 *        ▼
 *   events queue: { kind: "deliver", envelope, subscriptionId, eventId, webhookId }
 *        │ deliverOne(): re-check the subscriber, re-check the URL,
 *        │ claim (duplicate guard), signed POST, done or retry
 *        ▼
 *   the client's webhook endpoint
 *
 * Neither create_order nor the import waits for a client: they only send a
 * tiny "publish" message. A slow or broken endpoint holds up its own
 * delivery messages, which the queue retries, and nothing else.
 *
 * Every message carries the tenant envelope (orgId, userId, requestId), and
 * nothing is read or sent for a company other than the envelope's.
 */

export const EVENTS_QUEUE = "learn-mcp-step-20-events";
export const EVENTS_DLQ = "learn-mcp-step-20-events-dlq";

/**
 * Step 18: staging's queues have other names (learn-mcp-step-18-staging-events),
 * so the consumer recognises a queue by the END of its name, which both
 * environments share, rather than by the production name above.
 */
export const isEventsQueue = (queue: string): boolean => /-events(-dlq)?$/.test(queue);

/** How many unpublished events one publish message handles (it sends another if there are more). */
const PUBLISH_BATCH = 50;

const uuid = z.string().regex(/^[0-9a-f-]{36}$/);
const envelope = z.object({ orgId: z.string(), userId: z.string(), requestId: z.string() });

export const eventsMessageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("publish"), envelope }),
  z.object({
    kind: z.literal("deliver"),
    // The SUBSCRIBER's envelope: the user the delivery is for, re-checked before the POST.
    envelope,
    subscriptionId: z.string().regex(/^sub_[0-9a-f]{32}$/),
    eventId: uuid,
    // One id per (event, subscription), kept across retries: receivers deduplicate on it.
    webhookId: z.string().regex(/^msg_[0-9a-f]{32}$/),
  }),
]);
export type EventsMessage = z.infer<typeof eventsMessageSchema>;

/**
 * After an order commits: ask the publisher to run for this company. A
 * failure here is logged, never thrown: the order is saved and its event
 * is safely in the outbox, so polls still see it and the next publish for
 * the company delivers it.
 */
export async function publishSoon(tenant: Pick<TenantContext, "orgId" | "userId" | "requestId">): Promise<void> {
  try {
    await inSpan("queue.send", { "queue.name": "events", "queue.messages": 1 }, () =>
      env.EVENTS.send({ kind: "publish", envelope: envelopeFor(tenant) } satisfies EventsMessage),
    );
  } catch (error) {
    console.error("Could not queue event publishing; the next publish will pick the events up", {
      orgId: tenant.orgId,
      name: error instanceof Error ? error.name : "unknown",
    });
  }
}

export type PublishOutcome = { delivered: number; published: number; more: boolean } | { skipped: string };

/**
 * Turns the company's unpublished events into delivery messages.
 *
 * Runs under the SERVICE identity: publishing is bookkeeping with no person
 * behind it (the user who made the order may have left since; the order
 * still happened). Each delivery is then checked against its SUBSCRIBER's
 * current access before anything is sent (deliverOne).
 *
 * Order of work, so nothing is lost: send the delivery messages, THEN mark
 * the events published, in one transaction. If the send fails, the
 * transaction rolls back and the events stay unpublished for next time.
 * If the commit fails after the send, a later publish sends them again,
 * and the duplicate guard (CompanyEvents.claim) stops a second POST.
 */
export async function publishCompany(orgId: string, now = Date.now()): Promise<PublishOutcome> {
  const service = await tenantForService(orgId);
  if (!service) return { skipped: "This company's database isn't available here." };
  const subscriptions = await companyEvents(service).list(now);

  return forTenant(service, async (tx): Promise<PublishOutcome> => {
    const events = await takeUnpublished(tx.query, PUBLISH_BATCH);
    if (events.length === 0) return { delivered: 0, published: 0, more: false };

    const deliveries: EventsMessage[] = [];
    for (const event of events) {
      for (const sub of subscriptions) {
        if (!wants(sub, event)) continue;
        deliveries.push({
          kind: "deliver",
          envelope: { orgId, userId: sub.principal, requestId: crypto.randomUUID() },
          subscriptionId: sub.id,
          eventId: event.event_id,
          webhookId: await webhookIdFor(sub.id, event.event_id),
        });
      }
    }
    // sendBatch takes at most 100 messages at a time.
    for (let i = 0; i < deliveries.length; i += 100) {
      const batch = deliveries.slice(i, i + 100).map((body) => ({ body }));
      await inSpan("queue.send", { "queue.name": "events", "queue.messages": batch.length }, () => env.EVENTS.sendBatch(batch));
    }
    await markPublished(tx.query, events.map((e) => e.seq));
    const more = events.length === PUBLISH_BATCH;
    if (more) await env.EVENTS.send({ kind: "publish", envelope: { orgId, userId: service.userId, requestId: crypto.randomUUID() } });
    return { delivered: deliveries.length, published: events.length, more };
  });
}

/**
 * Should this subscription get this event? Same name, its filter matches,
 * and the event happened AFTER it subscribed ("cursor: null" means "from
 * now": a new subscription never gets a backlog of older events).
 */
function wants(sub: Subscription, event: StoredEvent): boolean {
  return sub.name === event.name && Date.parse(event.occurred_at) >= sub.createdAt && matches(event.name, sub.arguments, event.payload);
}

/** The same webhook-id for every retry AND every re-publish of one event to one subscription. */
async function webhookIdFor(subscriptionId: string, eventId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${subscriptionId}|${eventId}`));
  return "msg_" + [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type DeliveryOutcome =
  | "delivered"
  | "duplicate" // already delivered (or being delivered): ignored
  | "subscription_gone" // unsubscribed or expired
  | "subscriber_removed" // the user lost access: their subscriptions were dropped
  | "unsafe_url" // the URL now resolves somewhere private: dropped
  | "event_not_found"
  | "rejected" // 410 or 413: the receiver doesn't want it; not retried
  | "retry"; // a failed attempt: the queue tries again

/** Signed-in roles allowed to receive company events at a webhook (the same rule as events/subscribe). */
const WEBHOOK_ROLES = new Set(["admin"]);

/**
 * One delivery: one event to one subscription.
 *
 * AUTHORITY AT RUN TIME: sending company data to a URL is a consequential
 * action for the SUBSCRIBER, so their CURRENT membership and role are read
 * from D1 right before the POST. Removed or demoted since they subscribed:
 * every subscription of theirs is dropped and nothing is sent.
 */
export async function deliverOne(message: Extract<EventsMessage, { kind: "deliver" }>, now = Date.now()): Promise<DeliveryOutcome> {
  const { orgId, userId } = message.envelope;
  const company = companyEvents({ orgId });
  const sub = await company.get(message.subscriptionId, now);
  // The subscription must be this company's (it's in this company's object) and this user's.
  if (!sub || sub.principal !== userId) return "subscription_gone";

  const access = await loadAccess(userId, orgId);
  if (!access.ok || !WEBHOOK_ROLES.has(access.access.role)) {
    const dropped = await company.removePrincipal(userId);
    console.warn("Webhook subscriber lost access; subscriptions dropped", { orgId, dropped });
    return "subscriber_removed";
  }

  if (!(await company.claim(sub.id, message.eventId, now))) return "duplicate";
  try {
    const event = await forTenant(
      { orgId, tier: access.access.tier, database: access.access.database },
      (tx) => findEvent(tx.query, message.eventId),
      { readOnly: true },
    );
    if (!event || !isEventName(event.name)) {
      await company.done(sub.id, message.eventId, now);
      return "event_not_found";
    }

    // Checked again now, not only at subscribe time: the name may point somewhere else today.
    const url = await checkCallbackUrl(sub.url);
    if (!url.ok) {
      await company.remove(sub.id);
      await company.done(sub.id, message.eventId, now);
      console.warn("Webhook URL failed its safety check at delivery; subscription dropped", { orgId });
      return "unsafe_url";
    }

    const outcome = await postSigned(sub.url, sub.id, sub.secret, message.webhookId, {
      eventId: event.event_id,
      name: event.name,
      timestamp: event.occurred_at,
      data: event.payload,
      // Webhook delivery doesn't support replay here (polls do), so no cursor to persist.
      cursor: null,
    });
    if (outcome.ok) {
      await company.done(sub.id, message.eventId, now);
      return "delivered";
    }
    if (!outcome.retry) {
      await company.done(sub.id, message.eventId, now);
      return "rejected";
    }
    await company.release(sub.id, message.eventId);
    return "retry";
  } catch (error) {
    await company.release(sub.id, message.eventId);
    throw error;
  }
}

/** The events queue and its dead-letter queue (src/index.ts routes them here). */
export async function consumeEvents(batch: MessageBatch<unknown>): Promise<void> {
  const deadLetters = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    const parsed = eventsMessageSchema.safeParse(message.body);
    if (!parsed.success || !parseEnvelope(parsed.data.envelope)) {
      console.error("Events message malformed; dropped", { queue: batch.queue });
      message.ack();
      continue;
    }
    if (deadLetters) {
      // Out of retries: the endpoint stayed down. Given up on, and said so (ids only).
      const body = parsed.data;
      console.error("Event delivery gave up after its retries", {
        orgId: body.envelope.orgId,
        kind: body.kind,
        subscriptionId: body.kind === "deliver" ? body.subscriptionId : undefined,
      });
      message.ack();
      continue;
    }
    try {
      const body = parsed.data;
      if (body.kind === "publish") {
        await publishCompany(body.envelope.orgId);
        message.ack();
      } else {
        const outcome = await deliverOne(body);
        if (outcome === "retry") message.retry({ delaySeconds: Math.min(15 * 2 ** Math.max(message.attempts - 1, 0), 300) });
        else message.ack();
      }
    } catch (error) {
      console.error("Events message failed; retrying", { queue: batch.queue, attempts: message.attempts, name: error instanceof Error ? error.name : "unknown" });
      message.retry({ delaySeconds: 30 });
    }
  }
}
