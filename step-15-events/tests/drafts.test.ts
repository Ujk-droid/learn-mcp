import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { userState } from "../src/state/user-state";
import type { TenantContext } from "../src/tenant/context";
import { recordOrder } from "../src/tools/create-order";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN } from "./helpers";
import { deleteCompanySales, hasDb, seedTinyCompany, TINY, withOwnerDb } from "./sales-helpers";

/**
 * Step 11: submit_draft against the step-11-dev branch. Each test has its
 * own user (so its own UserState object and its own write count), all in
 * companies seeded with the tiny catalog: one customer, Kestrel Bakery
 * Supplies (orders@kestrel.example.com), one product, Sourdough Flour 16kg at 25.00.
 */

const CUSTOMER = "orders@kestrel.example.com";
const FLOUR = "Sourdough Flour 16kg";
const orgs: string[] = [];

/** A new user in a new company with the tiny catalog. */
async function seededUser(name: string): Promise<{ token: string; orgId: string; userId: string }> {
  const token = await connect(newUser(name));
  const orgId = claimsOf(token).org_id as string;
  orgs.push(orgId);
  await seedTinyCompany(orgId);
  return { token, orgId, userId: claimsOf(token).sub as string };
}

/** The draft-made orders of one company, straight from Neon (as the owner). */
const draftOrders = (orgId: string) =>
  withOwnerDb(async (db) => (await db.query("SELECT order_ref, draft_id FROM orders WHERE org_id = $1 AND draft_id IS NOT NULL", [orgId])).rows);

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});

afterAll(async () => {
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

describe.skipIf(!hasDb)("submit_draft", { timeout: 120_000 }, () => {
  it("turns the draft into an order priced from the catalog, then clears the draft", async () => {
    const { token, orgId } = await seededUser("Erum");
    await callOk(token, "add_to_draft", { customer_email: CUSTOMER, items: [{ product: FLOUR, quantity: 2 }] });
    await callOk(token, "add_to_draft", { items: [{ product: FLOUR, quantity: 1 }], order_ref: "DRAFT-1" });

    const submitted = await callOk(token, "submit_draft");
    expect(submitted.structuredContent).toMatchObject({
      order_ref: "DRAFT-1",
      customer: TINY.customer,
      lines: [{ product: FLOUR, quantity: 3, unit_price: 25, line_total: 75 }],
      total: 75,
      already_submitted: false,
    });
    expect((await callOk(token, "view_draft")).structuredContent).toMatchObject({ items: [] });
    expect(await draftOrders(orgId)).toHaveLength(1);
  });

  it("never orders one draft twice: a retry returns the order it already made", async () => {
    const { orgId, userId } = await seededUser("Faraz");
    const tenant = { orgId, userId, role: "admin", tier: "shared", database: null, clientId: "test", requestId: "test" } as TenantContext;
    const draft = await userState(tenant).addToDraft({ customer_email: CUSTOMER, items: [{ product: FLOUR, quantity: 5 }] }, Date.now());
    if (!draft.ok) throw new Error("add failed");
    const input = { customer_email: CUSTOMER, items: draft.draft.items };

    // As if the connection dropped after the order was saved, before the draft was cleared.
    const first = await recordOrder(tenant, input, { draftId: draft.draft.draftId });
    const retry = await recordOrder(tenant, input, { draftId: draft.draft.draftId });
    expect(first).toMatchObject({ ok: true, alreadySubmitted: false });
    expect(retry).toMatchObject({ ok: true, alreadySubmitted: true });
    if (!first.ok || !retry.ok) throw new Error("unreachable");
    expect(retry.order).toEqual(first.order);
    expect(await draftOrders(orgId)).toHaveLength(1);
  });

  it("two simultaneous submits of one draft make exactly one order", async () => {
    const { orgId, userId } = await seededUser("Ghazal");
    const tenant = { orgId, userId, role: "admin", tier: "shared", database: null, clientId: "test", requestId: "test" } as TenantContext;
    const draftId = crypto.randomUUID();
    const input = { customer_email: CUSTOMER, items: [{ product: FLOUR, quantity: 1 }] };
    const results = await Promise.all([recordOrder(tenant, input, { draftId }), recordOrder(tenant, input, { draftId })]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.filter((r) => r.ok && r.alreadySubmitted)).toHaveLength(1);
    expect(await draftOrders(orgId)).toHaveLength(1);
  });

  it("refuses an unknown product or customer, orders nothing, and keeps the draft to fix", async () => {
    const { token, orgId } = await seededUser("Haris");
    await callOk(token, "add_to_draft", { customer_email: CUSTOMER, items: [{ product: "No Such Flour", quantity: 1 }] });
    expect(await callRefused(token, "submit_draft")).toContain('No product named "No Such Flour"');
    expect((await callOk(token, "view_draft")).structuredContent).toMatchObject({ items: [{ product: "No Such Flour" }] });

    await callOk(token, "clear_draft");
    await callOk(token, "add_to_draft", { customer_email: "nobody@example.com", items: [{ product: FLOUR, quantity: 1 }] });
    expect(await callRefused(token, "submit_draft")).toContain("No customer with the email nobody@example.com");
    expect(await draftOrders(orgId)).toHaveLength(0);
  });

  it("refuses a draft with no customer before touching the database", async () => {
    const { token } = await seededUser("Iram");
    await callOk(token, "add_to_draft", { items: [{ product: FLOUR, quantity: 1 }] });
    expect(await callRefused(token, "submit_draft")).toContain("no customer");
  });
});
