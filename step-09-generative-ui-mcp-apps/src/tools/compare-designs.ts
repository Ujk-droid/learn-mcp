import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { databaseToolError } from "./errors";
import { plainSchema } from "./plain-schema";

/**
 * The same question asked of two designs:
 * - the flat spreadsheet (staging.flat_sales), grouped the way a spreadsheet
 *   pivot table would: by whatever text was typed in each row;
 * - the normalized 3NF tables, grouped by the row each fact lives in.
 *
 * Every query returns (label, orders, revenue), so the two can be lined up.
 * $1 is the caller's company in all of them (forTenant's query binds it).
 * Rows whose cell lists several products have no price, so the flat design
 * simply can't count them: sum() skips the NULLs.
 */
const FLAT_REVENUE = "round(sum(quantity * unit_price), 2)::float8";
const REVENUE = "round(sum(oi.quantity * oi.unit_price), 2)::float8";
const NORMALIZED_LINES = `orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id`;

const COMPARISONS = {
  total_revenue: {
    summary: "Total orders and revenue.",
    flat: `SELECT 'all sales' AS label, count(DISTINCT order_ref)::int AS orders, ${FLAT_REVENUE} AS revenue
             FROM staging.flat_sales WHERE org_id = $1 HAVING count(*) > 0`,
    normalized: `SELECT 'all sales' AS label, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
                   FROM ${NORMALIZED_LINES} WHERE o.org_id = $1 HAVING count(*) > 0`,
  },
  best_customers: {
    summary: "Revenue per customer.",
    flat: `SELECT customer_name AS label, count(DISTINCT order_ref)::int AS orders, ${FLAT_REVENUE} AS revenue
             FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY revenue DESC NULLS LAST LIMIT 50`,
    normalized: `SELECT cu.name AS label, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
                   FROM ${NORMALIZED_LINES}
                   JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
                  WHERE o.org_id = $1 GROUP BY cu.customer_id, cu.name ORDER BY revenue DESC LIMIT 50`,
  },
  revenue_by_city: {
    summary: "Revenue per customer city.",
    flat: `SELECT customer_city AS label, count(DISTINCT order_ref)::int AS orders, ${FLAT_REVENUE} AS revenue
             FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_city ORDER BY revenue DESC NULLS LAST LIMIT 50`,
    normalized: `SELECT cu.city AS label, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
                   FROM ${NORMALIZED_LINES}
                   JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
                  WHERE o.org_id = $1 GROUP BY cu.city ORDER BY revenue DESC LIMIT 50`,
  },
  revenue_by_category: {
    summary: "Revenue per product category.",
    flat: `SELECT product_category AS label, count(DISTINCT order_ref)::int AS orders, ${FLAT_REVENUE} AS revenue
             FROM staging.flat_sales WHERE org_id = $1 GROUP BY product_category ORDER BY revenue DESC NULLS LAST LIMIT 50`,
    normalized: `SELECT c.name AS label, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
                   FROM ${NORMALIZED_LINES}
                   JOIN products p   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
                   JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
                  WHERE o.org_id = $1 GROUP BY c.category_id, c.name ORDER BY revenue DESC LIMIT 50`,
  },
} as const;
type ComparisonName = keyof typeof COMPARISONS;
const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

// The anomalies only the flat design can have, found in the spreadsheet itself.
const CONFLICTING_CUSTOMERS = `
  SELECT customer_email AS email,
         array_agg(DISTINCT customer_name ORDER BY customer_name) AS names,
         array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities,
         count(*)::int AS rows
    FROM staging.flat_sales
   WHERE org_id = $1
   GROUP BY customer_email
  HAVING count(DISTINCT customer_name) > 1 OR count(DISTINCT customer_city) > 1
   ORDER BY customer_email
   LIMIT 20`;
const CONFLICTING_PRODUCTS = `
  SELECT product_name AS product,
         array_agg(DISTINCT product_category ORDER BY product_category) AS categories,
         count(*)::int AS rows
    FROM staging.flat_sales
   WHERE org_id = $1 AND unit_price IS NOT NULL
   GROUP BY product_name
  HAVING count(DISTINCT product_category) > 1
   ORDER BY product_name
   LIMIT 20`;
const MULTI_PRODUCT_CELLS = `
  SELECT order_ref, product_name AS cell
    FROM staging.flat_sales
   WHERE org_id = $1 AND unit_price IS NULL
   ORDER BY row_no
   LIMIT 20`;

const resultRow = z.object({ label: z.string().nullable(), orders: z.number().int(), revenue: z.number().nullable() });
type ResultRow = z.infer<typeof resultRow>;

const differenceSchema = z.object({
  label: z.string().nullable().describe("The customer, city, category or 'all sales' being compared."),
  flat: resultRow.omit({ label: true }).nullable().describe("What the spreadsheet says, or null if it has no such row."),
  normalized: resultRow.omit({ label: true }).nullable().describe("What the normalized tables say, or null if they have no such row."),
});

const outputSchema = z.object({
  comparison: z.enum(COMPARISON_NAMES),
  flat: z.array(resultRow).describe("The answer from the flat spreadsheet (staging.flat_sales)."),
  normalized: z.array(resultRow).describe("The answer from the normalized tables."),
  differences: z.array(differenceSchema).describe("Only the rows where the two designs disagree."),
  anomalies: z.object({
    customersWithConflictingDetails: z.array(
      z.object({ email: z.string(), names: z.array(z.string()), cities: z.array(z.string()), rows: z.number().int() }),
    ),
    productsWithConflictingCategories: z.array(
      z.object({ product: z.string(), categories: z.array(z.string()), rows: z.number().int() }),
    ),
    cellsWithSeveralProducts: z.array(z.object({ order_ref: z.string(), cell: z.string() })),
  }),
});
type Anomalies = z.infer<typeof outputSchema>["anomalies"];

export function registerCompareDesigns(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Runs one question against the company's original flat sales spreadsheet AND against the normalized database, " +
        "then shows where the answers differ and lists the spreadsheet's anomalies: customers whose name or city differs between rows " +
        "(e.g. two cities for one customer), products filed under two categories, and cells that list several products. " +
        "Use it when the user asks why the old spreadsheet gave wrong or inconsistent answers, or why normalization matters. " +
        "For ordinary sales questions, use answer_business_question instead.",
      inputSchema: plainSchema(z.strictObject({
        comparison: z
          .enum(COMPARISON_NAMES)
          .describe("Which question to compare:\n" + COMPARISON_NAMES.map((n) => `- ${n}: ${COMPARISONS[n].summary}`).join("\n")),
      })),
      outputSchema: plainSchema(outputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ comparison }) => {
      const { flat: flatSql, normalized: normalizedSql, summary } = COMPARISONS[comparison];
      let flat: ResultRow[], normalized: ResultRow[], anomalies: Anomalies;
      try {
        // One read-only transaction, five company-scoped queries.
        ({ flat, normalized, anomalies } = await forTenant(tenant, async ({ query }) => ({
          flat: await query<ResultRow>(flatSql),
          normalized: await query<ResultRow>(normalizedSql),
          anomalies: {
            customersWithConflictingDetails: await query<Anomalies["customersWithConflictingDetails"][number]>(CONFLICTING_CUSTOMERS),
            productsWithConflictingCategories: await query<Anomalies["productsWithConflictingCategories"][number]>(CONFLICTING_PRODUCTS),
            cellsWithSeveralProducts: await query<Anomalies["cellsWithSeveralProducts"][number]>(MULTI_PRODUCT_CELLS),
          },
        }), { readOnly: true }));
      } catch (error) {
        return databaseToolError(error);
      }

      if (flat.length === 0) {
        const text = "Your company has no imported sales spreadsheet to compare against, so there is nothing to compare.";
        return { content: [{ type: "text", text }], structuredContent: { comparison, flat, normalized, differences: [], anomalies } };
      }

      const differences = lineUp(flat, normalized);
      return {
        content: [{ type: "text", text: describe(summary, differences, anomalies) }],
        structuredContent: { comparison, flat, normalized, differences, anomalies },
      };
    },
  );
}

/** Pairs the two answers by label and keeps only the rows that disagree. */
function lineUp(flat: ResultRow[], normalized: ResultRow[]) {
  const labels = [...new Set([...flat, ...normalized].map((r) => r.label))];
  const strip = (r: ResultRow | undefined) => (r ? { orders: r.orders, revenue: r.revenue } : null);
  return labels
    .map((label) => ({
      label,
      flat: strip(flat.find((r) => r.label === label)),
      normalized: strip(normalized.find((r) => r.label === label)),
    }))
    .filter((d) => d.flat?.orders !== d.normalized?.orders || d.flat?.revenue !== d.normalized?.revenue);
}

function describe(summary: string, differences: ReturnType<typeof lineUp>, anomalies: Anomalies): string {
  const show = (side: { orders: number; revenue: number | null } | null) =>
    side ? `${side.orders} orders, revenue ${side.revenue ?? "unknown"}` : "not present";
  const lines = [`${summary} Spreadsheet vs normalized database:`];
  if (differences.length === 0) lines.push("- Both designs give the same answer for this question.");
  for (const d of differences) {
    lines.push(`- ${d.label ?? "(blank)"}: spreadsheet ${show(d.flat)}; normalized ${show(d.normalized)}`);
  }

  lines.push("", "Anomalies in the spreadsheet:");
  for (const c of anomalies.customersWithConflictingDetails) {
    lines.push(`- Customer ${c.email} appears with ${c.names.length} name(s) (${c.names.join(", ")}) and ${c.cities.length} city/cities (${c.cities.join(", ")}) across ${c.rows} rows.`);
  }
  for (const p of anomalies.productsWithConflictingCategories) {
    lines.push(`- Product ${p.product} is filed under ${p.categories.join(" and ")}.`);
  }
  if (anomalies.cellsWithSeveralProducts.length > 0) {
    lines.push(
      `- ${anomalies.cellsWithSeveralProducts.length} cell(s) list several products with no price, so the spreadsheet can't count them ` +
        `(e.g. ${anomalies.cellsWithSeveralProducts[0]!.order_ref}: "${anomalies.cellsWithSeveralProducts[0]!.cell}").`,
    );
  }
  lines.push(
    "",
    "Why: the spreadsheet repeats each customer's and product's details on every row, so the copies drift apart. " +
      "The normalized design stores each fact once (a customer's city only in customers), so every answer agrees.",
  );
  return lines.join("\n");
}
