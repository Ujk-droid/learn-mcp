import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { isoDate } from "./dates";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 50;

/**
 * Totals grouped one way, sized for a model's context: at most 50 groups,
 * plus overall totals and how many groups exist, so the model can say
 * "top 12 of 40 products" instead of asking for everything.
 *
 * Same building blocks as step 05's answer_business_question (revenue from
 * order_items' sold-at prices, every join matched on org_id), but with a date
 * RANGE and a choice of grouping, which the fixed questions don't offer.
 *
 * Parameters: $1 company (forTenant), $2 from, $3 to, $4 limit.
 */
export const LINES = `orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id`;
export const IN_RANGE = `($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)`;
export const MEASURES = `count(DISTINCT o.order_id)::int AS orders,
       sum(oi.quantity)::int AS units,
       round(sum(oi.quantity * oi.unit_price), 2)::float8 AS revenue`;

export const GROUPINGS = {
  month: {
    summary: "Revenue per calendar month (the most recent months in the range, oldest first).",
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS label, ${MEASURES}
            FROM ${LINES}
           WHERE o.org_id = $1 AND ${IN_RANGE}
           GROUP BY 1 ORDER BY 1 DESC LIMIT $4`,
    countSql: `count(DISTINCT date_trunc('month', o.order_date))::int`,
  },
  product: {
    summary: "Revenue per product, best-selling first.",
    sql: `SELECT p.name AS label, ${MEASURES}
            FROM ${LINES}
            JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
           WHERE o.org_id = $1 AND ${IN_RANGE}
           GROUP BY p.product_id, p.name ORDER BY revenue DESC, label LIMIT $4`,
    countSql: `count(DISTINCT oi.product_id)::int`,
  },
  category: {
    summary: "Revenue per product category, biggest first.",
    sql: `SELECT c.name AS label, ${MEASURES}
            FROM ${LINES}
            JOIN products p   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
            JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
           WHERE o.org_id = $1 AND ${IN_RANGE}
           GROUP BY c.category_id, c.name ORDER BY revenue DESC, label LIMIT $4`,
    countSql: `count(DISTINCT p.category_id)::int`,
  },
  customer: {
    summary: "Revenue per customer, biggest first.",
    sql: `SELECT cu.name AS label, ${MEASURES}
            FROM ${LINES}
            JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           WHERE o.org_id = $1 AND ${IN_RANGE}
           GROUP BY cu.customer_id, cu.name ORDER BY revenue DESC, label LIMIT $4`,
    countSql: `count(DISTINCT o.customer_id)::int`,
  },
} as const;
export type Grouping = keyof typeof GROUPINGS;
const GROUPING_NAMES = Object.keys(GROUPINGS) as [Grouping, ...Grouping[]];

/** Overall totals for the same range, and how many groups exist. $1 company, $2 from, $3 to (no limit). */
export const totalsSql = (by: Grouping) => `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(sum(oi.quantity), 0)::int AS units,
         coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 AS revenue,
         ${GROUPINGS[by].countSql} AS groups
    FROM ${LINES}
    ${by === "category" || by === "product" ? "JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id" : ""}
   WHERE o.org_id = $1 AND ${IN_RANGE}`;

const groupSchema = z.object({
  label: z.string().describe("The month (YYYY-MM), product, category or customer."),
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number(),
});
const totalsSchema = z.object({
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number(),
  groups: z.number().int().describe("How many months, products, categories or customers had sales in the range."),
});
const outputSchema = z.object({
  by: z.enum(GROUPING_NAMES),
  from: z.string().nullable(),
  to: z.string().nullable(),
  groups: z.array(groupSchema),
  totals: totalsSchema.describe("Totals over the WHOLE range, not just the groups shown."),
});
type Group = z.infer<typeof groupSchema>;
type Totals = z.infer<typeof totalsSchema>;

export function registerGetSalesSummary(server: McpServer, tenant: TenantContext): void {
  // Step 09: linked to the sales chart (see list-orders.ts for how).
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals the signed-in user's company sales (orders, units, revenue) for a date range, grouped by month, product, category or customer, " +
        "plus overall totals for the range. Returns at most 50 groups. " +
        "Use it for questions like 'sales by month this year', 'top products in Q1' or 'which customers bought most since March'. " +
        "In chat apps that show MCP Apps it opens an interactive SALES CHART (bars, with buttons to regroup the same range); " +
        "pick it for totals, rankings and trends over time. To see individual orders, use list_orders.",
      inputSchema: plainSchema(z.strictObject({
        by: z
          .enum(GROUPING_NAMES)
          .describe("How to group:\n" + GROUPING_NAMES.map((n) => `- ${n}: ${GROUPINGS[n].summary}`).join("\n")),
        from: isoDate.optional().describe("Only orders placed on or after this date (YYYY-MM-DD). Omit for no lower bound."),
        to: isoDate.optional().describe("Only orders placed on or before this date (YYYY-MM-DD). Omit for no upper bound."),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`How many groups to return, 1 to ${MAX_LIMIT} (default ${DEFAULT_LIMIT}).`),
      })),
      outputSchema: plainSchema(outputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
    },
    async ({ by, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The date range is empty: from (${from}) is after to (${to}). Swap them or widen the range.`);
      }

      let groups: Group[], totals: Totals | undefined;
      try {
        ({ groups, totals } = await forTenant(
          tenant,
          async (tx) => ({
            groups: await tx.query<Group>(GROUPINGS[by].sql, [from ?? null, to ?? null, limit ?? DEFAULT_LIMIT]),
            totals: (await tx.query<Totals>(totalsSql(by), [from ?? null, to ?? null]))[0],
          }),
          { readOnly: true },
        ));
      } catch (error) {
        return databaseToolError(error);
      }
      // Months were fetched newest first (so the limit keeps the latest); show them in time order.
      if (by === "month") groups.reverse();
      const overall: Totals = totals ?? { orders: 0, units: 0, revenue: 0, groups: 0 };

      const range = from || to ? ` from ${from ?? "the start"} to ${to ?? "today"}` : "";
      const text =
        overall.orders === 0
          ? `No sales${range} for your company.`
          : `Sales${range}: ${overall.orders} orders, ${overall.units} units, revenue ${overall.revenue}.\n` +
            `By ${by} (${groups.length} of ${overall.groups}):\n` +
            groups.map((g) => `${g.label} | ${g.orders} orders | ${g.units} units | ${g.revenue}`).join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { by, from: from ?? null, to: to ?? null, groups, totals: overall },
      };
    },
  );
}
