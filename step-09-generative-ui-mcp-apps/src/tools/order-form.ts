import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { databaseToolError } from "./errors";
import { plainSchema } from "./plain-schema";

/** How many customers and products the form lists at most (the result must stay small). */
const MAX_CHOICES = 200;

/**
 * Step 09: open_order_form, the tool behind the OrderForm widget.
 *
 * It only READS: the signed-in company's customers and products, for the
 * form's two pick lists, plus anything the model already knew as a
 * pre-fill. The form itself calls create_order when the user submits, so
 * the write keeps every check create_order has (company from the token,
 * prices from the catalog, all lines or none).
 *
 * $1 is the company (forTenant); $2 is the list size + 1, to know whether
 * the list was cut.
 */
const CUSTOMERS_SQL = `SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY name, email LIMIT $2`;
const PRODUCTS_SQL = `SELECT name, list_price::float8 AS price FROM products WHERE org_id = $1 ORDER BY name LIMIT $2`;

const itemSchema = z.strictObject({
  product: z.string().trim().min(1).max(120).describe("A product name the user mentioned, as in the catalog."),
  quantity: z.number().int().min(1).max(10_000),
});

const inputSchema = z.strictObject({
  customer_email: z.email().max(254).optional().describe("Pre-select this customer, if the user already said who the order is for."),
  items: z.array(itemSchema).max(25).optional().describe("Pre-fill these products and quantities, if the user already said them."),
});

const outputSchema = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
  products: z.array(z.object({ name: z.string(), price: z.number() })),
  truncated: z.boolean().describe(`True when the company has more than ${MAX_CHOICES} customers or products and the lists were cut.`),
  prefill: z.object({
    customer_email: z.string().nullable(),
    items: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  }),
});
type Options = z.infer<typeof outputSchema>;

export function registerOrderForm(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Opens an interactive ORDER FORM in chat apps that show MCP Apps: the user picks one of the signed-in user's company customers, " +
        "products and quantities, sees an estimated total, and submits; the form then records the order with create_order. " +
        "Use it when the user wants to enter or place an order themselves ('I want to place an order', 'open the order form'). " +
        "Pass customer_email and items only if the user already said them, to pre-fill the form. " +
        "This tool saves nothing itself. Don't also call create_order for the same order unless the user asks you to record it directly.",
      inputSchema: plainSchema(inputSchema),
      outputSchema: plainSchema(outputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
    },
    async ({ customer_email, items }) => {
      let options: Omit<Options, "prefill">;
      try {
        options = await forTenant(
          tenant,
          async (tx) => {
            const customers = await tx.query<Options["customers"][number]>(CUSTOMERS_SQL, [MAX_CHOICES + 1]);
            const products = await tx.query<Options["products"][number]>(PRODUCTS_SQL, [MAX_CHOICES + 1]);
            return {
              customers: customers.slice(0, MAX_CHOICES),
              products: products.slice(0, MAX_CHOICES),
              truncated: customers.length > MAX_CHOICES || products.length > MAX_CHOICES,
            };
          },
          { readOnly: true },
        );
      } catch (error) {
        return databaseToolError(error);
      }

      const prefill = { customer_email: customer_email?.toLowerCase() ?? null, items: items ?? [] };
      const sample = (names: string[]) => names.slice(0, 10).join(", ") + (names.length > 10 ? `, and ${names.length - 10} more` : "");
      // The text is the answer for a host without MCP Apps: enough for the
      // model to take the order in the chat instead.
      const text =
        `Opened the order form with ${options.customers.length} customer(s) and ${options.products.length} product(s)` +
        `${options.truncated ? ` (lists cut at ${MAX_CHOICES})` : ""}. The user fills it in and submits it; the form records the order.\n` +
        `Customers: ${sample(options.customers.map((c) => c.name)) || "none"}.\n` +
        `Products: ${sample(options.products.map((p) => p.name)) || "none"}.\n` +
        "If no form is shown, ask the user for the customer's email, the products and the quantities, confirm them, then call create_order.";
      return { content: [{ type: "text", text }], structuredContent: { ...options, prefill } };
    },
  );
}
