import { env } from "cloudflare:workers";
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { limitWrites } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { argumentsFor, eventDescriptors, isEventName, matches, type EventName, type SubscriptionArguments } from "./catalog";
import { checkCallbackUrl } from "./callback-url";
import { companyEvents, grantTtl, type Subscription } from "./company-events";
import { pollEvents } from "./outbox";
import { secretBytes, verifyEndpoint } from "./webhook";

/**
 * Step 15: the Events extension's methods, on each request's server
 * (createMcpHandler builds a fresh one per request, so nothing here holds
 * state between requests):
 *
 *   events/list         what can be subscribed to
 *   events/poll         poll delivery: the client brings its cursor; we read the outbox
 *   events/subscribe    webhook delivery: register (or refresh) a callback URL
 *   events/unsubscribe  webhook delivery: stop it now
 *
 * Push (events/stream) isn't offered: it needs one long-lived request per
 * subscription, which a stateless Worker shouldn't hold. Each event type's
 * `delivery` says so, and an events/stream call gets "method not found".
 *
 * Every read and write is for the caller's company only: polls read the
 * outbox under row-level security, and subscriptions live in the
 * company's own Durable Object, keyed by the verified user.
 */

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

/** How often a poller should come back when there's nothing new (a hint; ms). */
export const NEXT_POLL_MS = 30_000;
const DEFAULT_MAX_EVENTS = 50;
const MAX_MAX_EVENTS = 100;

// The extension's error codes (spec, Error Handling).
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;
const RESOURCE_EXHAUSTED = -32025;
const CALLBACK_ENDPOINT_ERROR = -32027;

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);
const eventNotFound = (name: string) => new ProtocolError(NOT_FOUND, `No event named "${name.slice(0, 60)}" on this server.`, { kind: "event" });

/** Cursors are opaque to clients: "c1." + the outbox position. A company's cursor only ever reads its own events. */
const CURSOR = /^c1\.(\d{1,19})$/;
const toCursor = (seq: string) => `c1.${seq}`;

const nameParam = z.string().min(1).max(100);
const argsParam = z.record(z.string(), z.unknown()).optional();

const pollParams = z.looseObject({
  name: nameParam,
  arguments: argsParam,
  cursor: z.string().max(40).nullable(),
  maxAgeMs: z.number().int().min(0).max(30 * 24 * 60 * 60_000).optional(),
  maxEvents: z.number().int().min(1).max(1000).optional(),
});

const deliveryParam = z.looseObject({
  mode: z.literal("webhook").optional(),
  url: z.string().min(1).max(2048),
  secret: z.string().max(200).optional(),
});

const subscribeParams = z.looseObject({
  name: nameParam,
  arguments: argsParam,
  delivery: deliveryParam,
  cursor: z.string().max(40).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).nullable().optional(),
});

const unsubscribeParams = z.looseObject({
  name: nameParam,
  arguments: argsParam,
  delivery: z.looseObject({ url: z.string().min(1).max(2048) }),
});

/** A known event name and arguments that fit its input schema, or the spec's error. */
function checkSubscription(name: string, args: Record<string, unknown> | undefined): { name: EventName; args: SubscriptionArguments } {
  if (!isEventName(name)) throw eventNotFound(name);
  const parsed = argumentsFor[name].safeParse(args ?? {});
  if (!parsed.success) throw invalid(`The arguments don't fit ${name}: ${parsed.error.issues[0]?.message ?? "invalid"}.`);
  return { name, args: parsed.data };
}

/**
 * The subscription id: derived from (principal, url, name, arguments), as
 * the spec says, so the same four always mean the same subscription, and
 * two users (or two companies) never share one. Arguments are compared as
 * canonical JSON (keys sorted).
 */
export async function subscriptionId(principal: string, url: string, name: string, args: SubscriptionArguments): Promise<string> {
  const canonical = JSON.stringify([principal, url, name, Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b)))]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return "sub_" + [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function attachEvents(server: McpServer, tenant: TenantContext): void {
  // Advertised in server/discover. listChanged false: the two event types are fixed.
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: { listChanged: false } } });

  server.server.setRequestHandler("events/list", { params: z.looseObject({ cursor: z.string().optional() }) }, async () => ({
    resultType: "complete",
    events: eventDescriptors(),
  }));

  server.server.setRequestHandler("events/poll", { params: pollParams }, async (params) => {
    const { name, args } = checkSubscription(params.name, params.arguments);
    let after: string | null = null;
    if (params.cursor !== null) {
      const match = CURSOR.exec(params.cursor);
      if (!match) throw invalid("That cursor isn't one this server gave out. Poll with cursor null to start again from now.");
      after = match[1]!;
    }
    const limit = Math.min(params.maxEvents ?? DEFAULT_MAX_EVENTS, MAX_MAX_EVENTS);
    const minTotal = name === "order.created" && typeof args.min_total === "number" ? args.min_total : null;

    // Any member may poll: reading the company's events is reading company data, like list_orders.
    const { events, head } = await forTenant(
      tenant,
      (tx) =>
        pollEvents(tx.query, {
          name,
          after,
          minTotal,
          maxAgeSeconds: params.maxAgeMs === undefined ? null : params.maxAgeMs / 1000,
          settleSeconds: settleSeconds(),
          limit: limit + 1,
        }),
      { readOnly: true },
    );
    const page = events.slice(0, limit);
    const hasMore = events.length > limit;
    // Where the next poll starts: after the last event returned or, if the
    // page wasn't full, at the settled head (so skipped non-matching events
    // aren't scanned again). Never backwards.
    const last = page.at(-1)?.seq ?? after ?? head;
    const next = hasMore ? last : maxSeq(last, head);
    return {
      resultType: "complete",
      events: page
        .filter((e) => matches(name, args, e.payload))
        .map((e) => ({ eventId: e.event_id, name: e.name, timestamp: e.occurred_at, data: e.payload })),
      cursor: toCursor(next),
      // A cursor here never falls out of retention (the outbox keeps its rows), so never truncated.
      truncated: false,
      hasMore,
      nextPollMs: NEXT_POLL_MS,
    };
  });

  server.server.setRequestHandler("events/subscribe", { params: subscribeParams }, async (params) => {
    // LEAST PRIVILEGE: a webhook sends company data OUT of Stockroom, to a
    // URL of the caller's choosing, until it expires. Admins only.
    if (tenant.role !== "admin") {
      throw new ProtocolError(FORBIDDEN, "Only a company admin can send company events to a webhook. Members can use events/poll or list_recent_events.");
    }
    const { name, args } = checkSubscription(params.name, params.arguments);
    if (params.delivery.mode !== undefined && params.delivery.mode !== "webhook") throw invalid("events/subscribe is only for webhook delivery.");
    if (!params.delivery.secret || !secretBytes(params.delivery.secret)) {
      throw invalid("delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes.");
    }
    const url = await checkCallbackUrl(params.delivery.url);
    if (!url.ok) throw invalid(url.reason);
    if ((await limitWrites(tenant)) !== null) {
      throw new ProtocolError(RESOURCE_EXHAUSTED, "Too many changes in a short time. Wait a minute, then subscribe again.", { limit: "writes" });
    }

    const now = Date.now();
    const company = companyEvents(tenant);
    const id = await subscriptionId(tenant.userId, params.delivery.url, name, args);

    // The anti-flooding handshake: the endpoint must echo a challenge before
    // we deliver to it, so nobody can point our POSTs at someone else's URL.
    if (!(await company.isVerified(tenant.userId, params.delivery.url, now))) {
      const verified = await verifyEndpoint(params.delivery.url, id, params.delivery.secret);
      if (!verified.ok) {
        throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "The callback endpoint didn't confirm it wants these deliveries.", { reason: verified.reason });
      }
      await company.markVerified(tenant.userId, params.delivery.url, now);
    }

    const expiresAt = now + grantTtl(params.ttlMs);
    const sub: Omit<Subscription, "createdAt"> = {
      id,
      principal: tenant.userId,
      url: params.delivery.url,
      name,
      arguments: args,
      secret: params.delivery.secret,
      expiresAt,
    };
    const saved = await company.upsert(sub, now);
    if (!saved.ok) {
      throw new ProtocolError(RESOURCE_EXHAUSTED, `Your company already has ${saved.limit} webhook subscriptions, the most allowed.`, {
        limit: "subscriptions",
        max: saved.limit,
      });
    }
    return {
      resultType: "complete",
      id,
      refreshBefore: new Date(saved.expiresAt).toISOString(),
      // No replay for webhooks here: start from now, nothing to persist.
      cursor: null,
      truncated: false,
    };
  });

  server.server.setRequestHandler("events/unsubscribe", { params: unsubscribeParams }, async (params) => {
    const { name, args } = checkSubscription(params.name, params.arguments);
    // The key includes the CALLER, so nobody can remove someone else's subscription.
    const id = await subscriptionId(tenant.userId, params.delivery.url, name, args);
    if (!(await companyEvents(tenant).remove(id))) {
      throw new ProtocolError(NOT_FOUND, "You have no subscription to that event at that URL.", { kind: "subscription" });
    }
    return { resultType: "complete" };
  });
}

/** How old an event must be before a poll returns it (see pollEvents). From wrangler.jsonc vars. */
function settleSeconds(): number {
  const value = Number(env.EVENTS_SETTLE_SECONDS);
  return Number.isFinite(value) && value >= 0 ? value : 10;
}

const maxSeq = (a: string, b: string) => (BigInt(a) >= BigInt(b) ? a : b);
