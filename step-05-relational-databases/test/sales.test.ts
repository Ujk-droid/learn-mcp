import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/sales/questions";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN, rpcOk } from "./helpers";
import { DEMO, deleteCompanySales, hasDb, seedDemoInto } from "./sales-helpers";

/**
 * The three read-only sales tools, against a company holding a copy of the
 * demo data (the same data the migrations load).
 */

let token: string;
let orgId: string;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  token = await connect(newUser("Farah"));
  orgId = claimsOf(token).org_id as string;
  if (hasDb) await seedDemoInto(orgId);
}, 120_000);

afterAll(async () => {
  if (orgId) await deleteCompanySales([orgId]);
});

type Rows<T = Record<string, unknown>> = { rows: T[] };
const ask = async <T = Record<string, unknown>>(args: Record<string, unknown>) =>
  ((await callOk(token, "answer_business_question", args)).structuredContent as Rows<T>).rows;

describe("tool definitions", () => {
  it("lists the three sales tools as read-only, and no notes tools", async () => {
    const { tools } = await rpcOk<{ tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }>(token, "tools/list");
    const names = tools.map((t) => t.name);
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      expect(names).toContain(name);
      expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
    expect(names.some((n) => n.includes("note"))).toBe(false);
  });

  // Draft-07-only validators (the MCP Inspector's) can't compile a schema
  // that names the 2020-12 meta-schema, and then draw no input form.
  it("advertises plain JSON Schema: no $schema line, the menu as a string enum, unknown keys closed", async () => {
    type Listed = { name: string; inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown> };
    const { tools } = await rpcOk<{ tools: Listed[] }>(token, "tools/list");
    for (const tool of tools) {
      expect(JSON.stringify(tool.inputSchema), tool.name).not.toContain("$schema");
      expect(JSON.stringify(tool.outputSchema ?? {}), tool.name).not.toContain("$schema");
      expect(tool.inputSchema.type, tool.name).toBe("object");
    }
    const input = (name: string) => tools.find((t) => t.name === name)!.inputSchema;
    expect(input("answer_business_question")).toMatchObject({
      properties: { question: { type: "string", enum: [...QUESTION_NAMES] } },
      required: ["question"],
      additionalProperties: false,
    });
    expect(input("compare_designs")).toMatchObject({
      properties: { comparison: { type: "string" } },
      required: ["comparison"],
      additionalProperties: false,
    });
  });
});

describe("inputs are a fixed menu, never SQL", () => {
  it.each([
    [{ question: "SELECT * FROM customers" }],
    [{ question: "best_customers; DROP TABLE orders" }],
    [{ question: "best_customers", sql: "SELECT 1" }],
    [{ question: "best_customers", limit: 0 }],
    [{ question: "best_customers", limit: 51 }],
    [{ question: "monthly_revenue", year: 1999 }],
    [{}],
  ])("refuses %j", async (args) => {
    await callRefused(token, "answer_business_question", args);
  });

  it("refuses an unknown comparison or extra arguments", async () => {
    await callRefused(token, "compare_designs", { comparison: "everything" });
    await callRefused(token, "describe_schema", { table: "customers" });
  });
});

describe.skipIf(!hasDb)("answer_business_question", () => {
  it.each(QUESTION_NAMES)("answers %s", async (question) => {
    const rows = await ask({ question });
    expect(rows.length).toBeGreaterThan(0);
  });

  it("totals match the demo data", async () => {
    const [totals] = await ask<{ orders: number; revenue: number }>({ question: "average_order_value" });
    expect(totals).toMatchObject({ orders: DEMO.orders, revenue: DEMO.revenue });
  });

  it("monthly revenue adds up to the total", async () => {
    const months = await ask<{ revenue: number }>({ question: "monthly_revenue" });
    expect(months).toHaveLength(12);
    const sum = months.reduce((total, m) => total + m.revenue, 0);
    expect(sum).toBeCloseTo(DEMO.revenue, 2);
  });

  it("filters by year", async () => {
    const months = await ask<{ month: string }>({ question: "monthly_revenue", year: 2025 });
    expect(months.map((m) => m.month)).toEqual(["2025-12"]);
    expect(await ask({ question: "top_products", year: 2024 })).toEqual([]);
  });

  it("respects the limit on ranked questions", async () => {
    expect(await ask({ question: "top_products", limit: 3 })).toHaveLength(3);
    expect(await ask({ question: "best_customers" })).toHaveLength(10); // default
  });

  it("shows each customer once, with today's city", async () => {
    const rows = await ask<{ customer: string; city: string }>({ question: "best_customers", limit: 50 });
    expect(rows).toHaveLength(11);
    expect(rows.find((r) => r.customer === "Harbor Lane Grocers")?.city).toBe("Southampton");
    expect(rows.map((r) => r.customer)).not.toContain("Maple St. Market");
  });

  it("finds the product that sold only once as the slowest mover", async () => {
    const [slowest] = await ask<{ product: string; units: number }>({ question: "slow_movers", limit: 1 });
    expect(slowest).toMatchObject({ product: "Beeswax Candles pack of 6", units: 12 });
  });
});

describe.skipIf(!hasDb)("describe_schema", () => {
  type Table = { name: string; rowsInYourCompany: number; primaryKey: string; foreignKeys: string[]; columns: { name: string; comment?: string }[] };
  let tables: Table[];
  beforeAll(async () => {
    tables = ((await callOk(token, "describe_schema")).structuredContent as { tables: Table[] }).tables;
  });

  it("describes the five normalized tables with this company's row counts", () => {
    expect(tables.map((t) => [t.name, t.rowsInYourCompany])).toEqual([
      ["categories", 5],
      ["customers", 11],
      ["products", 16],
      ["orders", 118],
      ["order_items", 301],
    ]);
  });

  it("shows the company in every key", () => {
    for (const table of tables) {
      expect(table.primaryKey).toMatch(/^PRIMARY KEY \(org_id, /);
      for (const fk of table.foreignKeys) expect(fk).toMatch(/^FOREIGN KEY \(org_id, /);
    }
  });

  it("explains the copy kept on purpose", () => {
    const unitPrice = tables.find((t) => t.name === "order_items")?.columns.find((c) => c.name === "unit_price");
    expect(unitPrice?.comment).toContain("Deliberately copied");
  });
});

describe.skipIf(!hasDb)("compare_designs", () => {
  type Side = { orders: number; revenue: number | null } | null;
  type Result = { differences: { label: string | null; flat: Side; normalized: Side }[]; anomalies: Record<string, unknown[]> };
  const compare = async (comparison: string) => {
    const result = await callOk(token, "compare_designs", { comparison });
    return { text: result.content[0]!.text, ...(result.structuredContent as Result) };
  };

  it("explains Harbor Lane's two cities", async () => {
    const { text, differences } = await compare("revenue_by_city");
    expect(text).toContain("Portsmouth, Southampton");
    // The spreadsheet still books revenue to Portsmouth; the normalized
    // design has one city per customer, so Portsmouth has none.
    expect(differences.find((d) => d.label === "Portsmouth")).toMatchObject({ normalized: null });
  });

  it("shows the spreadsheet splitting one customer in two", async () => {
    const { differences } = await compare("best_customers");
    expect(differences.find((d) => d.label === "Maple St. Market")).toMatchObject({ normalized: null });
  });

  it("shows the spreadsheet under-counting revenue it can't price", async () => {
    const { differences, anomalies } = await compare("total_revenue");
    const total = differences.find((d) => d.label === "all sales");
    expect(total?.normalized?.revenue).toBe(DEMO.revenue);
    expect(total?.flat?.revenue).toBeLessThan(DEMO.revenue);
    expect(anomalies.cellsWithSeveralProducts).toHaveLength(3);
  });
});
