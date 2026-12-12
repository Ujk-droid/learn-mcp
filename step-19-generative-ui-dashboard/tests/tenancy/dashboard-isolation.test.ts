import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callOk, claimsOf, connect, newUser, ORIGIN } from "../helpers";
import { DEMO, deleteCompanySales, hasDb, seedDemoInto, seedTinyCompany, TINY } from "../sales-helpers";

/**
 * Step 19: every dashboard view shows only the caller's company. Two
 * companies with very different data (the demo copy, and one 100.00 order),
 * every view asked by each, and nothing of one may appear in the other's.
 */

type Dashboard = { panels: ({ kind: string } & Record<string, unknown>)[] };
const VIEWS = ["overview", "trend", "products", "customers", "categories"] as const;

let demoToken: string, tinyToken: string;
let demoOrg: string, tinyOrg: string;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  demoToken = await connect(newUser("Dashboarda"));
  tinyToken = await connect(newUser("Dashboardb"));
  demoOrg = claimsOf(demoToken).org_id as string;
  tinyOrg = claimsOf(tinyToken).org_id as string;
  if (!hasDb) return;
  await seedDemoInto(demoOrg);
  await seedTinyCompany(tinyOrg);
}, 180_000);

afterAll(async () => {
  if (hasDb) await deleteCompanySales([demoOrg, tinyOrg].filter(Boolean));
});

const view = async (token: string, args: Record<string, unknown>) => (await callOk(token, "show_sales_dashboard", args)).structuredContent as Dashboard;
const revenueOf = (d: Dashboard) => ((d.panels[0] as unknown as { items: { label: string; value: number }[] }).items.find((k) => k.label === "Revenue")!).value;

describe.skipIf(!hasDb)("the dashboard is scoped to the caller's company", { timeout: 180_000 }, () => {
  it.each(VIEWS)("%s: each company sees only its own totals and labels", async (name) => {
    const demo = await view(demoToken, { view: name, top: 15 });
    const tiny = await view(tinyToken, { view: name, top: 15 });

    expect(revenueOf(tiny)).toBeCloseTo(TINY.revenue, 2);
    expect(revenueOf(demo)).toBeCloseTo(DEMO.revenue, 2);
    // The tiny company's only customer never appears on the other's screen, and the reverse.
    expect(JSON.stringify(demo)).not.toContain(TINY.customer);
    const demoCustomers = (await view(demoToken, { view: "customers", top: 15 })).panels.find((p) => p.kind === "table") as unknown as { rows: { label: string }[] };
    for (const row of demoCustomers.rows) expect(JSON.stringify(tiny)).not.toContain(row.label);
  });

  it("compare: the earlier period is the caller's too", async () => {
    const tiny = await view(tinyToken, { view: "compare", from: "2000-01-01", to: "2030-12-31" });
    expect(revenueOf(tiny)).toBeCloseTo(TINY.revenue, 2);
  });

  it("a company with no sales sees an empty dashboard, never someone else's", async () => {
    const emptyToken = await connect(newUser("Dashboardc"));
    const empty = await view(emptyToken, { view: "overview" });
    expect(revenueOf(empty)).toBe(0);
    expect(empty.panels.at(-1)).toMatchObject({ kind: "note" });
  });
});
