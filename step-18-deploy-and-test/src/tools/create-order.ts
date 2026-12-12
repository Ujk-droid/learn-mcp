import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type TenantQuery } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { recordOrderEvents, type EventActor } from "../events/outbox";
import { publishSoon } from "../events/publish";
import { isoDate, todayUtc } from "./dates";
import { limitWrites } from "../state/limits";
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
// Step 11: draft_id ($5) is the draft an order came from (NULL for create_order),
// unique per company (migration 0012), so a retried submit_draft can't save twice.
// Step 12: import_id and import_row ($6, $7) are the import and CSV row an order
// came from (NULL otherwise), unique per company (migration 0013), so a
// redelivered queue message can't save the same CSV order twice.
const INSERT_ORDER = `
  INSERT INTO orders (org_id, order_ref, customer_id, order_date, draft_id, import_id, import_row)
  VALUES ($1, $2, $3::bigint, $4::date, $5::uuid, $6::uuid, $7::int)
  RETURNING order_id::text AS id`;
// Step 12: an import checks the reference first, so a taken one becomes a failed
// row with a reason instead of an error that would undo the whole batch.
const REF_TAKEN = `SELECT 1 AS taken FROM orders WHERE org_id = $1 AND order_ref = $2`;
// Step 11: the order a draft already became, if any, rebuilt in the same shape create_order returns.
const FIND_DRAFT_ORDER = `
  SELECT o.order_id::text AS id, o.order_ref, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, c.name AS customer, c.city
    FROM orders o
    JOIN customers c ON c.org_id = $1 AND c.customer_id = o.customer_id
   WHERE o.org_id = $1 AND o.draft_id = $2::uuid`;
const FIND_ORDER_LINES = `
  SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price
    FROM order_items i
    JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
   WHERE i.org_id = $1 AND i.order_id = $2::bigint
   ORDER BY p.name`;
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

export const orderItemsSchema = z
  .array(itemSchema)
  .min(1)
  .max(MAX_ITEMS)
  .refine((items) => new Set(items.map((i) => i.product)).size === items.length, "List each product once; add up the quantities instead.");
export const orderRefSchema = z.string().regex(ORDER_REF, "Use 3 to 40 capital letters, digits and dashes, e.g. PO-2291.");
export const customerEmailSchema = z.email().max(254);

const inputSchema = z.strictObject({
  customer_email: customerEmailSchema.describe("The customer's email address as stored for them, e.g. 'orders@harborlane.example.com'. Matched case-insensitively."),
  items: orderItemsSchema.describe(`The products and quantities, 1 to ${MAX_ITEMS} different products. Prices come from the catalog, never from you.`),
  order_date: isoDate.optional().describe("The order date (YYYY-MM-DD), not in the future. Omit for today."),
  order_ref: orderRefSchema
    .optional()
    .describe("The customer's or your own reference for the order, e.g. 'PO-2291'. Omit to have one generated. Must be unique in the company."),
});

const lineSchema = z.object({
  product: z.string(),
  quantity: z.number().int(),
  unit_price: z.number().describe("The current catalog price, copied onto this order."),
  line_total: z.number(),
});
export const orderOutputSchema = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.array(lineSchema),
  total: z.number(),
});
export type Created = z.infer<typeof orderOutputSchema>;
export type OrderInput = z.infer<typeof inputSchema>;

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
      outputSchema: plainSchema(orderOutputSchema),
      // Not read-only (it writes). Not destructive: it only ADDS an order and
      // never changes or removes existing data. Not idempotent: calling it
      // twice without an order_ref records two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      // Step 11: every write tool checks the user's rate limit first.
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      const recorded = await recordOrder(tenant, input);
      if (!recorded.ok) return recorded.error;
      return { content: [{ type: "text", text: orderText(recorded.order) }], structuredContent: recorded.order };
    },
  );
}

export type RecordResult =
  | { ok: true; order: Created; alreadySubmitted: boolean }
  | { ok: false; error: ReturnType<typeof toolError> };

/**
 * Records one order and its lines in ONE transaction (create_order and, from
 * step 11, submit_draft). With a draftId, the order is tied to that draft:
 * if the draft was already submitted (a retry after a dropped connection),
 * the existing order comes back with alreadySubmitted = true instead of a
 * second one being made. Two submits racing are settled by the unique index
 * on (org_id, draft_id): the loser finds the winner's order.
 */
export async function recordOrder(tenant: TenantContext, input: OrderInput, options: { draftId?: string } = {}): Promise<RecordResult> {
  const { customer_email, items, order_date, order_ref } = input;
  const draftId = options.draftId ?? null;
  const date = order_date ?? todayUtc();
  if (date > todayUtc()) {
    return { ok: false, error: toolError(`The order date ${date} is in the future. Use today's date or an earlier one.`) };
  }
  const email = customer_email.toLowerCase();

  try {
    const recorded = await forTenant(tenant, async (tx): Promise<RecordResult> => {
      if (draftId) {
        const existing = await findDraftOrder(tx.query, draftId);
        if (existing) return { ok: true, order: existing, alreadySubmitted: true };
      }

      const ref = order_ref ?? (await generateRef(tx.query, date));
      const result = await insertOrder(tx.query, { order_ref: ref, order_date: date, customer_email: email, items }, tenant, { draftId });
      if (!result.ok) throw new OrderRefused(refusalText(result.refusal));
      return { ok: true, order: result.order, alreadySubmitted: false };
    });
    // Step 15: AFTER the commit, nudge the publisher. If this send fails,
    // nothing is lost: the event is in the outbox, polls see it, and the
    // next publish (any later order in the company) picks it up.
    if (recorded.ok && !recorded.alreadySubmitted) await publishSoon(tenant);
    return recorded;
  } catch (error) {
    if (error instanceof OrderRefused) return { ok: false, error: toolError(error.message) };
    const e = error as { code?: string };
    if (e.code === "23505" && draftId) {
      // Another submit of the same draft may have won the race. It can trip
      // EITHER unique rule first: draft_id, or the generated order_ref (both
      // submits number the day's orders the same way). If an order for this
      // draft exists now, return ITS order; otherwise fall through.
      try {
        const existing = await forTenant(tenant, (tx) => findDraftOrder(tx.query, draftId), { readOnly: true });
        if (existing) return { ok: true, order: existing, alreadySubmitted: true };
      } catch (lookupError) {
        return { ok: false, error: databaseToolError(lookupError) };
      }
    }
    if (e.code === "23505") {
      // unique_violation on (org_id, order_ref): the key includes the
      // company, so this can only ever collide with THIS company's orders.
      return {
        ok: false,
        error: toolError(
          order_ref
            ? `An order with the reference ${order_ref} already exists in your company, so nothing was created. ` +
                "If this is a retry, the first attempt was saved: check with list_orders. Otherwise use a different order_ref."
            : "Another order was recorded at the same moment and took the same generated reference, so nothing was created. Try again.",
        ),
      };
    }
    return { ok: false, error: databaseToolError(error) };
  }
}

export type OrderRefusal =
  | { kind: "unknown_customer"; email: string }
  | { kind: "unknown_products"; names: string[] }
  | { kind: "ref_taken"; ref: string };

export type InsertResult = { ok: true; order: Created } | { ok: false; refusal: OrderRefusal };

/**
 * Checks one order against the company's data and saves it with its lines,
 * inside the CALLER's transaction (forTenant): create_order, submit_draft and,
 * from step 12, the import consumer, which saves many orders in one
 * transaction. A refusal is returned BEFORE anything is written, so the
 * caller decides what it means: create_order rolls back and tells the model;
 * the consumer records a failed row and carries on with the next order.
 *
 * Prices come from the catalog in the database, never from the caller.
 */
export async function insertOrder(
  query: TenantQuery,
  order: { order_ref: string; order_date: string; customer_email: string; items: { product: string; quantity: number }[] },
  // Step 15: who caused it, for the order.created event written in this same transaction.
  actor: EventActor,
  links: { draftId?: string | null; importId?: string; importRow?: number } = {},
): Promise<InsertResult> {
  const names = order.items.map((i) => i.product);
  const quantities = order.items.map((i) => i.quantity);

  // "Not found" is the SAME whether the row doesn't exist anywhere or
  // belongs to another company: row-level security hides the other
  // company's row, and the message names only what the user typed
  // (book lesson 19.10, gap 2).
  const [customer] = await query<{ id: string; name: string; city: string }>(FIND_CUSTOMER, [order.customer_email]);
  if (!customer) return { ok: false, refusal: { kind: "unknown_customer", email: order.customer_email } };

  const found = await query<{ name: string; price: number }>(FIND_PRODUCTS, [names]);
  const priceOf = new Map(found.map((p) => [p.name, p.price]));
  const missing = names.filter((n) => !priceOf.has(n));
  if (missing.length > 0) return { ok: false, refusal: { kind: "unknown_products", names: missing } };

  if (links.importId) {
    const [taken] = await query(REF_TAKEN, [order.order_ref]);
    if (taken) return { ok: false, refusal: { kind: "ref_taken", ref: order.order_ref } };
  }

  const [saved] = await query<{ id: string }>(INSERT_ORDER, [
    order.order_ref,
    customer.id,
    order.order_date,
    links.draftId ?? null,
    links.importId ?? null,
    links.importRow ?? null,
  ]);
  const inserted = await query(INSERT_ITEMS + " RETURNING product_id", [saved!.id, names, quantities]);
  if (inserted.length !== order.items.length) {
    // Can't happen after the checks above; if it does, roll back rather than save half an order.
    throw new Error("order_items insert count mismatch");
  }

  const lines = order.items.map((i) => {
    const unit = priceOf.get(i.product)!;
    return { product: i.product, quantity: i.quantity, unit_price: unit, line_total: round2(unit * i.quantity) };
  });
  const total = round2(lines.reduce((sum, l) => sum + l.line_total, 0));

  // Step 15: the TRANSACTIONAL OUTBOX. The event is written in the caller's
  // transaction, so it commits with the order or not at all (src/events/outbox.ts).
  await recordOrderEvents(query, actor, {
    orderId: saved!.id,
    order_ref: order.order_ref,
    order_date: order.order_date,
    customer: customer.name,
    total,
    lines: lines.length,
  });

  return {
    ok: true,
    order: {
      order_ref: order.order_ref,
      order_date: order.order_date,
      customer: customer.name,
      city: customer.city,
      lines,
      total,
    },
  };
}

/** create_order's wording of a refusal: for the model, with the tool to use next. */
function refusalText(refusal: OrderRefusal): string {
  switch (refusal.kind) {
    case "unknown_customer":
      return (
        `No customer with the email ${refusal.email} in your company, so no order was created. ` +
        "Check the address with the user (list_orders with a customer filter shows customers' orders); this tool can't add customers."
      );
    case "unknown_products":
      return (
        `No product named ${refusal.names.map((n) => `"${n}"`).join(", ")} in your company's catalog, so no order was created. ` +
        "Names must match exactly; get_sales_summary with by=product lists product names."
      );
    case "ref_taken":
      return `An order with the reference ${refusal.ref} already exists in your company, so nothing was created. Use a different order_ref.`;
  }
}

/** The order a draft already became, or undefined. */
async function findDraftOrder(query: TenantQuery, draftId: string): Promise<Created | undefined> {
  const [order] = await query<{ id: string; order_ref: string; order_date: string; customer: string; city: string }>(FIND_DRAFT_ORDER, [draftId]);
  if (!order) return undefined;
  const rows = await query<{ product: string; quantity: number; unit_price: number }>(FIND_ORDER_LINES, [order.id]);
  const lines = rows.map((l) => ({ ...l, line_total: round2(l.unit_price * l.quantity) }));
  return {
    order_ref: order.order_ref,
    order_date: order.order_date,
    customer: order.customer,
    city: order.city,
    lines,
    total: round2(lines.reduce((sum, l) => sum + l.line_total, 0)),
  };
}

/** The short text summary create_order and submit_draft return beside the structured order. */
export function orderText(order: Created): string {
  return (
    `Created order ${order.order_ref} on ${order.order_date} for ${order.customer} (${order.city}):\n` +
    order.lines.map((l) => `${l.quantity} x ${l.product} at ${l.unit_price} = ${l.line_total}`).join("\n") +
    `\nTotal: ${order.total}`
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
