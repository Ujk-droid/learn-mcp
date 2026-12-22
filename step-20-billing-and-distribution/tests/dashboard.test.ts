import { exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import dashboardPrompts from "../evals/dashboard-prompts.json";
import { previousPeriod } from "../src/tools/sales-dashboard";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN, rpcOk } from "./helpers";
import { DEMO, deleteCompanySales, hasDb, seedDemoInto } from "./sales-helpers";

/**
 * Step 19: show_sales_dashboard, the intent-driven dashboard. Its numbers
 * must agree with get_sales_summary's (the same SQL), and every panel must
 * fit the shapes the widget library draws (widgets/lib/types.ts).
 */

type Kpi = { label: string; value: number; format: string; change?: number | null };
type Panel =
  | { kind: "kpis"; items: Kpi[] }
  | { kind: "chart"; title: string; format: string; bars: { label: string; value: number }[] }
  | { kind: "table"; title: string; columns: { key: string; label: string; format: string }[]; rows: Record<string, unknown>[]; more?: number }
  | { kind: "note"; text: string };
type Dashboard = { view: string; title: string; period: { from: string | null; to: string | null }; comparedWith: { from: string; to: string } | null; panels: Panel[] };

let token: string;
let orgId: string;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  token = await connect(newUser("Dashboard"));
  orgId = claimsOf(token).org_id as string;
  if (hasDb) await seedDemoInto(orgId);
}, 120_000);

afterAll(async () => {
  if (orgId) await deleteCompanySales([orgId]);
});

const dashboard = async (args: Record<string, unknown>) => (await callOk(token, "show_sales_dashboard", args)).structuredContent as Dashboard;
const kpi = (d: Dashboard, label: string) => (d.panels.find((p) => p.kind === "kpis") as Extract<Panel, { kind: "kpis" }>).items.find((k) => k.label === label)!;

describe("the tool and its eval set", () => {
  type Tool = { name: string; inputSchema: { properties?: Record<string, unknown> }; annotations?: Record<string, boolean>; _meta?: { ui?: { resourceUri?: string } } };
  let tools: Map<string, Tool>;
  beforeAll(async () => {
    const { tools: list } = await rpcOk<{ tools: Tool[] }>(token, "tools/list");
    tools = new Map(list.map((t) => [t.name, t]));
  });

  it("is read-only and opens the dashboard widget", () => {
    const tool = tools.get("show_sales_dashboard")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(tool._meta?.ui?.resourceUri).toBe("ui://stockroom/dashboard.html");
  });

  it("has 20 dashboard prompts with unique ids, from a manager and staff", () => {
    expect(dashboardPrompts).toHaveLength(20);
    expect(new Set(dashboardPrompts.map((p) => p.id)).size).toBe(20);
    expect(new Set(dashboardPrompts.map((p) => p.role))).toEqual(new Set(["manager", "staff"]));
  });

  it.each(dashboardPrompts.map((p) => [p.id, p] as const))("%s expects a real tool, real arguments, the right read-only flag and widget", (_id, p) => {
    const tool = tools.get(p.tool);
    expect(tool, `no tool named ${p.tool}`).toBeDefined();
    for (const key of Object.keys(p.args)) expect(Object.keys(tool!.inputSchema.properties ?? {})).toContain(key);
    expect(tool!.annotations?.readOnlyHint === true).toBe(p.readOnly);
    expect(tool!._meta?.ui?.resourceUri).toBe(p.widget);
  });
});

describe("inputs are checked before any query runs", () => {
  it.each([
    [{ view: "map" }],
    [{ view: "overview", from: "2026-02-30" }],
    [{ view: "overview", from: "2026-06-01", to: "2026-01-01" }],
    [{ view: "overview", top: 2 }],
    [{ view: "overview", top: 50 }],
    [{ view: "overview", org_id: "someone-else" }],
    [{ view: "compare" }],
    [{ view: "compare", from: "2026-10-01" }],
    [{ view: "compare", from: "2026-10-01", to: "2026-10-31", compare_from: "2026-09-01" }],
    [{ view: "compare", from: "2026-10-01", to: "2026-10-31", compare_from: "2026-09-30", compare_to: "2026-09-01" }],
    [{ view: "overview", compare_from: "2026-09-01", compare_to: "2026-09-30" }],
  ])("refuses %j", async (args) => {
    await callRefused(token, "show_sales_dashboard", args);
  });
});

describe("previousPeriod", () => {
  it("is the period of the same length just before", () => {
    expect(previousPeriod("2026-10-01", "2026-10-31")).toEqual({ from: "2026-08-31", to: "2026-09-30" });
    expect(previousPeriod("2026-07-01", "2026-09-30")).toEqual({ from: "2026-03-31", to: "2026-06-30" });
    expect(previousPeriod("2026-03-01", "2026-03-01")).toEqual({ from: "2026-02-28", to: "2026-02-28" });
  });
});

describe.skipIf(!hasDb)("the views, against the demo data", { timeout: 120_000 }, () => {
  it("overview: KPIs match the demo totals, with the month chart and the top tables", async () => {
    const d = await dashboard({ view: "overview" });
    expect(d.panels.map((p) => p.kind)).toEqual(["kpis", "chart", "table", "table"]);
    expect(kpi(d, "Orders").value).toBe(DEMO.orders);
    expect(kpi(d, "Revenue").value).toBeCloseTo(DEMO.revenue, 2);
    expect(kpi(d, "Average order").value).toBeCloseTo(DEMO.revenue / DEMO.orders, 2);
    const chart = d.panels[1] as Extract<Panel, { kind: "chart" }>;
    expect(chart.bars).toHaveLength(12);
    expect(chart.bars.reduce((sum, b) => sum + b.value, 0)).toBeCloseTo(DEMO.revenue, 2);
    expect((d.panels[2] as Extract<Panel, { kind: "table" }>).rows).toHaveLength(5);
  });

  it("agrees with get_sales_summary for the same month", async () => {
    const d = await dashboard({ view: "overview", from: "2026-10-01", to: "2026-10-31" });
    const s = (await callOk(token, "get_sales_summary", { by: "month", from: "2026-10-01", to: "2026-10-31" })).structuredContent as {
      totals: { orders: number; revenue: number };
    };
    expect(kpi(d, "Orders").value).toBe(s.totals.orders);
    expect(kpi(d, "Revenue").value).toBeCloseTo(s.totals.revenue, 2);
  });

  it("compare: changes are computed against the month before, by default", async () => {
    const d = await dashboard({ view: "compare", from: "2026-10-01", to: "2026-10-31" });
    expect(d.comparedWith).toEqual({ from: "2026-08-31", to: "2026-09-30" });
    const october = kpi(d, "Revenue");
    const earlier = await dashboard({ view: "overview", from: "2026-08-31", to: "2026-09-30" });
    const before = kpi(earlier, "Revenue").value;
    expect(october.change).toBeCloseTo((october.value - before) / before, 2);
    const table = d.panels.find((p) => p.kind === "table") as Extract<Panel, { kind: "table" }>;
    expect(table.columns.map((c) => c.key)).toEqual(["label", "current", "previous", "change"]);
  });

  it("trend: months in time order, the first with no change", async () => {
    const d = await dashboard({ view: "trend" });
    const table = d.panels.find((p) => p.kind === "table") as Extract<Panel, { kind: "table" }>;
    const months = table.rows.map((r) => r.label as string);
    expect(months).toEqual([...months].sort());
    expect(table.rows[0]!.change).toBeNull();
  });

  it("products, customers and categories: top N, and how many more there are", async () => {
    for (const view of ["products", "customers", "categories"]) {
      const d = await dashboard({ view, top: 3 });
      const table = d.panels.find((p) => p.kind === "table") as Extract<Panel, { kind: "table" }>;
      expect(table.rows.length, view).toBeLessThanOrEqual(3);
      const chart = d.panels.find((p) => p.kind === "chart") as Extract<Panel, { kind: "chart" }>;
      expect(chart.bars.map((b) => b.label), view).toEqual(table.rows.map((r) => r.label));
    }
    const products = await dashboard({ view: "products", top: 3 });
    const table = products.panels.find((p) => p.kind === "table") as Extract<Panel, { kind: "table" }>;
    const sold = ((await callOk(token, "get_sales_summary", { by: "product" })).structuredContent as { totals: { groups: number } }).totals.groups;
    expect(table.more).toBe(sold - 3);
  });

  it("an empty period says so in a note, instead of a blank screen", async () => {
    const d = await dashboard({ view: "overview", from: "2010-01-01", to: "2010-12-31" });
    expect(kpi(d, "Orders").value).toBe(0);
    expect(d.panels.at(-1)).toMatchObject({ kind: "note" });
  });
});
