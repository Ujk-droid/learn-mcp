import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companyEvents } from "../../src/events/company-events";
import { deliverOne, publishCompany } from "../../src/events/publish";
import { callOk, ORIGIN } from "../helpers";
import { eventRpc, flourOrder, memberOf, newSecret, poll, seededAdmin, stubWebhooks, subscribe, waitFor } from "../event-helpers";
import { deleteCompanySales, hasDb, hasEnterpriseDb, withEnterpriseOwnerDb, withOwnerDb } from "../sales-helpers";

/**
 * Step 15: events and subscriptions never cross companies, and a webhook
 * stops the moment its subscriber loses the right to receive it.
 *
 *   - Polls read the outbox under the caller's row-level security: another
 *     company's events are invisible, whatever cursor is sent.
 *   - Webhook subscriptions live in each company's own CompanyEvents object
 *     (named from the verified company), keyed by the verified user: the
 *     same URL, event and arguments in two companies are two subscriptions,
 *     and nobody can remove another's.
 *   - AUTHORITY AT RUN TIME: before every POST, the subscriber's current
 *     membership and role are read; removed or demoted means no POST and
 *     their subscriptions are dropped.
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

describe.skipIf(!hasDb)("one company never receives another company's events", { timeout: 120_000 }, () => {
  it("polls and list_recent_events only ever show the caller's company", async () => {
    const a = await seededAdmin("Laiba", orgs);
    const b = await seededAdmin("Mehwish", orgs);
    await callOk(a.token, "create_order", flourOrder(2, "2026-03-15", "A-SECRET-1"));

    // B polls from the very start of the outbox (cursor c1.0): still nothing of A's.
    const fromZero = await poll(b.token, "order.created", "c1.0");
    expect(JSON.stringify(fromZero)).not.toContain("A-SECRET-1");
    expect((await poll(a.token, "order.created", "c1.0")).events.map((e) => e.data.order_ref)).toContain("A-SECRET-1");

    const bRecent = await callOk(b.token, "list_recent_events", { since_hours: 168, limit: 50 });
    expect(JSON.stringify(bRecent)).not.toContain("A-SECRET-1");

    // The outbox row carries A's company and A's user (the tenant envelope).
    const [row] = await withOwnerDb(async (db) =>
      (await db.query("SELECT org_id, actor_user_id FROM event_outbox WHERE payload->>'order_ref' = 'A-SECRET-1'")).rows,
    );
    expect(row).toEqual({ org_id: a.orgId, actor_user_id: a.userId });
  });

  it("the same URL and event in two companies are two subscriptions, and only the right one is delivered to", async () => {
    hooks = stubWebhooks();
    const a = await seededAdmin("Nimra", orgs);
    const b = await seededAdmin("Oreeba", orgs);
    const url = "https://hooks.client-b.example/shared-endpoint";
    const subA = (await subscribe(a.token, url, newSecret())).result!;
    const subB = (await subscribe(b.token, url, newSecret())).result!;
    expect(subA.id).not.toBe(subB.id);

    // B can't unsubscribe A (the key includes the caller), and A's still delivers.
    const sameKey = { name: "order.created", arguments: {}, delivery: { url } };
    expect((await eventRpc(b.token, "events/unsubscribe", sameKey)).error).toBeUndefined(); // removes B's OWN
    expect((await eventRpc(b.token, "events/unsubscribe", sameKey)).error).toMatchObject({ code: -32023 });
    expect(await companyEvents({ orgId: a.orgId }).get(subA.id, Date.now())).not.toBeNull();
    // B resubscribes, then A makes an order.
    expect((await subscribe(b.token, url, newSecret())).result!.id).toBe(subB.id);
    await callOk(a.token, "create_order", flourOrder(1, "2026-03-18", "A-ONLY-1"));

    expect(await waitFor(() => hooks.eventsAt(url).length >= 1)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const posts = hooks.eventsAt(url);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers["x-mcp-subscription-id"]).toBe(subA.id);

    // A delivery message naming B's subscription with A's event can't cross either:
    // B's company object doesn't hold A's events, and B's database row-level security hides A's event.
    const crossed = await deliverOne({
      kind: "deliver",
      envelope: { orgId: b.orgId, userId: b.userId, requestId: crypto.randomUUID() },
      subscriptionId: subB.id,
      eventId: posts[0]!.body.eventId as string,
      webhookId: "msg_" + "1".repeat(32),
    });
    expect(crossed).toBe("event_not_found");
    // ...and A's subscription id under B's company is simply unknown there.
    const wrongCompany = await deliverOne({
      kind: "deliver",
      envelope: { orgId: b.orgId, userId: a.userId, requestId: crypto.randomUUID() },
      subscriptionId: subA.id,
      eventId: posts[0]!.body.eventId as string,
      webhookId: "msg_" + "2".repeat(32),
    });
    expect(wrongCompany).toBe("subscription_gone");
    expect(hooks.eventsAt(url)).toHaveLength(1);
  });
});

describe.skipIf(!hasDb)("a webhook stops when its subscriber loses access", { timeout: 120_000 }, () => {
  for (const change of ["removed", "demoted"] as const) {
    it(`subscriber ${change}: no POST, and their subscriptions are dropped`, async () => {
      hooks = stubWebhooks();
      const a = await seededAdmin(change === "removed" ? "Pakeeza" : "Qurat", orgs);
      // A second admin subscribes, then loses access BEFORE any order exists,
      // so whichever delivers the event (the local queue or this test), the
      // access check runs before any POST could.
      const watcher = await memberOf(a.orgId, change === "removed" ? "Sadia" : "Tooba", "admin");
      const url = `https://hooks.client-a.example/${change}`;
      const sub = (await subscribe(watcher.token, url, newSecret())).result!;
      const sql =
        change === "removed"
          ? env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?")
          : env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?");
      await sql.bind(watcher.userId, a.orgId).run();

      const ref = `LOSS-${change.toUpperCase()}`;
      await callOk(a.token, "create_order", flourOrder(1, "2026-03-19", ref));
      await publishCompany(a.orgId);
      const [event] = await withOwnerDb(async (db) =>
        (await db.query("SELECT event_id::text AS event_id FROM event_outbox WHERE org_id = $1 AND payload->>'order_ref' = $2", [a.orgId, ref])).rows,
      );
      const outcome = await deliverOne({
        kind: "deliver",
        envelope: { orgId: a.orgId, userId: watcher.userId, requestId: crypto.randomUUID() },
        subscriptionId: sub.id,
        eventId: (event as { event_id: string }).event_id,
        webhookId: "msg_" + "3".repeat(32),
      });
      // Either this call found the access gone, or the queue's delivery already did and dropped the subscription.
      expect(["subscriber_removed", "subscription_gone"]).toContain(outcome);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(hooks.eventsAt(url)).toEqual([]);
      expect(await companyEvents({ orgId: a.orgId }).get(sub.id, Date.now())).toBeNull();
    });
  }
});

describe.skipIf(!hasEnterpriseDb)("a dedicated company's events", () => {
  it("are written to and polled from its own database", { timeout: 120_000 }, async () => {
    const who = await seededAdmin("Rida", orgs);
    await env.DB.prepare("INSERT INTO tenant (orgId, tier, database) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(who.orgId).run();
    try {
      await withEnterpriseOwnerDb(async (db) => {
        await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Bakery')", [who.orgId]);
        await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Own Customer', 'own@example.com', 'Leeds')", [who.orgId]);
        await db.query("INSERT INTO products (org_id, category_id, name, list_price) SELECT $1, category_id, 'Own Product', 30.00 FROM categories WHERE org_id = $1", [who.orgId]);
      });
      const start = await poll(who.token, "order.created", null);
      await callOk(who.token, "create_order", { customer_email: "own@example.com", order_date: "2026-05-05", order_ref: "OWN-EV-1", items: [{ product: "Own Product", quantity: 2 }] });
      const polled = await poll(who.token, "order.created", start.cursor);
      expect(polled.events.map((e) => e.data)).toEqual([{ order_ref: "OWN-EV-1", order_date: "2026-05-05", customer: "Own Customer", total: 60, lines: 1 }]);

      const inOwn = await withEnterpriseOwnerDb(async (db) => (await db.query("SELECT 1 FROM event_outbox WHERE org_id = $1", [who.orgId])).rows);
      const inShared = await withOwnerDb(async (db) => (await db.query("SELECT 1 FROM event_outbox WHERE org_id = $1", [who.orgId])).rows);
      expect(inOwn).toHaveLength(1);
      expect(inShared).toHaveLength(0);
    } finally {
      await env.DB.prepare("DELETE FROM tenant WHERE orgId = ?").bind(who.orgId).run();
      await withEnterpriseOwnerDb(async (db) => {
        for (const table of ["event_outbox", "order_items", "orders", "products", "customers", "categories"]) {
          await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [who.orgId]);
        }
      });
    }
  });
});
