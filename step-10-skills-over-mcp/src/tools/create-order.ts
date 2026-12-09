import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type TenantQuery } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { isoDate, todayUtc } from "./dates";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";

const MAX_ITEMS = 25;

/**
 * Records a new order and its lines in ONE transaction: the order row and
 * every order_items row are written together, or nothing is (forTenant rolls
 * back on any error). Each line copies the product's CURRENT list price into
 * unit_price, as designed in step 05: the price this sale was made at, so a
 * later price change never rewrites this order.
 *
 * Nothing here takes a company: org_id is $1 from the verified token, and
 * row-level security's WITH CHECK would refuse a row for any other company.
 */
const FIND_CUSTOMER = `SELECT customer_id::text AS id, name, city FROM customers WHERE org_id = $1 AND email = $2`;
const FIND_PRODUCTS = `SELECT name, list_price::float8 AS price FROM products WHERE org_id = $1 AND name = ANY($2::text[])`;
const INSERT_ORDER = `
  INSERT INTO orders (org_id, order_ref, customer_id, order_date)
  VALUES ($1, $2, $3::bigint, $4::date)
  RETURNING order_id::text AS id`;
// One statement for all lines. unit_price comes from products IN THE DATABASE,
// never from tool input, so the model can't set its own price.
const INSERT_ITEMS = `
  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2::bigint, p.product_id, i.quantity, p.list_price
    FROM unnest($3::text[], $4::int[]) AS i(name, quantity)
    JOIN products p ON p.org_id = $1 AND p.name = i.name`;
const COUNT_SAME_DAY = `SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date = $2::date`;

const ORDER_REF = /^[A-Z0-9][A-Z0-9-]{2,39}$/;

const itemSchema = z.strictObject({
  product: z.string().trim().min(1).max(120).describe("The product's exact catalog name, e.g. 'Green Tea 100 bags'."),
  quantity: z.number().int().min(1).max(10_000).describe("Units ordered, 1 to 10,000."),
});

const inputSchema = z.strictObject({
  customer_email: z
    .email()
    .max(254)
    .describe("The customer's email address as stored for them, e.g. 'orders@harborlane.example.com'. Matched case-insensitively."),
  items: z
    .array(itemSchema)
    .min(1)
    .max(MAX_ITEMS)
    .refine((items) => new Set(items.map((i) => i.product)).size === items.length, "List each product once; add up the quantities instead.")
    .describe(`The products and quantities, 1 to ${MAX_ITEMS} different products. Prices come from the catalog, never from you.`),
  order_date: isoDate.optional().describe("The order date (YYYY-MM-DD), not in the future. Omit for today."),
  order_ref: z
    .string()
    .regex(ORDER_REF, "Use 3 to 40 capital letters, digits and dashes, e.g. PO-2291.")
    .optional()
    .describe("The customer's or your own reference for the order, e.g. 'PO-2291'. Omit to have one generated. Must be unique in the company."),
});

const lineSchema = z.object({
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.number().describe("The current catalog price, copied onto this order."),
  line_total: z.number(),
});
const outputSchema = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.array(lineSchema),
  total: z.number(),
});
type Created = z.infer<typeof outputSchema>;

/** A refusal found inside the transaction. Thrown so forTenant rolls back, then shown to the model. */
class OrderRefused extends Error {}

export function registerCreateOrder(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new sales order for one of the signed-in user's company's existing customers, with one or more catalog products and quantities. " +
        "Each line is priced at the product's current catalog price. The order and all its lines are saved together, or not at all. " +
        "Use it only when the user clearly asks to record or place an order, and confirm the customer, products and quantities with them first. " +
        "If the user wants to fill the order in themselves, use open_order_form instead: its form calls this tool when they submit. " +
        "It can't create customers or products, and can't change or cancel an existing order.",
      inputSchema: plainSchema(inputSchema),
      outputSchema: plainSchema(outputSchema),
      // Not read-only (it writes). Not destructive: it only ADDS an order and
      // never changes or removes existing data. Not idempotent: calling it
      // twice without an order_ref records two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_email, items, order_date, order_ref }) => {
      const date = order_date ?? todayUtc();
      if (date > todayUtc()) {
        return toolError(`The order date ${date} is in the future. Use today's date or an earlier one.`);
      }
      const email = customer_email.toLowerCase();
      const names = items.map((i) => i.product);
      const quantities = items.map((i) => i.quantity);

      let created: Created;
      try {
        created = await forTenant(tenant, async (tx) => {
          // "Not found" is the SAME whether the row doesn't exist anywhere or
          // belongs to another company: row-level security hides the other
          // company's row, and the message names only what the user typed
          // (book lesson 19.10, gap 2).
          const [customer] = await tx.query<{ id: string; name: string; city: string }>(FIND_CUSTOMER, [email]);
          if (!customer) {
            throw new OrderRefused(
              `No customer with the email ${email} in your company, so no order was created. ` +
                "Check the address with the user (list_orders with a customer filter shows customers' orders); this tool can't add customers.",
            );
          }

          const found = await tx.query<{ name: string; price: number }>(FIND_PRODUCTS, [names]);
          const priceOf = new Map(found.map((p) => [p.name, p.price]));
          const missing = names.filter((n) => !priceOf.has(n));
          if (missing.length > 0) {
            throw new OrderRefused(
              `No product named ${missing.map((n) => `"${n}"`).join(", ")} in your company's catalog, so no order was created. ` +
                "Names must match exactly; get_sales_summary with by=product lists product names.",
            );
          }

          const ref = order_ref ?? (await generateRef(tx.query, date));
          const [order] = await tx.query<{ id: string }>(INSERT_ORDER, [ref, customer.id, date]);
          const inserted = await tx.query(INSERT_ITEMS + " RETURNING product_id", [order!.id, names, quantities]);
          if (inserted.length !== items.length) {
            // Can't happen after the checks above; if it does, roll back rather than save half an order.
            throw new Error("order_items insert count mismatch");
          }

          const lines = items.map((i) => {
            const unit = priceOf.get(i.product)!;
            return { product: i.product, quantity: i.quantity, unit_price: unit, line_total: round2(unit * i.quantity) };
          });
          return {
            order_ref: ref,
            order_date: date,
            customer: customer.name,
            city: customer.city,
            lines,
            total: round2(lines.reduce((sum, l) => sum + l.line_total, 0)),
          };
        });
      } catch (error) {
        if (error instanceof OrderRefused) return toolError(error.message);
        if ((error as { code?: string }).code === "23505") {
          // unique_violation on (org_id, order_ref): the key includes the
          // company, so this can only ever collide with THIS company's orders.
          return toolError(
            order_ref
              ? `An order with the reference ${order_ref} already exists in your company, so nothing was created. ` +
                  "If this is a retry, the first attempt was saved: check with list_orders. Otherwise use a different order_ref."
              : "Another order was recorded at the same moment and took the same generated reference, so nothing was created. Try again.",
          );
        }
        return databaseToolError(error);
      }

      const text =
        `Created order ${created.order_ref} on ${created.order_date} for ${created.customer} (${created.city}):\n` +
        created.lines.map((l) => `${l.quantity} x ${l.product} at ${l.unit_price} = ${l.line_total}`).join("\n") +
        `\nTotal: ${created.total}`;
      return { content: [{ type: "text", text }], structuredContent: created };
    },
  );
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * A readable, company-unique reference: SR-YYYYMMDD-NNN, numbered within the
 * day. Two orders created at the same instant could pick the same number; the
 * unique key then refuses the second, and the model is told to retry.
 */
async function generateRef(query: TenantQuery, date: string): Promise<string> {
  const [row] = await query<{ n: number }>(COUNT_SAME_DAY, [date]);
  return `SR-${date.replaceAll("-", "")}-${String((row?.n ?? 0) + 1).padStart(3, "0")}`;
}
