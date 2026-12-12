import { exports } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { auth } from "../src/auth";
import { claimsOf, connect, mcpRequest, newUser, ORIGIN, type RpcReply } from "./helpers";
import { seedTinyCompany } from "./sales-helpers";

/**
 * Step 15 test helpers.
 *
 * WEBHOOK RECEIVERS without the internet. The Worker's outgoing fetch() is
 * replaced (vi.spyOn on globalThis.fetch, in this same Workers isolate) by
 * a fake that answers:
 *   - DNS-over-HTTPS lookups (cloudflare-dns.com) from a table of names;
 *   - POSTs to the fake receivers' hosts, recording each one. A receiver
 *     echoes verification challenges, except on these paths:
 *       /no-echo   answers 200 without the challenge
 *       /redirect  answers 302 (which must never be followed)
 *       /gone      answers 410 to events
 * Every other request goes to the real fetch.
 */

export const WITH_EVENTS = { extensions: { "io.modelcontextprotocol/events": {} } };

/** Fake DNS: two public receivers and one name that points inside a private network. */
export const HOSTS: Record<string, string[]> = {
  "hooks.client-a.example": ["93.184.216.34"],
  "hooks.client-b.example": ["93.184.216.35", "2606:2800:220:1:248:1893:25c8:1946"],
  "internal.client-c.example": ["10.1.2.3"],
};

export interface Received {
  url: string;
  headers: Record<string, string>;
  raw: string;
  body: Record<string, unknown>;
}

export function stubWebhooks() {
  const received: Received[] = [];
  const realFetch = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name") ?? "";
      const type = url.searchParams.get("type");
      const known = HOSTS[name];
      const ips = (known ?? []).filter((ip) => (type === "AAAA" ? ip.includes(":") : !ip.includes(":")));
      return Response.json({ Status: known ? 0 : 3, Answer: ips.map((data) => ({ type: type === "AAAA" ? 28 : 1, data })) });
    }
    if (url.hostname in HOSTS) {
      const raw = await request.text();
      const body = JSON.parse(raw) as Record<string, unknown>;
      received.push({ url: request.url, headers: Object.fromEntries(request.headers), raw, body });
      if (url.pathname === "/redirect") return new Response(null, { status: 302, headers: { location: "https://hooks.client-a.example/elsewhere" } });
      if (body.type === "verification") {
        return url.pathname === "/no-echo" ? Response.json({}) : Response.json({ challenge: body.challenge });
      }
      if (url.pathname === "/gone") return new Response("gone", { status: 410 });
      return new Response("ok");
    }
    return realFetch(input, init);
  });
  return {
    received,
    /** The event POSTs (not verification envelopes) that reached `url`. */
    eventsAt: (url: string) => received.filter((r) => r.url === url && r.body.type === undefined),
    restore: () => spy.mockRestore(),
  };
}

/** A valid Standard Webhooks secret: whsec_ + base64 of 32 random bytes. */
export function newSecret(): string {
  return "whsec_" + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
}

/** Checks a received POST's signature the way a receiver must: over the RAW body. */
export async function signatureIsValid(secret: string, received: Received): Promise<boolean> {
  const raw = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signature } = received.headers;
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${received.raw}`));
  return signature === `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

/** A JSON-RPC request as a client that declares the Events extension; expects HTTP 200. */
export async function eventRpc<T>(token: string, method: string, params: Record<string, unknown> = {}) {
  const response = await mcpRequest(token, method, params, 1, WITH_EVENTS);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as RpcReply<T>;
}

export interface PollResult {
  events: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> }[];
  cursor: string;
  hasMore: boolean;
  truncated: boolean;
  nextPollMs: number;
}

/** Polls once and expects success. */
export async function poll(token: string, name: string, cursor: string | null, args: Record<string, unknown> = {}) {
  const reply = await eventRpc<PollResult>(token, "events/poll", { name, arguments: args, cursor });
  expect(reply.error).toBeUndefined();
  return reply.result!;
}

/** Waits (up to `ms`) until `check` is true. */
export async function waitFor(check: () => boolean, ms = 20_000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 250) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return check();
}

/** A new admin of a new company with the tiny catalog (one customer, Sourdough Flour 16kg at 25.00, one March order of 100.00). */
export async function seededAdmin(name: string, orgs: string[]) {
  const token = await connect(newUser(name));
  const orgId = claimsOf(token).org_id as string;
  orgs.push(orgId);
  await seedTinyCompany(orgId);
  return { token, orgId, userId: claimsOf(token).sub as string };
}

/** A second user, added to `orgId` with `role`, reconnected with that company chosen. */
export async function memberOf(orgId: string, name: string, role: "member" | "admin" = "member") {
  const user = newUser(name);
  await connect(user);
  await auth.api.addMember({ body: { userId: user.userId!, organizationId: orgId, role } });
  await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie: user.cookie!, "cf-connecting-ip": user.ip },
    body: JSON.stringify({ organizationId: orgId }),
  });
  const token = await connect(user);
  expect(claimsOf(token).org_id).toBe(orgId);
  return { token, userId: user.userId! };
}

export const FLOUR = "Sourdough Flour 16kg";
export const CUSTOMER_EMAIL = "orders@kestrel.example.com";

/** create_order args for `quantity` bags of flour (25.00 each) on `date`. */
export const flourOrder = (quantity: number, date = "2026-03-15", order_ref?: string) => ({
  customer_email: CUSTOMER_EMAIL,
  order_date: date,
  items: [{ product: FLOUR, quantity }],
  ...(order_ref ? { order_ref } : {}),
});

/** Subscribes `token`'s user to `name` at `url`; returns the raw reply. */
export function subscribe(token: string, url: string, secret: string, name = "order.created", args: Record<string, unknown> = {}, ttlMs?: number) {
  return eventRpc<{ id: string; refreshBefore: string; cursor: null }>(token, "events/subscribe", {
    name,
    arguments: args,
    delivery: { mode: "webhook", url, secret },
    cursor: null,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  });
}
