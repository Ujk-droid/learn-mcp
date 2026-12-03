import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN, rpcOk } from "./helpers";
import { DEMO, deleteCompanySales, hasDb, seedDemoInto, withOwnerDb } from "./sales-helpers";

/**
 * list_orders, get_sales_summary and create_order, against a company holding
 * a copy of the demo data (118 orders, revenue 12,186.20).
 */

let token: string;
let orgId: string;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  token = await connect(newUser("Hina"));
  orgId = claimsOf(token).org_id as string;
  if (hasDb) await seedDemoInto(orgId);
}, 120_000);

afterAll(async () => {
  if (orgId) await deleteCompanySales([orgId]);
});

type Order = { order_ref: string; order_date: string; customer: string; total: number };
type Page = { orders: Order[]; nextCursor: string | null };
const page = async (args: Record<string, unknown>) => (await callOk(token, "list_orders", args)).structuredContent as Page;
const textOf = (result: { content: { text?: string }[] }) => result.content.map((c) => c.text ?? "").join("\n");

describe("tool definitions", () => {
  it("annotates the reads as read-only and create_order as an additive write", async () => {
    const { tools } = await rpcOk<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>(token, "tools/list");
    const annotations = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(annotations("list_orders")).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(annotations("get_sales_summary")).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(annotations("create_order")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });

  // Draft-07-only validators (the MCP Inspector's) can't compile a schema
  // that names the 2020-12 meta-schema, and then draw no input form.
  it("advertises plain JSON Schema for every tool: no $schema line, unknown keys closed", async () => {
    type Listed = { name: string; inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown> };
    const { tools } = await rpcOk<{ tools: Listed[] }>(token, "tools/list");
    for (const tool of tools) {
      expect(JSON.stringify(tool.inputSchema), tool.name).not.toContain("$schema");
      expect(JSON.stringify(tool.outputSchema ?? {}), tool.name).not.toContain("$schema");
      expect(tool.inputSchema.type, tool.name).toBe("object");
    }
    const input = (name: string) => tools.find((t) => t.name === name)!.inputSchema;
    for (const name of ["list_orders", "get_sales_summary", "create_order", "answer_business_question", "compare_designs"]) {
      expect(input(name), name).toMatchObject({ additionalProperties: false });
    }
    expect(input("get_sales_summary")).toMatchObject({
      properties: { by: { type: "string", enum: ["month", "product", "category", "customer"] } },
      required: ["by"],
    });
    expect(input("create_order")).toMatchObject({ required: expect.arrayContaining(["customer_email", "items"]) });
  });
});

describe("inputs are validated before any query runs", () => {
  it.each([
    ["list_orders", { from: "2026-02-30" }],
    ["list_orders", { from: "yesterday" }],
    ["list_orders", { limit: 0 }],
    ["list_orders", { limit: 51 }],
    ["list_orders", { customer: "x" }],
    ["list_orders", { org_id: "someone-else" }],
    ["list_orders", { cursor: "not-a-real-cursor" }],
    ["list_orders", { from: "2026-06-01", to: "2026-01-01" }],
    ["get_sales_summary", { by: "region" }],
    ["get_sales_summary", { by: "month", limit: 500 }],
    ["get_sales_summary", { by: "month", from: "2026-06-01", to: "2026-01-01" }],
    ["create_order", { customer_email: "not-an-email", items: [{ product: "Green Tea 100 bags", quantity: 1 }] }],
    ["create_order", { customer_email: "orders@harborlane.example.com", items: [] }],
    ["create_order", { customer_email: "orders@harborlane.example.com", items: [{ product: "Green Tea 100 bags", quantity: 0 }] }],
    ["create_order", { customer_email: "orders@harborlane.example.com", items: [{ product: "Green Tea 100 bags", quantity: 1, unit_price: 0.01 }] }],
    ["create_order", { customer_email: "orders@harborlane.example.com", items: [{ product: "A", quantity: 1 }, { product: "A", quantity: 2 }] }],
    ["create_order", { customer_email: "orders@harborlane.example.com", items: [{ product: "Green Tea 100 bags", quantity: 1 }], order_date: "2999-01-01" }],
    ["create_order", { customer_email: "orders@harborlane.example.com", items: [{ product: "Green Tea 100 bags", quantity: 1 }], order_ref: "bad ref!" }],
  ])("%s refuses %j", async (name, args) => {
    await callRefused(token, name, args);
  });
});

describe.skipIf(!hasDb)("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const seen: Order[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 20; pages++) {
      const result: Page = await page({ limit: 25, ...(cursor ? { cursor } : {}) });
      seen.push(...result.orders);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(DEMO.orders);
    expect(new Set(seen.map((o) => o.order_ref)).size).toBe(DEMO.orders);
    const dates = seen.map((o) => o.order_date);
    expect([...dates].sort().reverse()).toEqual(dates);
    const revenue = seen.reduce((sum, o) => sum + o.total, 0);
    expect(revenue).toBeCloseTo(DEMO.revenue, 2);
  });

  it("filters by date range, customer and product", async () => {
    const march = await page({ from: "2026-03-01", to: "2026-03-31", limit: 50 });
    expect(march.orders.length).toBeGreaterThan(0);
    expect(march.orders.every((o) => o.order_date >= "2026-03-01" && o.order_date <= "2026-03-31")).toBe(true);

    const harbor = await page({ customer: "HARBOR", limit: 50 });
    expect(harbor.orders.length).toBeGreaterThan(0);
    expect(harbor.orders.every((o) => o.customer === "Harbor Lane Grocers")).toBe(true);

    const tea = await page({ product: "green tea", limit: 50 });
    expect(tea.orders.length).toBeGreaterThan(0);
  });

  it("treats % and _ in a search as plain characters", async () => {
    const result = await callOk(token, "list_orders", { customer: "%%" });
    expect((result.structuredContent as Page).orders).toEqual([]);
  });

  it("keeps a page small: at most 50 orders and a cursor for the rest", async () => {
    const result = await page({ limit: 50 });
    expect(result.orders).toHaveLength(50);
    expect(result.nextCursor).toBeTypeOf("string");
  });

  // A client may show the model only the text content, so the text must
  // carry the exact cursor, the same one as in structuredContent.
  it("puts the exact nextCursor in the text, and none on the last page", async () => {
    const first = await callOk(token, "list_orders", { limit: 25 });
    const { nextCursor } = first.structuredContent as Page;
    expect(nextCursor).toBeTypeOf("string");
    expect(textOf(first)).toContain(`nextCursor: ${nextCursor}`);

    const last = await callOk(token, "list_orders", { limit: 50, from: "2026-11-01" });
    expect((last.structuredContent as Page).nextCursor).toBeNull();
    expect(textOf(last)).not.toContain("nextCursor");
  });

  it("pages through every order using only the cursor read from the text", async () => {
    const refs: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 20; pages++) {
      const result = await callOk(token, "list_orders", { limit: 25, ...(cursor ? { cursor } : {}) });
      refs.push(...(result.structuredContent as Page).orders.map((o) => o.order_ref));
      cursor = /nextCursor: (\S+)/.exec(textOf(result))?.[1];
      if (!cursor) break;
    }
    expect(refs).toHaveLength(DEMO.orders);
    expect(new Set(refs).size).toBe(DEMO.orders);
  });
});

describe.skipIf(!hasDb)("get_sales_summary", () => {
  type Summary = { groups: { label: string; revenue: number }[]; totals: { orders: number; revenue: number; groups: number } };
  const summary = async (args: Record<string, unknown>) => (await callOk(token, "get_sales_summary", args)).structuredContent as Summary;

  it("totals match the demo data, whichever way it's grouped", async () => {
    for (const by of ["month", "product", "category", "customer"]) {
      const result = await summary({ by, limit: 50 });
      expect(result.totals).toMatchObject({ orders: DEMO.orders, revenue: DEMO.revenue });
      const sum = result.groups.reduce((total, g) => total + g.revenue, 0);
      if (result.groups.length === result.totals.groups) expect(sum).toBeCloseTo(DEMO.revenue, 2);
    }
  });

  it("returns the latest months in time order when limited", async () => {
    const result = await summary({ by: "month", limit: 3 });
    expect(result.groups.map((g) => g.label)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(result.totals.groups).toBe(12);
  });

  it("applies the date range to groups and totals", async () => {
    const result = await summary({ by: "customer", from: "2026-01-01", to: "2026-01-31" });
    expect(result.totals.orders).toBeLessThan(DEMO.orders);
    expect(result.totals.orders).toBeGreaterThan(0);
  });
});

describe.skipIf(!hasDb)("create_order", () => {
  const countOrders = () =>
    withOwnerDb(async (db) => Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]?.n));

  it("records the order and its lines together, at today's catalog prices", async () => {
    const before = await countOrders();
    const result = await callOk(token, "create_order", {
      customer_email: "ORDERS@harborlane.example.com",
      items: [
        { product: "Green Tea 100 bags", quantity: 10 },
        { product: "Oat Biscuits 300g", quantity: 4 },
      ],
      order_date: "2026-11-30",
      order_ref: "PO-TEST-1",
    });
    const created = result.structuredContent as { order_ref: string; customer: string; lines: { product: string; unit_price: number; line_total: number }[]; total: number };
    expect(created.order_ref).toBe("PO-TEST-1");
    expect(created.customer).toBe("Harbor Lane Grocers");
    expect(created.lines).toHaveLength(2);
    expect(created.total).toBeCloseTo(created.lines.reduce((s, l) => s + l.line_total, 0), 2);
    expect(await countOrders()).toBe(before + 1);

    // unit_price was copied from the catalog price at the time of the sale.
    const stored = await withOwnerDb(async (db) =>
      (
        await db.query<{ same: boolean }>(
          `SELECT bool_and(oi.unit_price = p.list_price) AS same
             FROM orders o
             JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            WHERE o.org_id = $1 AND o.order_ref = 'PO-TEST-1'`,
          [orgId],
        )
      ).rows[0]?.same,
    );
    expect(stored).toBe(true);

    // It shows up first in list_orders.
    expect((await page({ customer: "harbor", limit: 1 })).orders[0]?.order_ref).toBe("PO-TEST-1");
  });

  it("refuses a repeated order_ref and creates nothing", async () => {
    const before = await countOrders();
    const message = await callRefused(token, "create_order", {
      customer_email: "orders@harborlane.example.com",
      items: [{ product: "Green Tea 100 bags", quantity: 1 }],
      order_ref: "PO-TEST-1",
    });
    expect(message).toContain("already exists in your company");
    expect(await countOrders()).toBe(before);
  });

  it("an unknown product rolls back the whole order, naming what was missing", async () => {
    const before = await countOrders();
    const message = await callRefused(token, "create_order", {
      customer_email: "orders@harborlane.example.com",
      items: [
        { product: "Green Tea 100 bags", quantity: 1 },
        { product: "Unicorn Tea", quantity: 1 },
      ],
    });
    expect(message).toContain('"Unicorn Tea"');
    expect(message).not.toContain("Green Tea 100 bags\"");
    expect(await countOrders()).toBe(before);
  });

  it("generates a reference when none is given", async () => {
    const result = await callOk(token, "create_order", {
      customer_email: "orders@harborlane.example.com",
      items: [{ product: "Green Tea 100 bags", quantity: 2 }],
    });
    expect((result.structuredContent as { order_ref: string }).order_ref).toMatch(/^SR-\d{8}-\d{3}$/);
  });
});
