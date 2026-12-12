import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { checkCallbackUrl, checkUrlShape, isPublicIp } from "../src/events/callback-url";
import { deliverOne, publishCompany, type EventsMessage } from "../src/events/publish";
import { callOk, callRefused, ORIGIN, rpcOk } from "./helpers";
import {
  eventRpc,
  flourOrder,
  memberOf,
  newSecret,
  poll,
  seededAdmin,
  signatureIsValid,
  stubWebhooks,
  subscribe,
  waitFor,
} from "./event-helpers";
import { deleteCompanySales, hasDb, TINY } from "./sales-helpers";

/**
 * Step 15: the Events extension. What a client sees (events/list, poll,
 * subscribe), the transactional outbox (an event commits with its order,
 * a refused order has none, the threshold fires once), and webhook
 * delivery (verified, signed, never redirected, a duplicate ignored).
 */

const orgs: string[] = [];
let hooks: ReturnType<typeof stubWebhooks>;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});
afterEach(() => hooks?.restore());
afterAll(async () => {
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

describe("the callback URL check (no network)", () => {
  it("knows which addresses are public", () => {
    for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111"]) expect(isPublicIp(ip), ip).toBe(true);
    for (const ip of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.5.4",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "64:ff9b::a00:1",
      "2001:db8::1",
      "not-an-ip",
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });

  it("accepts only https URLs to a public host on port 443, with no credentials", () => {
    expect(checkUrlShape("https://hooks.client-a.example/in").ok).toBe(true);
    expect(checkUrlShape("https://93.184.216.34/in").ok).toBe(true);
    for (const url of [
      "http://hooks.client-a.example/in",
      "https://user:pw@hooks.client-a.example/in",
      "https://hooks.client-a.example:8443/in",
      "https://localhost/in",
      "https://printer.local/in",
      "https://metadata.internal/in",
      "https://intranet/in",
      "https://127.0.0.1/in",
      "https://[::1]/in",
      "https://169.254.169.254/latest/meta-data",
      "not a url",
    ]) {
      expect(checkUrlShape(url).ok, url).toBe(false);
    }
  });

  it("refuses a public-looking name that resolves to a private address", async () => {
    const resolve = async (host: string) => (host === "sneaky.example" ? ["93.184.216.34", "10.0.0.7"] : ["93.184.216.34"]);
    expect((await checkCallbackUrl("https://sneaky.example/in", resolve)).ok).toBe(false);
    expect((await checkCallbackUrl("https://fine.example/in", resolve)).ok).toBe(true);
    expect((await checkCallbackUrl("https://nowhere.example/in", async () => [])).ok).toBe(false);
  });
});

describe("discovery", () => {
  it("advertises the extension and lists both events with their schemas and delivery modes", async () => {
    const { token } = await seededAdminOrSignIn("Arfa");
    const discover = await rpcOk<{ capabilities: { extensions?: Record<string, unknown> } }>(token, "server/discover");
    expect(discover.capabilities.extensions?.["io.modelcontextprotocol/events"]).toEqual({ listChanged: false });

    const list = (await eventRpc<{ events: { name: string; delivery: string[]; inputSchema: object; payloadSchema: object }[] }>(token, "events/list")).result!;
    expect(list.events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const event of list.events) {
      expect(event.delivery).toEqual(["poll", "webhook"]);
      expect(event.inputSchema).toMatchObject({ type: "object" });
      expect(event.payloadSchema).toMatchObject({ type: "object" });
    }
  });
});

describe.skipIf(!hasDb)("poll delivery and the outbox", { timeout: 120_000 }, () => {
  it("a saved order appears once, with a small payload and no customer email", async () => {
    const a = await seededAdmin("Basma", orgs);
    const start = await poll(a.token, "order.created", null);
    expect(start.events).toEqual([]);
    expect(start.cursor).toMatch(/^c1\.\d+$/);

    await callOk(a.token, "create_order", flourOrder(2, "2026-03-15", "EV-1"));
    const first = await poll(a.token, "order.created", start.cursor);
    expect(first.events).toHaveLength(1);
    expect(first.events[0]).toMatchObject({
      name: "order.created",
      eventId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      data: { order_ref: "EV-1", order_date: "2026-03-15", customer: TINY.customer, total: 50, lines: 1 },
    });
    expect(JSON.stringify(first)).not.toContain("@"); // no email anywhere
    expect(first).toMatchObject({ hasMore: false, truncated: false, nextPollMs: 30_000 });

    // The next poll from the new cursor has nothing new: each event is returned once.
    expect((await poll(a.token, "order.created", first.cursor)).events).toEqual([]);
  });

  it("a refused order (rolled back) leaves no event behind", async () => {
    const a = await seededAdmin("Dua", orgs);
    const start = await poll(a.token, "order.created", null);
    await callRefused(a.token, "create_order", { customer_email: "orders@kestrel.example.com", items: [{ product: "No Such Thing", quantity: 1 }] });
    await callRefused(a.token, "create_order", { customer_email: "nobody@example.com", items: [{ product: "Sourdough Flour 16kg", quantity: 1 }] });
    expect((await poll(a.token, "order.created", start.cursor)).events).toEqual([]);
    expect((await callOk(a.token, "list_recent_events", {})).structuredContent).toMatchObject({ events: [] });
  });

  it("sales.threshold_reached fires once, when the month first reaches the threshold", async () => {
    const a = await seededAdmin("Erum", orgs);
    // March 2026 already has 100.00 (the tiny company's one order). Threshold 150.
    await callOk(a.token, "update_company_settings", { monthlySalesThreshold: 150 });
    const start = await poll(a.token, "sales.threshold_reached", null);

    await callOk(a.token, "create_order", flourOrder(1, "2026-03-20", "TH-1")); // 125: below
    expect((await poll(a.token, "sales.threshold_reached", start.cursor)).events).toEqual([]);
    await callOk(a.token, "create_order", flourOrder(2, "2026-03-21", "TH-2")); // 175: crosses
    await callOk(a.token, "create_order", flourOrder(4, "2026-03-22", "TH-3")); // 275: already above
    const reached = await poll(a.token, "sales.threshold_reached", start.cursor);
    expect(reached.events).toHaveLength(1);
    expect(reached.events[0]!.data).toEqual({ month: "2026-03", total: 175, threshold: 150, order_ref: "TH-2" });

    // The fallback tool sees the same events, each with a next step for the model.
    const recent = (await callOk(a.token, "list_recent_events", { name: "sales.threshold_reached" })).structuredContent as {
      events: { data: unknown; next_step: string }[];
    };
    expect(recent.events).toHaveLength(1);
    expect(recent.events[0]!.next_step).toContain("generate_sales_report with from_year 2026");
    const all = (await callOk(a.token, "list_recent_events", {})).structuredContent as { events: { name: string }[] };
    expect(all.events.filter((e) => e.name === "order.created")).toHaveLength(3);
  });

  it("filters by the subscription's arguments, and refuses bad names, arguments and cursors", async () => {
    const a = await seededAdmin("Fiza", orgs);
    const start = await poll(a.token, "order.created", null);
    await callOk(a.token, "create_order", flourOrder(1, "2026-03-15", "SMALL-1")); // 25
    await callOk(a.token, "create_order", flourOrder(40, "2026-03-15", "BIG-1")); // 1000
    const big = await poll(a.token, "order.created", start.cursor, { min_total: 500 });
    expect(big.events.map((e) => e.data.order_ref)).toEqual(["BIG-1"]);

    expect((await eventRpc(a.token, "events/poll", { name: "order.deleted", arguments: {}, cursor: null })).error).toMatchObject({ code: -32023 });
    expect((await eventRpc(a.token, "events/poll", { name: "order.created", arguments: { org_id: "x" }, cursor: null })).error).toMatchObject({ code: -32602 });
    expect((await eventRpc(a.token, "events/poll", { name: "order.created", arguments: {}, cursor: "c1.1; DROP" })).error).toMatchObject({ code: -32602 });
  });

  it("an order from a bulk import is an event too, with the importing user as its actor", async () => {
    const a = await seededAdmin("Ghazala", orgs);
    const start = await poll(a.token, "order.created", null);
    const csv = ["order_ref,order_date,customer_email,product,quantity", "IMPEV-1,2026-03-11,orders@kestrel.example.com,Sourdough Flour 16kg,3"].join("\n");
    await callOk(a.token, "bulk_import_orders", { csv });
    // The local queue imports it in the background: poll until it's there.
    let events: Awaited<ReturnType<typeof poll>>["events"] = [];
    for (let i = 0; i < 30 && events.length === 0; i++) {
      events = (await poll(a.token, "order.created", start.cursor)).events;
      if (events.length === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    expect(events.map((e) => e.data.order_ref)).toEqual(["IMPEV-1"]);
  });
});

describe.skipIf(!hasDb)("webhook delivery", { timeout: 120_000 }, () => {
  it("refuses unsafe or unproven endpoints, bad secrets and non-admins", async () => {
    hooks = stubWebhooks();
    const a = await seededAdmin("Hina", orgs);
    const secret = newSecret();
    const refused = async (url: string, s = secret) => (await subscribe(a.token, url, s)).error;

    expect(await refused("http://hooks.client-a.example/in")).toMatchObject({ code: -32602, message: expect.stringContaining("https") });
    expect(await refused("https://internal.client-c.example/in")).toMatchObject({ code: -32602, message: expect.stringContaining("private") });
    expect(await refused("https://127.0.0.1/in")).toMatchObject({ code: -32602 });
    expect(await refused("https://hooks.client-a.example/in", "my-password")).toMatchObject({ code: -32602, message: expect.stringContaining("whsec_") });
    expect(await refused("https://hooks.client-a.example/in", "whsec_" + btoa("too short"))).toMatchObject({ code: -32602 });
    // Reachable, but doesn't echo the challenge: not proven to want our POSTs.
    expect(await refused("https://hooks.client-a.example/no-echo")).toMatchObject({ code: -32027 });
    // A redirect is never followed: one request to /redirect, none to where it points.
    expect(await refused("https://hooks.client-a.example/redirect")).toMatchObject({ code: -32027 });
    expect(hooks.received.filter((r) => r.url.endsWith("/elsewhere"))).toEqual([]);
    // The private host was refused BEFORE any request was sent to it.
    expect(hooks.received.filter((r) => r.url.includes("internal.client-c"))).toEqual([]);

    const member = await memberOf(a.orgId, "Iffat");
    expect((await subscribe(member.token, "https://hooks.client-a.example/in", secret)).error).toMatchObject({ code: -32024 });
  });

  it("verifies the endpoint, then delivers signed events through the queue; a duplicate delivery is ignored", async () => {
    hooks = stubWebhooks();
    const a = await seededAdmin("Javeria", orgs);
    const url = "https://hooks.client-a.example/stockroom";
    const secret = newSecret();

    const reply = await subscribe(a.token, url, secret, "order.created", {}, 30 * 60_000);
    expect(reply.error).toBeUndefined();
    const sub = reply.result!;
    expect(sub.id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(Date.parse(sub.refreshBefore) - Date.now()).toBeGreaterThan(29 * 60_000);
    const verification = hooks.received.find((r) => r.body.type === "verification")!;
    expect(verification.headers["x-mcp-subscription-id"]).toBe(sub.id);
    expect(await signatureIsValid(secret, verification)).toBe(true);

    // Refreshing the same subscription is the same id, and needs no second handshake.
    expect((await subscribe(a.token, url, secret)).result!.id).toBe(sub.id);
    expect(hooks.received.filter((r) => r.body.type === "verification")).toHaveLength(1);

    // An order: the local events queue publishes and delivers it in the background.
    await callOk(a.token, "create_order", flourOrder(3, "2026-03-16", "HOOK-1"));
    expect(await waitFor(() => hooks.eventsAt(url).length >= 1)).toBe(true);
    const post = hooks.eventsAt(url)[0]!;
    expect(post.body).toMatchObject({ name: "order.created", data: { order_ref: "HOOK-1", total: 75 }, cursor: null });
    expect(post.headers["x-mcp-subscription-id"]).toBe(sub.id);
    expect(post.headers["webhook-id"]).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(Math.abs(Number(post.headers["webhook-timestamp"]) - Date.now() / 1000)).toBeLessThan(120);
    expect(await signatureIsValid(secret, post)).toBe(true);

    // THE SAME delivery message again (queues deliver at least once): ignored.
    const again: Extract<EventsMessage, { kind: "deliver" }> = {
      kind: "deliver",
      envelope: { orgId: a.orgId, userId: a.userId, requestId: crypto.randomUUID() },
      subscriptionId: sub.id,
      eventId: post.body.eventId as string,
      webhookId: post.headers["webhook-id"]!,
    };
    expect(await deliverOne(again)).toBe("duplicate");
    expect(await deliverOne(again)).toBe("duplicate");
    // And publishing again finds nothing unpublished.
    expect(await publishCompany(a.orgId)).toMatchObject({ published: 0 });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(hooks.eventsAt(url)).toHaveLength(1);

    // A new subscription doesn't get a backlog: "cursor null" means from now.
    const later = "https://hooks.client-a.example/later";
    expect((await subscribe(a.token, later, newSecret())).error).toBeUndefined();
    expect(await publishCompany(a.orgId)).toMatchObject({ delivered: 0 });
    expect(hooks.eventsAt(later)).toEqual([]);

    // Unsubscribe stops it; a second unsubscribe finds nothing.
    const unsubscribe = () => eventRpc(a.token, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } });
    expect((await unsubscribe()).error).toBeUndefined();
    expect((await unsubscribe()).error).toMatchObject({ code: -32023 });
    expect(await deliverOne(again)).toBe("subscription_gone");
  });

  it("a 410 from the receiver is not retried", async () => {
    hooks = stubWebhooks();
    const a = await seededAdmin("Kiran", orgs);
    const url = "https://hooks.client-a.example/gone";
    const sub = (await subscribe(a.token, url, newSecret())).result!;
    await callOk(a.token, "create_order", flourOrder(1, "2026-03-17", "GONE-1"));
    expect(await waitFor(() => hooks.eventsAt(url).length >= 1)).toBe(true);
    const eventId = hooks.eventsAt(url)[0]!.body.eventId as string;
    // Given up on, so a redelivery of the same message doesn't POST again.
    const message = {
      kind: "deliver" as const,
      envelope: { orgId: a.orgId, userId: a.userId, requestId: crypto.randomUUID() },
      subscriptionId: sub.id,
      eventId,
      webhookId: "msg_" + "0".repeat(32),
    };
    expect(await deliverOne(message)).toBe("duplicate");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(hooks.eventsAt(url)).toHaveLength(1);
  });

  it("the events queue binding exists (the deploy needs it)", () => {
    expect(typeof env.EVENTS.send).toBe("function");
  });
});

/** discovery doesn't need Neon: sign in only. */
async function seededAdminOrSignIn(name: string) {
  if (hasDb) return seededAdmin(name, orgs);
  const { connect, newUser } = await import("./helpers");
  return { token: await connect(newUser(name)) };
}
