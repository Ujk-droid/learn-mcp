import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN } from "../helpers";
import { deleteCompanySales, hasDb, seedDemoInto, seedTinyCompany, TINY } from "../sales-helpers";

/**
 * Step 09: a screen shows only the signed-in company's data.
 *
 * The widgets get data ONLY from tool calls on /mcp, so these tests call
 * the same tools the screens use, the way the host does on the widget's
 * behalf: with one company's token, then the other's.
 */

type FormOptions = {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; price: number }[];
  truncated: boolean;
  prefill: { customer_email: string | null; items: { product: string; quantity: number }[] };
};

let demoToken: string, tinyToken: string;
let demoOrg: string, tinyOrg: string;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  demoToken = await connect(newUser("Javeria"));
  tinyToken = await connect(newUser("Kamran"));
  demoOrg = claimsOf(demoToken).org_id as string;
  tinyOrg = claimsOf(tinyToken).org_id as string;
  if (!hasDb) return;
  await seedDemoInto(demoOrg);
  await seedTinyCompany(tinyOrg);
}, 180_000);

afterAll(async () => {
  if (hasDb) await deleteCompanySales([demoOrg, tinyOrg].filter(Boolean));
});

const formFor = async (token: string, args: Record<string, unknown> = {}) =>
  (await callOk(token, "open_order_form", args)).structuredContent as FormOptions;

describe.skipIf(!hasDb)("the order form's pick lists", { timeout: 120_000 }, () => {
  it("lists only the caller's company customers and products", async () => {
    const demo = await formFor(demoToken);
    const tiny = await formFor(tinyToken);

    expect(tiny.customers.map((c) => c.name)).toEqual([TINY.customer]);
    expect(tiny.products.map((p) => p.name)).toEqual(["Sourdough Flour 16kg"]);

    expect(demo.products).toHaveLength(16);
    expect(demo.customers.length).toBeGreaterThan(1);
    expect(demo.customers.map((c) => c.name)).not.toContain(TINY.customer);
    expect(demo.products.map((p) => p.name)).not.toContain("Sourdough Flour 16kg");
    expect(demo.truncated).toBe(false);
  });

  it("echoes the model's pre-fill without saving anything", async () => {
    const before = (await callOk(tinyToken, "list_orders", {})).structuredContent as { orders: unknown[] };
    const form = await formFor(tinyToken, {
      customer_email: "Orders@Kestrel.example.com",
      items: [{ product: "Sourdough Flour 16kg", quantity: 3 }],
    });
    expect(form.prefill).toEqual({ customer_email: "orders@kestrel.example.com", items: [{ product: "Sourdough Flour 16kg", quantity: 3 }] });
    const after = (await callOk(tinyToken, "list_orders", {})).structuredContent as { orders: unknown[] };
    expect(after.orders).toHaveLength(before.orders.length);
  });

  it("a form submitted for another company's customer is refused, and nothing is saved", async () => {
    const demo = await formFor(demoToken);
    const someoneElses = demo.customers[0]!.email;
    // What the form sends on submit, but with the OTHER company's token.
    const message = await callRefused(tinyToken, "create_order", {
      customer_email: someoneElses,
      items: [{ product: "Sourdough Flour 16kg", quantity: 1 }],
    });
    expect(message).toContain("No customer with the email");
    const orders = (await callOk(tinyToken, "list_orders", {})).structuredContent as { orders: { order_ref: string }[] };
    expect(orders.orders.map((o) => o.order_ref)).toEqual(["KB-1"]);
  });

  it("the table's 'Load more' and the chart's regrouping stay inside the company", async () => {
    // Load more: the table calls list_orders again with the cursor.
    const first = (await callOk(demoToken, "list_orders", { limit: 5 })).structuredContent as { nextCursor: string | null };
    expect(first.nextCursor).not.toBeNull();
    // The same cursor used by another company is only a position in ITS orders.
    const elsewhere = (await callOk(tinyToken, "list_orders", { limit: 5, cursor: first.nextCursor })).structuredContent as {
      orders: { order_ref: string }[];
    };
    expect(elsewhere.orders.every((o) => o.order_ref.startsWith("KB-"))).toBe(true);

    // Regroup: the chart calls get_sales_summary with another grouping.
    const byCustomer = (await callOk(tinyToken, "get_sales_summary", { by: "customer" })).structuredContent as { groups: { label: string }[] };
    expect(byCustomer.groups.map((g) => g.label)).toEqual([TINY.customer]);
  });
});
