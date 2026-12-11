import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { isoDate, likePattern } from "./dates";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/**
 * One page of orders, newest first, with keyset ("cursor") pagination.
 *
 * Why a cursor and not OFFSET: OFFSET 4000 makes Postgres read and throw
 * away 4,000 rows on every page, and a new order arriving between two calls
 * shifts every later page by one (a row shown twice, or skipped). The cursor
 * remembers the last row we showed (its date and id) and asks for the rows
 * strictly after it in the same order, which is fast with the primary key
 * and stable while new orders arrive.
 *
 * The cursor is opaque to the model: base64url of {"d": date, "id": order_id}.
 * It carries no company. It is only ever applied inside the caller's own
 * transaction, so a cursor from another company would just be a position.
 *
 * Parameters: $1 company (forTenant), $2 from, $3 to, $4 customer pattern,
 * $5 product pattern, $6 cursor date, $7 cursor id, $8 page size + 1.
 */
const LIST_ORDERS_SQL = `
  WITH page AS (
    SELECT o.order_id, o.order_ref, o.order_date, cu.name AS customer, cu.city
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
       AND ($4::text IS NULL OR cu.name ILIKE $4::text OR cu.email ILIKE $4::text)
       AND ($5::text IS NULL OR EXISTS (
             SELECT 1
               FROM order_items fi
               JOIN products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
              WHERE fi.org_id = $1 AND fi.order_id = o.order_id AND fp.name ILIKE $5::text))
       AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8
  )
  SELECT p.order_id::text AS id, p.order_ref, to_char(p.order_date, 'YYYY-MM-DD') AS order_date,
         p.customer, p.city,
         count(oi.product_id)::int AS lines,
         coalesce(sum(oi.quantity), 0)::int AS units,
         coalesce(round(sum(oi.quantity * oi.unit_price), 2), 0)::float8 AS total
    FROM page p
    LEFT JOIN order_items oi ON oi.org_id = $1 AND oi.order_id = p.order_id
   GROUP BY p.order_id, p.order_ref, p.order_date, p.customer, p.city
   ORDER BY p.order_date DESC, p.order_id DESC`;

const cursorSchema = z.strictObject({ d: isoDate, id: z.string().regex(/^\d{1,18}$/) });
type Cursor = z.infer<typeof cursorSchema>;

const encodeCursor = (cursor: Cursor): string =>
  btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function decodeCursor(text: string): Cursor | undefined {
  try {
    const json = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    const parsed = cursorSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const inputSchema = z.strictObject({
  from: isoDate.optional().describe("Only orders placed on or after this date (YYYY-MM-DD)."),
  to: isoDate.optional().describe("Only orders placed on or before this date (YYYY-MM-DD)."),
  customer: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .optional()
    .describe("Only orders from customers whose name or email contains this text (case-insensitive), e.g. 'harbor'."),
  product: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .optional()
    .describe("Only orders that include a product whose name contains this text (case-insensitive), e.g. 'green tea'."),
  limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Orders per page, 1 to ${MAX_LIMIT} (default ${DEFAULT_LIMIT}).`),
  cursor: z
    .string()
    .max(200)
    .optional()
    .describe("To get the next page, pass the nextCursor from the previous call, with the SAME filters. Omit for the first page."),
});

const orderSchema = z.object({
  order_ref: z.string(),
  order_date: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int().describe("How many different products are on the order."),
  units: z.number().int(),
  total: z.number().describe("Order total in the company's currency, from the prices the items were sold at."),
});

const outputSchema = z.object({
  orders: z.array(orderSchema).describe("One page of matching orders, newest first."),
  nextCursor: z.string().nullable().describe("Pass this as cursor to get the next page; null when this is the last page."),
});

type OrderRow = z.infer<typeof orderSchema> & { id: string };

export function registerListOrders(server: McpServer, tenant: TenantContext): void {
  // Step 09: registerAppTool links the tool to its screen (_meta.ui.resourceUri).
  // A host with MCP Apps draws the orders table with this result; any other
  // host, and the model, still get the full text below.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in user's company orders, newest first, one page at a time: order ref, date, customer, city, " +
        "number of products, units and total. Filter by date range, customer (name or email text) and product (name text). " +
        "Use it when the user wants to see, find or page through individual orders. " +
        "In chat apps that show MCP Apps it opens an interactive ORDERS TABLE the user can page with 'Load more'; " +
        "pick it when the answer is a list of orders, not a total or a trend. " +
        "If nextCursor is not null, more orders match: call again with that cursor and the same filters only if the user wants more. " +
        "For totals and trends, use get_sales_summary instead of paging through everything.",
      inputSchema: plainSchema(inputSchema),
      outputSchema: plainSchema(outputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) {
        return toolError(`The date range is empty: from (${from}) is after to (${to}). Swap them or widen the range.`);
      }
      const after = cursor === undefined ? undefined : decodeCursor(cursor);
      if (cursor !== undefined && !after) {
        return toolError("That cursor isn't valid. Call list_orders again without a cursor to start from the first page.");
      }

      const pageSize = limit ?? DEFAULT_LIMIT;
      let rows: OrderRow[];
      try {
        rows = await forTenant(
          tenant,
          (tx) =>
            tx.query<OrderRow>(LIST_ORDERS_SQL, [
              from ?? null,
              to ?? null,
              customer ? likePattern(customer) : null,
              product ? likePattern(product) : null,
              after?.d ?? null,
              after?.id ?? null,
              pageSize + 1, // one extra row tells us whether another page exists
            ]),
          { readOnly: true },
        );
      } catch (error) {
        return databaseToolError(error);
      }

      const hasMore = rows.length > pageSize;
      const page = rows.slice(0, pageSize);
      const last = page.at(-1);
      const nextCursor = hasMore && last ? encodeCursor({ d: last.order_date, id: last.id }) : null;
      // The internal id only lives in the cursor; the model sees order refs.
      const orders = page.map(({ id: _id, ...order }) => order);

      const text =
        orders.length === 0
          ? cursor
            ? "No more orders match these filters."
            : "No orders match these filters in your company."
          : `${orders.length} order(s), newest first:\n` +
            orders.map((o) => `${o.order_ref} | ${o.order_date} | ${o.customer} (${o.city}) | ${o.units} units | ${o.total}`).join("\n") +
            // The cursor itself goes in the text too: a client that shows the
            // model only the text (not structuredContent) must still be able to
            // page. It's a position, not a key: it only works inside the
            // caller's own company (see the cursor note at the top).
            (nextCursor
              ? `\nMore orders match. nextCursor: ${nextCursor}\n` +
                "For the next page, call list_orders again with cursor set to that value and the same filters."
              : "");
      return { content: [{ type: "text", text }], structuredContent: { orders, nextCursor } };
    },
  );
}
