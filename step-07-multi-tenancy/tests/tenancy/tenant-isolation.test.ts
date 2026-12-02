import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auth } from "../../src/auth";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN, type TestUser } from "../helpers";
import { DEMO, deleteCompanySales, hasDb, seedDemoInto, seedTinyCompany, TINY } from "../sales-helpers";

/**
 * Cross-company isolation, through real tokens and the real tools:
 *
 * - Amna: admin of her own company, which has the demo sales data (118 orders).
 * - Bilal: a separate user in a separate company with different data (1 order).
 * - Chen: a MEMBER of Amna's company (same tenant, different user).
 * - Dua: a company with no sales data at all.
 *
 * Each company must see only its own sales, and only an admin may list members.
 */

let amna: TestUser, bilal: TestUser, chen: TestUser;
let amnaToken: string, bilalToken: string, chenToken: string;
let amnaOrg: string, bilalOrg: string;
const companiesToClean: string[] = [];

const orgOf = (token: string) => claimsOf(token).org_id as string;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`); // warm up module loading

  amna = newUser("Amna");
  bilal = newUser("Bilal");
  chen = newUser("Chen");
  amnaToken = await connect(amna);
  bilalToken = await connect(bilal);
  amnaOrg = orgOf(amnaToken);
  bilalOrg = orgOf(bilalToken);

  // Chen signs up (getting his own personal company), then Amna's company
  // adds him as a member, and he switches his session to it before
  // connecting, so his token carries Amna's company.
  await connect(chen);
  await auth.api.addMember({ body: { userId: chen.userId!, organizationId: amnaOrg, role: "member" } });
  const switched = await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie: chen.cookie!, "cf-connecting-ip": chen.ip },
    body: JSON.stringify({ organizationId: amnaOrg }),
  });
  expect(switched.status, await switched.clone().text()).toBe(200);
  chenToken = await connect(chen);
  expect(orgOf(chenToken)).toBe(amnaOrg);

  if (hasDb) {
    companiesToClean.push(amnaOrg, bilalOrg);
    await seedDemoInto(amnaOrg);
    await seedTinyCompany(bilalOrg);
  }
}, 120_000);

afterAll(async () => {
  await deleteCompanySales(companiesToClean);
});

type Totals = { rows: { orders: number; revenue: number }[] };
const totalsOf = async (token: string) =>
  ((await callOk(token, "answer_business_question", { question: "average_order_value" })).structuredContent as Totals).rows[0];

describe.skipIf(!hasDb)("sales data is per company", () => {
  it("each company sees only its own totals", async () => {
    expect(await totalsOf(amnaToken)).toMatchObject({ orders: DEMO.orders, revenue: DEMO.revenue });
    expect(await totalsOf(bilalToken)).toMatchObject({ orders: TINY.orders, revenue: TINY.revenue });
  });

  it("a member of the same company sees that company's data", async () => {
    expect(await totalsOf(chenToken)).toMatchObject({ orders: DEMO.orders, revenue: DEMO.revenue });
  });

  it("customer lists never include another company's customers", async () => {
    const names = async (token: string) =>
      ((await callOk(token, "answer_business_question", { question: "best_customers", limit: 50 })).structuredContent as {
        rows: { customer: string }[];
      }).rows.map((r) => r.customer);

    const bilals = await names(bilalToken);
    expect(bilals).toEqual([TINY.customer]);
    const amnas = await names(amnaToken);
    expect(amnas).toContain("Harbor Lane Grocers");
    expect(amnas).not.toContain(TINY.customer);
  });

  it("describe_schema counts only the caller's company's rows", async () => {
    const ordersRows = async (token: string) =>
      ((await callOk(token, "describe_schema")).structuredContent as { tables: { name: string; rowsInYourCompany: number }[] }).tables.find(
        (t) => t.name === "orders",
      )?.rowsInYourCompany;
    expect(await ordersRows(amnaToken)).toBe(DEMO.orders);
    expect(await ordersRows(bilalToken)).toBe(TINY.orders);
  });

  it("compare_designs reads only the caller's spreadsheet and anomalies", async () => {
    const amnaResult = (await callOk(amnaToken, "compare_designs", { comparison: "revenue_by_city" })).structuredContent as {
      anomalies: { customersWithConflictingDetails: { email: string }[] };
    };
    expect(amnaResult.anomalies.customersWithConflictingDetails.map((c) => c.email)).toContain("orders@harborlane.example.com");

    // Bilal's company never imported a spreadsheet, so it has nothing to
    // compare and no anomalies, and certainly not Amna's.
    const bilalResult = await callOk(bilalToken, "compare_designs", { comparison: "revenue_by_city" });
    expect(bilalResult.content[0]!.text).toContain("no imported sales spreadsheet");
    expect((bilalResult.structuredContent as { anomalies: { customersWithConflictingDetails: unknown[] } }).anomalies.customersWithConflictingDetails).toEqual([]);
  });

  it("no tool lets the caller name a company", async () => {
    // The company comes only from the token. An extra argument is rejected.
    const message = await callRefused(bilalToken, "answer_business_question", { question: "best_customers", org_id: amnaOrg });
    expect(message).not.toContain("Harbor Lane");
  });

  it("a company with no sales data gets an honest empty answer", async () => {
    const dua = newUser("Dua");
    const token = await connect(dua);
    const result = await callOk(token, "answer_business_question", { question: "top_products" });
    expect(result.content[0]!.text).toContain("No sales data");
    expect((result.structuredContent as { rows: unknown[] }).rows).toEqual([]);
  });
});

describe("list_company_members is admin-only", () => {
  it("lists the admin's own company, and nobody else's", async () => {
    const { structuredContent } = await callOk(amnaToken, "list_company_members");
    const members = (structuredContent as { members: { email: string; role: string }[] }).members;
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: amna.email, role: "admin" }),
        expect.objectContaining({ email: chen.email, role: "member" }),
      ]),
    );
    expect(members.map((m) => m.email)).not.toContain(bilal.email);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const message = await callRefused(chenToken, "list_company_members");
    expect(message).toContain("Forbidden");
    expect(message).toContain('"member"');
  });

  it("applies a demotion on the very next call, with the same token", async () => {
    const solo = newUser("Dua");
    const token = await connect(solo);
    await callOk(token, "list_company_members"); // admin of her personal company

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(solo.userId!).run();
    const message = await callRefused(token, "list_company_members");
    expect(message).toContain("Forbidden");
  });
});
