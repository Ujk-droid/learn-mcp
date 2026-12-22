import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type TenantTx } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { isoDate } from "./dates";
import { databaseToolError, toolError } from "./errors";
import { GROUPINGS, type Grouping, totalsSql } from "./get-sales-summary";
import { plainSchema } from "./plain-schema";

/**
 * Step 19: the intent-driven sales dashboard (generative UI).
 *
 * The model turns what the manager asked ("how did we do last quarter?") into
 * a VIEW and a date range. This tool reads the numbers for that view from
 * Neon and answers with PANELS: KPI cards, a bar chart, tables and a short
 * note. The dashboard widget draws whatever panels arrive, with the shared
 * component library in widgets/lib/, so the screen fits the question instead
 * of the user learning a fixed dashboard.
 *
 * Same building blocks as get_sales_summary (every query through forTenant,
 * every join on org_id, row-level security underneath), read-only, and at
 * most MAX_TOP rows per table, so the result stays small for the model.
 */

const DEFAULT_TOP = 5;
const MAX_TOP = 15;

const VIEWS = {
  overview: "A period at a glance: revenue, orders, units and average order, revenue by month, and the top products and customers.",
  compare: "One period against another (by default the period of the same length just before): every KPI with its change, and categories side by side.",
  trend: "Revenue month by month, with the change from each month to the next.",
  products: "Which products sold best: revenue, orders and units per product.",
  customers: "Which customers bought most: revenue, orders and units per customer.",
  categories: "Revenue per product category.",
} as const;
type View = keyof typeof VIEWS;
const VIEW_NAMES = Object.keys(VIEWS) as [View, ...View[]];

// ---- The panels: the contract between this tool and widgets/lib/ ----------

const format = z.enum(["money", "count", "percent", "text"]);
const kpiPanel = z.object({
  kind: z.literal("kpis"),
  items: z.array(
    z.object({
      label: z.string(),
      value: z.number(),
      format,
      change: z.number().nullable().optional().describe("Change against the comparison period, as a fraction (0.12 = +12%). null when the earlier value was 0."),
    }),
  ),
});
const chartPanel = z.object({
  kind: z.literal("chart"),
  title: z.string(),
  format,
  bars: z.array(z.object({ label: z.string(), value: z.number() })),
});
const tablePanel = z.object({
  kind: z.literal("table"),
  title: z.string(),
  columns: z.array(z.object({ key: z.string(), label: z.string(), format })),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
  more: z.number().int().optional().describe("How many more rows exist than are shown."),
});
const notePanel = z.object({ kind: z.literal("note"), text: z.string() });
const panel = z.discriminatedUnion("kind", [kpiPanel, chartPanel, tablePanel, notePanel]);
export type Panel = z.infer<typeof panel>;

const range = z.object({ from: z.string().nullable(), to: z.string().nullable() });
const outputSchema = z.object({
  view: z.enum(VIEW_NAMES),
  title: z.string(),
  period: range,
  comparedWith: range.nullable(),
  panels: z.array(panel),
});
type Dashboard = z.infer<typeof outputSchema>;

// ---- Reading the numbers -----------------------------------------------------

type Totals = { orders: number; units: number; revenue: number; groups: number };
type Group = { label: string; orders: number; units: number; revenue: number };
type Range = { from: string | null; to: string | null };

const totals = async (tx: TenantTx, by: Grouping, r: Range): Promise<Totals> =>
  (await tx.query<Totals>(totalsSql(by), [r.from, r.to]))[0] ?? { orders: 0, units: 0, revenue: 0, groups: 0 };
const groups = (tx: TenantTx, by: Grouping, r: Range, limit: number): Promise<Group[]> =>
  tx.query<Group>(GROUPINGS[by].sql, [r.from, r.to, limit]);

/** The period of the same length that ends the day before `from`. */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const day = 86_400_000;
  const start = Date.parse(`${from}T00:00:00Z`);
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - start) / day) + 1;
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { from: iso(start - days * day), to: iso(start - day) };
}

const change = (now: number, before: number): number | null => (before === 0 ? null : Math.round(((now - before) / before) * 1000) / 1000);
const average = (t: Totals) => (t.orders === 0 ? 0 : Math.round((t.revenue / t.orders) * 100) / 100);

function kpis(now: Totals, before?: Totals): Panel {
  return {
    kind: "kpis",
    items: [
      { label: "Revenue", value: now.revenue, format: "money", ...(before && { change: change(now.revenue, before.revenue) }) },
      { label: "Orders", value: now.orders, format: "count", ...(before && { change: change(now.orders, before.orders) }) },
      { label: "Units", value: now.units, format: "count", ...(before && { change: change(now.units, before.units) }) },
      { label: "Average order", value: average(now), format: "money", ...(before && { change: change(average(now), average(before)) }) },
    ],
  };
}

const GROUP_COLUMNS = (first: string) => [
  { key: "label", label: first, format: "text" as const },
  { key: "orders", label: "Orders", format: "count" as const },
  { key: "units", label: "Units", format: "count" as const },
  { key: "revenue", label: "Revenue", format: "money" as const },
];
const groupTable = (title: string, first: string, rows: Group[], total: number): Panel => ({
  kind: "table",
  title,
  columns: GROUP_COLUMNS(first),
  rows,
  ...(total > rows.length && { more: total - rows.length }),
});
const bars = (title: string, rows: Group[]): Panel => ({ kind: "chart", title, format: "money", bars: rows.map((g) => ({ label: g.label, value: g.revenue })) });

/** Builds one view's panels inside ONE read-only transaction. */
async function buildPanels(tx: TenantTx, view: View, period: Range, compared: Range | null, top: number): Promise<Panel[]> {
  switch (view) {
    case "overview": {
      // One query after another: a transaction is one connection, which runs one query at a time.
      const t = await totals(tx, "month", period);
      const months = (await groups(tx, "month", period, 12)).reverse();
      const products = await groups(tx, "product", period, top);
      const customers = await groups(tx, "customer", period, top);
      return [
        kpis(t),
        bars("Revenue by month", months),
        groupTable(`Top ${products.length} products`, "Product", products, products.length),
        groupTable(`Top ${customers.length} customers`, "Customer", customers, customers.length),
      ];
    }
    case "compare": {
      const before = compared!;
      const now = await totals(tx, "category", period);
      const then = await totals(tx, "category", before);
      const catsNow = await groups(tx, "category", period, MAX_TOP);
      const catsThen = await groups(tx, "category", before, MAX_TOP);
      const earlier = new Map(catsThen.map((c) => [c.label, c.revenue]));
      const labels = [...new Set([...catsNow.map((c) => c.label), ...catsThen.map((c) => c.label)])];
      const rows = labels.map((label) => {
        const current = catsNow.find((c) => c.label === label)?.revenue ?? 0;
        const previous = earlier.get(label) ?? 0;
        return { label, current, previous, change: change(current, previous) };
      });
      rows.sort((a, b) => b.current - a.current);
      return [
        kpis(now, then),
        {
          kind: "table",
          title: "Revenue by category",
          columns: [
            { key: "label", label: "Category", format: "text" },
            { key: "current", label: "This period", format: "money" },
            { key: "previous", label: "Compared with", format: "money" },
            { key: "change", label: "Change", format: "percent" },
          ],
          rows,
        },
      ];
    }
    case "trend": {
      const t = await totals(tx, "month", period);
      const months = (await groups(tx, "month", period, 24)).reverse();
      const rows = months.map((m, i) => ({ label: m.label, orders: m.orders, revenue: m.revenue, change: i === 0 ? null : change(m.revenue, months[i - 1]!.revenue) }));
      return [
        kpis(t),
        bars("Revenue by month", months),
        {
          kind: "table",
          title: "Month by month",
          columns: [
            { key: "label", label: "Month", format: "text" },
            { key: "orders", label: "Orders", format: "count" },
            { key: "revenue", label: "Revenue", format: "money" },
            { key: "change", label: "Change", format: "percent" },
          ],
          rows,
        },
      ];
    }
    case "products":
    case "customers":
    case "categories": {
      const by: Grouping = view === "products" ? "product" : view === "customers" ? "customer" : "category";
      const first = by[0]!.toUpperCase() + by.slice(1);
      const t = await totals(tx, by, period);
      const rows = await groups(tx, by, period, top);
      return [kpis(t), bars(`Revenue by ${by}`, rows), groupTable(`Top ${rows.length} of ${t.groups} ${view}`, first, rows, t.groups)];
    }
  }
}

const TITLES: Record<View, string> = {
  overview: "Sales overview",
  compare: "Period comparison",
  trend: "Sales trend",
  products: "Best-selling products",
  customers: "Top customers",
  categories: "Sales by category",
};
const shown = (r: Range) => (r.from || r.to ? `${r.from ?? "the start"} to ${r.to ?? "today"}` : "all time");

/** The text the model reads: the same numbers as the panels, in short lines. */
function summaryText(d: Dashboard): string {
  const lines = [`${d.title}, ${shown(d.period)}${d.comparedWith ? ` vs ${shown(d.comparedWith)}` : ""}:`];
  for (const p of d.panels) {
    if (p.kind === "kpis") {
      lines.push(p.items.map((k) => `${k.label} ${k.value}${k.change != null ? ` (${k.change >= 0 ? "+" : ""}${Math.round(k.change * 100)}%)` : ""}`).join(" | "));
    } else if (p.kind === "table") {
      lines.push(`${p.title}:`, ...p.rows.map((r) => p.columns.map((c) => r[c.key] ?? "n/a").join(" | ")));
      if (p.more) lines.push(`(${p.more} more not shown)`);
    } else if (p.kind === "note") lines.push(p.text);
  }
  return lines.join("\n");
}

export function registerSalesDashboard(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "show_sales_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Builds a sales DASHBOARD for the signed-in user's company that fits the question: KPI cards (revenue, orders, units, average order), " +
        "a bar chart and tables, for a date range. Pick the view from what the user asked:\n" +
        VIEW_NAMES.map((v) => `- ${v}: ${VIEWS[v]}`).join("\n") +
        "\nUse it for open questions about performance: 'how did we do last quarter?', 'compare this month with last month', " +
        "'show me the trend this year', 'who are our best customers?'. Turn relative dates into from and to yourself (today's date is in the conversation). " +
        "For one simple total or a single grouping use get_sales_summary; for individual orders use list_orders. Read-only.",
      inputSchema: plainSchema(
        z.strictObject({
          view: z.enum(VIEW_NAMES).describe("Which dashboard to build (see the tool description)."),
          from: isoDate.optional().describe("First day of the period (YYYY-MM-DD). Omit for no lower bound. Required for view 'compare'."),
          to: isoDate.optional().describe("Last day of the period (YYYY-MM-DD). Omit for no upper bound. Required for view 'compare'."),
          compare_from: isoDate.optional().describe("Only for view 'compare': first day of the earlier period. Omit both compare dates for the period of the same length just before."),
          compare_to: isoDate.optional().describe("Only for view 'compare': last day of the earlier period."),
          top: z.number().int().min(3).max(MAX_TOP).optional().describe(`How many products or customers to list, 3 to ${MAX_TOP} (default ${DEFAULT_TOP}).`),
        }),
      ),
      outputSchema: plainSchema(outputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
    },
    async ({ view, from, to, compare_from, compare_to, top }) => {
      if (from && to && from > to) return toolError(`The period is empty: from (${from}) is after to (${to}). Swap them.`);
      if (compare_from && compare_to && compare_from > compare_to) {
        return toolError(`The comparison period is empty: compare_from (${compare_from}) is after compare_to (${compare_to}).`);
      }
      if ((compare_from || compare_to) && view !== "compare") {
        return toolError("compare_from and compare_to only apply to view 'compare'. Use view 'compare', or leave them out.");
      }
      if (!!compare_from !== !!compare_to) return toolError("Give both compare_from and compare_to, or neither (then the period just before is used).");

      const period: Range = { from: from ?? null, to: to ?? null };
      let comparedWith: Range | null = null;
      if (view === "compare") {
        if (!from || !to) return toolError("View 'compare' needs both from and to, for example the first and last day of this month.");
        comparedWith = compare_from && compare_to ? { from: compare_from, to: compare_to } : previousPeriod(from, to);
      }

      let panels: Panel[];
      try {
        panels = await forTenant(tenant, (tx) => buildPanels(tx, view, period, comparedWith, top ?? DEFAULT_TOP), { readOnly: true });
      } catch (error) {
        return databaseToolError(error);
      }

      const first = panels[0];
      if (first?.kind === "kpis" && first.items[1]?.value === 0) {
        panels.push({ kind: "note", text: `No sales in ${shown(period)} for your company. Try a wider period.` });
      }
      const dashboard: Dashboard = { view, title: TITLES[view], period, comparedWith, panels };
      return { content: [{ type: "text", text: summaryText(dashboard) }], structuredContent: dashboard };
    },
  );
}
