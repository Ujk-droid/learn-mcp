import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callOk, callRefused, claimsOf, connect, mcpRequest, newUser, ORIGIN, rpcOk, type TestUser } from "../helpers";
import { COMPANY_TABLES, DEMO, deleteCompanySales, hasDb, hasEnterpriseDb, seedDemoInto, seedTinyCompany, TINY, withEnterpriseOwnerDb, withOwnerDb } from "../sales-helpers";
import { copyCompanySales } from "../../src/db/seed";
import { SKILL_URIS } from "../../src/skills/source";
import { WIDGETS } from "../../src/widgets/resources";

/**
 * Cross-tenant tests (book lessons 18.13 and 19.12): act as one company and
 * try every way across the line. Every attempt must FAIL.
 *
 * - Amna: a shared-tier company with the demo data.
 * - Bilal: a shared-tier company with one order.
 * - Enzo: a DEDICATED-tier company (its own database).
 *
 * The data matrix (data-matrix.test.ts) covers the database's own lock with
 * the WHERE clause removed; tenant-isolation.test.ts covers every sales tool.
 */

let amna: TestUser, bilal: TestUser, enzo: TestUser;
let amnaToken: string, bilalToken: string, enzoToken: string;
let amnaOrg: string, bilalOrg: string, enzoOrg: string;
const orgOf = (token: string) => claimsOf(token).org_id as string;

const setTier = (orgId: string, tier: "shared" | "dedicated", database: string | null) =>
  env.DB.prepare("INSERT OR REPLACE INTO tenant (orgId, tier, database) VALUES (?, ?, ?)").bind(orgId, tier, database).run();

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  amna = newUser("Amna");
  bilal = newUser("Bilal");
  enzo = newUser("Enzo");
  amnaToken = await connect(amna);
  bilalToken = await connect(bilal);
  enzoToken = await connect(enzo);
  amnaOrg = orgOf(amnaToken);
  bilalOrg = orgOf(bilalToken);
  enzoOrg = orgOf(enzoToken);
  // The operator moves Enzo's company to the dedicated tier (PLAN.md).
  await setTier(enzoOrg, "dedicated", "HYPERDRIVE_ENTERPRISE");

  if (hasDb) {
    await seedDemoInto(amnaOrg);
    await seedTinyCompany(bilalOrg);
  }
  if (hasEnterpriseDb) await withEnterpriseOwnerDb((db) => copyCompanySales(db, "demo", enzoOrg));
}, 120_000);

afterAll(async () => {
  await deleteCompanySales([amnaOrg, bilalOrg, enzoOrg].filter(Boolean));
  if (hasEnterpriseDb && enzoOrg) {
    await withEnterpriseOwnerDb(async (db) => {
      for (const table of COMPANY_TABLES) {
        await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [enzoOrg]);
      }
    });
  }
  // Live Neon cleanup across two databases can exceed the 10 s default, like the setup above.
}, 120_000);

describe("no tool lets the caller name a company or a user", () => {
  it("every tool refuses org_id, user_id, company and tenant arguments", async () => {
    const { tools } = await rpcOk<{ tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }>(amnaToken, "tools/list");
    expect(tools.length).toBeGreaterThanOrEqual(15);
    for (const tool of tools) {
      const properties = Object.keys(tool.inputSchema.properties ?? {});
      expect(properties.filter((p) => /org|company|tenant|user_?id/i.test(p)), tool.name).toEqual([]);
      for (const extra of [{ org_id: bilalOrg }, { orgId: bilalOrg }, { user_id: bilal.userId }, { company: bilalOrg }, { tenant: bilalOrg }]) {
        await callRefused(amnaToken, tool.name, extra);
      }
    }
  });

  it("offers no resources or prompts that could name another company's data", async () => {
    // No prompts.
    const prompts = (await (await mcpRequest(amnaToken, "prompts/list")).json()) as { result?: { prompts: unknown[] } };
    expect(prompts.result?.prompts ?? []).toEqual([]);
    // Step 10: one template, the skills extension's skill://{+path}. It takes a
    // file path, never a company: every read is answered from the CALLER's
    // skills only (skills-isolation.test.ts tries another company's playbook).
    const templates = (await (await mcpRequest(amnaToken, "resources/templates/list")).json()) as {
      result?: { resourceTemplates: { uriTemplate: string }[] };
    };
    expect(templates.result?.resourceTemplates.map((t) => t.uriTemplate)).toEqual(["skill://{+path}"]);
    // Step 09: the three fixed widget pages, which hold no data (widgets.test.ts
    // checks every company gets the same bytes). Step 10: the two skills'
    // SKILL.md, at fixed URIs that each caller's own company answers
    // (skills-isolation.test.ts checks two companies get different playbooks).
    const response = await mcpRequest(amnaToken, "resources/list");
    const body = (await response.json()) as { result?: { resources: { uri: string }[] } };
    const uris = body.result?.resources.map((r) => r.uri).sort() ?? [];
    expect(uris).toEqual([...Object.values(WIDGETS).map((w) => w.uri), SKILL_URIS.companyPlaybook, SKILL_URIS.monthlySalesReview].sort());
    const claims = claimsOf(amnaToken);
    for (const uri of uris) {
      expect(uri).not.toContain(claims.org_id as string);
      expect(uri).not.toContain(claims.sub as string);
    }
  });
});

describe("tenant-scoped cache keys", () => {
  it("a company never reads another company's cached settings", async () => {
    await env.TENANT_CACHE.put(`org:${bilalOrg}:settings`, JSON.stringify({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 999, monthlySalesThreshold: 999 }));
    const reply = await mcpRequest(amnaToken, "tools/call", { name: "get_company_settings", arguments: {} });
    const text = JSON.stringify(await reply.json());
    expect(text).not.toContain("PKR");
    expect(text).not.toContain("999");
    await env.TENANT_CACHE.delete(`org:${bilalOrg}:settings`);
  });
});

describe("tiers: the router fails closed", () => {
  it("a company whose database this deployment doesn't know is refused, never sent to the shared database", async () => {
    const zara = newUser("Zara");
    const token = await connect(zara);
    await setTier(orgOf(token), "dedicated", "HYPERDRIVE_SOMEWHERE_ELSE");
    const response = await mcpRequest(token, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain("database isn't available");
  });

  it.skipIf(hasEnterpriseDb)("a dedicated company's queries go to ITS database (unreachable here), not the shared one", async () => {
    const reply = await mcpRequest(enzoToken, "tools/call", { name: "list_orders", arguments: {} });
    const text = JSON.stringify(await reply.json());
    expect(text).toContain("unavailable");
  });
});

describe.skipIf(!hasDb)("guessed ids (shared tier)", () => {
  it("a forged list_orders cursor holding another company's order id shows only the caller's orders", async () => {
    const amnaOrder = await withOwnerDb(async (db) =>
      (await db.query<{ order_id: string; d: string }>("SELECT order_id::text, order_date::text AS d FROM orders WHERE org_id = $1 ORDER BY order_date DESC LIMIT 1", [amnaOrg])).rows[0]!,
    );
    const cursor = btoa(JSON.stringify({ d: "2999-12-31", id: amnaOrder.order_id })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const page = (await callOk(bilalToken, "list_orders", { cursor, limit: 50 })).structuredContent as { orders: { customer: string }[] };
    expect(page.orders.length).toBeLessThanOrEqual(TINY.orders);
    for (const order of page.orders) expect(order.customer).toBe(TINY.customer);
  });

  it("a real nextCursor from another company's text shows only the caller's own orders", async () => {
    // Amna pages; her cursor appears in the tool's text, where anyone could copy it.
    const amnaPage = await callOk(amnaToken, "list_orders", { limit: 5 });
    const amnaCursor = /nextCursor: (\S+)/.exec(amnaPage.content.map((c) => c.text ?? "").join("\n"))?.[1];
    expect(amnaCursor).toBeTypeOf("string");
    // Bilal uses it: it's only a position, applied inside HIS company.
    const page = (await callOk(bilalToken, "list_orders", { cursor: amnaCursor, limit: 50 })).structuredContent as { orders: { customer: string }[] };
    expect(page.orders.length).toBeLessThanOrEqual(TINY.orders);
    for (const order of page.orders) expect(order.customer).toBe(TINY.customer);
  });

  it("create_order can't reach another company's customer by email", async () => {
    const message = await callRefused(bilalToken, "create_order", {
      customer_email: "orders@harborlane.example.com", // one of Amna's customers
      items: [{ product: "Sourdough Flour 16kg", quantity: 1 }],
    });
    expect(message).not.toContain("Harbor Lane");
  });
});

describe.skipIf(!hasEnterpriseDb)("the dedicated tier", () => {
  it("Enzo's data comes from his own database", async () => {
    const totals = (await callOk(enzoToken, "answer_business_question", { question: "average_order_value" })).structuredContent as {
      rows: { orders: number; revenue: number }[];
    };
    expect(totals.rows[0]).toMatchObject({ orders: DEMO.orders, revenue: DEMO.revenue });
  });

  it("the shared database holds none of Enzo's rows, and shared companies can't see them", async () => {
    const shared = await withOwnerDb(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [enzoOrg])).rows[0]!.n);
    expect(shared).toBe(0);
    const bilalTotals = (await callOk(bilalToken, "answer_business_question", { question: "average_order_value" })).structuredContent as {
      rows: { orders: number }[];
    };
    expect(bilalTotals.rows[0]?.orders).toBe(TINY.orders);
  });
});
