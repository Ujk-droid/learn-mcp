import { DurableObject, env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";
import type { EventName, SubscriptionArguments } from "./catalog";

/**
 * Step 15: CompanyEvents, ONE Durable Object per company, holding that
 * company's webhook subscriptions and which events each one has received.
 *
 * Why per COMPANY and not in each user's UserState (the trade-off is in
 * PLAN-NOTES.md and NOTES.md): an event belongs to the company, so
 * publishing one must find EVERY subscription in that company. Here that's
 * one read from one object. With UserState, the publisher would first need
 * a list of which users have subscriptions, kept somewhere else, and would
 * fan out to every one of those objects for every event. The cost: this
 * object holds every member's subscriptions, so it checks the PRINCIPAL
 * (the verified user) itself on every change, and it's named from the
 * verified company id only (companyEvents below), never from tool input.
 *
 * Poll subscriptions need nothing here: a poll carries its own cursor and
 * reads the outbox in Neon (the spec says a poll holds no server state).
 *
 * Why a Durable Object: subscribe, unsubscribe and "has this subscription
 * received this event yet?" must be exact even when two requests or two
 * queue deliveries arrive at once. The object takes them one at a time, so
 * a duplicate delivery can never both pass the check (see claim()).
 */

/** At most this many webhook subscriptions per company (the spec's ResourceExhausted). */
export const MAX_SUBSCRIPTIONS = 20;
/** Granted lifetimes: at least 5 minutes, at most a day, an hour if the client doesn't say. */
export const MIN_TTL_MS = 5 * 60_000;
export const MAX_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_TTL_MS = 60 * 60_000;
/** A verified (user, URL) pair stays verified this long, then the handshake runs again. */
export const VERIFIED_TTL_MS = 24 * 60 * 60_000;
/** How long the "already delivered" record of an event is kept (longer than the queue's retries). */
export const DELIVERED_TTL_MS = 24 * 60 * 60_000;

export interface Subscription {
  /** sub_<hex>: derived from (principal, url, name, arguments); a routing handle, not a secret. */
  id: string;
  /** The verified user who subscribed. Re-checked before every delivery. */
  principal: string;
  url: string;
  name: EventName;
  /** The validated subscription arguments (a concrete type: Durable Object RPC needs serializable types). */
  arguments: SubscriptionArguments;
  /** The client's whsec_ signing secret (kept in this company's object only, never returned or logged). */
  secret: string;
  createdAt: number;
  expiresAt: number;
}

export type UpsertResult = { ok: true; created: boolean; expiresAt: number } | { ok: false; limit: number };

const SUB = "sub:";
const VERIFIED = "verified:";
const DELIVERED = "delivered:";

/** The granted TTL for a suggestion (the server decides; it never grants "no expiry"). */
export function grantTtl(suggested: number | null | undefined): number {
  if (suggested === undefined) return DEFAULT_TTL_MS;
  if (suggested === null) return MAX_TTL_MS; // asked for no expiry: we grant the longest finite one
  return Math.min(Math.max(suggested, MIN_TTL_MS), MAX_TTL_MS);
}

export class CompanyEvents extends DurableObject<Env> {
  /** Creates a subscription or refreshes it (same key = same id): new secret, new expiry. */
  async upsert(sub: Omit<Subscription, "createdAt">, now: number): Promise<UpsertResult> {
    const existing = await this.ctx.storage.get<Subscription>(SUB + sub.id);
    if (!existing || existing.expiresAt <= now) {
      const active = (await this.list(now)).length;
      if (active >= MAX_SUBSCRIPTIONS) return { ok: false, limit: MAX_SUBSCRIPTIONS };
    }
    const keep = existing && existing.expiresAt > now;
    await this.ctx.storage.put<Subscription>(SUB + sub.id, { ...sub, createdAt: keep ? existing.createdAt : now });
    await this.scheduleCleanup(sub.expiresAt);
    return { ok: true, created: !keep, expiresAt: sub.expiresAt };
  }

  /** Removes one subscription by its derived id. True if it existed. */
  async remove(id: string): Promise<boolean> {
    return this.ctx.storage.delete(SUB + id);
  }

  /** One live subscription, or null (never existed, unsubscribed or expired). */
  async get(id: string, now: number): Promise<Subscription | null> {
    const sub = await this.ctx.storage.get<Subscription>(SUB + id);
    return sub && sub.expiresAt > now ? sub : null;
  }

  /** Every live subscription in the company. */
  async list(now: number): Promise<Subscription[]> {
    const all = await this.ctx.storage.list<Subscription>({ prefix: SUB });
    return [...all.values()].filter((s) => s.expiresAt > now);
  }

  /** Drops every subscription of one user (removed from the company or no longer allowed). Returns how many. */
  async removePrincipal(principal: string): Promise<number> {
    const all = await this.ctx.storage.list<Subscription>({ prefix: SUB });
    const theirs = [...all.entries()].filter(([, s]) => s.principal === principal).map(([key]) => key);
    if (theirs.length > 0) await this.ctx.storage.delete(theirs);
    return theirs.length;
  }

  async isVerified(principal: string, url: string, now: number): Promise<boolean> {
    const until = await this.ctx.storage.get<number>(VERIFIED + (await pairKey(principal, url)));
    return until !== undefined && until > now;
  }

  async markVerified(principal: string, url: string, now: number): Promise<void> {
    await this.ctx.storage.put(VERIFIED + (await pairKey(principal, url)), now + VERIFIED_TTL_MS);
  }

  /**
   * DUPLICATE DELIVERY GUARD. Claims (subscription, event) for one delivery
   * attempt: true the first time, false if it was already delivered or
   * another attempt holds it. Queues deliver at least once, so the same
   * message can arrive twice; only one of them ever POSTs. A claim that
   * isn't confirmed (done) or released within a minute is treated as lost
   * (the Worker stopped mid-attempt) and may be claimed again.
   */
  async claim(subscriptionId: string, eventId: string, now: number): Promise<boolean> {
    const key = `${DELIVERED}${subscriptionId}:${eventId}`;
    const record = await this.ctx.storage.get<{ state: "claimed" | "done"; at: number }>(key);
    if (record && (record.state === "done" || record.at > now - 60_000)) return false;
    await this.ctx.storage.put(key, { state: "claimed", at: now });
    await this.scheduleCleanup(now + DELIVERED_TTL_MS);
    return true;
  }

  /** The event reached the endpoint (or was given up on): never deliver it to this subscription again. */
  async done(subscriptionId: string, eventId: string, now: number): Promise<void> {
    await this.ctx.storage.put(`${DELIVERED}${subscriptionId}:${eventId}`, { state: "done", at: now });
  }

  /** The attempt failed and will be retried: let the retry claim it. */
  async release(subscriptionId: string, eventId: string): Promise<void> {
    await this.ctx.storage.delete(`${DELIVERED}${subscriptionId}:${eventId}`);
  }

  /** Clears expired subscriptions, verifications and old delivery records. */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const stale: string[] = [];
    for (const [key, sub] of await this.ctx.storage.list<Subscription>({ prefix: SUB })) if (sub.expiresAt <= now) stale.push(key);
    for (const [key, until] of await this.ctx.storage.list<number>({ prefix: VERIFIED })) if (until <= now) stale.push(key);
    for (const [key, record] of await this.ctx.storage.list<{ at: number }>({ prefix: DELIVERED })) {
      if (record.at <= now - DELIVERED_TTL_MS) stale.push(key);
    }
    for (let i = 0; i < stale.length; i += 128) await this.ctx.storage.delete(stale.slice(i, i + 128));
    const left = await this.ctx.storage.list({ limit: 1 });
    if (left.size > 0) await this.ctx.storage.setAlarm(now + 60 * 60_000);
  }

  private async scheduleCleanup(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }
}

/** A short, fixed-length key for a (user, URL) pair, so a long URL never makes a long storage key. */
async function pairKey(principal: string, url: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([principal, url])));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The company's CompanyEvents object. The name comes from the VERIFIED
 * company id (tenantObjectName, scope "company": org:<orgId>), so no
 * argument a client sends can reach another company's subscriptions.
 */
export function companyEvents(ctx: Pick<TenantContext, "orgId">) {
  return env.COMPANY_EVENTS.get(env.COMPANY_EVENTS.idFromName(tenantObjectName({ orgId: ctx.orgId, userId: "" }, "company")));
}
