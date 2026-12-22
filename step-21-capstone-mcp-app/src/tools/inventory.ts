import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { confirmDestructive } from "../security/confirm";
import { WIDGETS } from "../widgets/resources";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const listInput = z.strictObject({
  query: z.string().trim().max(80).optional().describe("Optional name/SKU search text."),
  low_stock_only: z.boolean().default(false).describe("If true, only products at or below reorder point."),
  limit: z.number().int().min(1).max(100).default(25),
});
const productOut = z.object({
  id: z.number().int(), sku: z.string(), name: z.string(), unit: z.string(),
  unit_cost: z.number(), reorder_point: z.number().int(), reorder_qty: z.number().int(),
  on_hand: z.number().int(), active: z.boolean(),
});
const listOut = z.object({ products: z.array(productOut) });

export function registerInventoryTools(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "list_products",
    {
      title: "List products",
      description: "Lists inventory products for the signed-in user's company with current on-hand (from stock movements). Use to browse stock or find items to reorder. Read-only; tenant-scoped.",
      inputSchema: plainSchema(listInput),
      outputSchema: plainSchema(listOut),
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.stockTable.uri } },
    },
    async ({ query, low_stock_only, limit }) => {
      try {
        const rows = await forTenant(tenant, (tx) =>
          tx.query<{
            id: number | string; sku: string; name: string; unit: string; unit_cost: string; reorder_point: number; reorder_qty: number; on_hand: string; active: boolean;
          }>(
            `SELECT p.id, p.sku, p.name, p.unit, p.unit_cost::text, p.reorder_point, p.reorder_qty, p.active,
                    COALESCE(SUM(CASE WHEN m.movement_type = 'in' THEN m.quantity
                                      WHEN m.movement_type = 'out' THEN -m.quantity
                                      ELSE m.quantity END), 0)::text AS on_hand
               FROM inventory_products p
               LEFT JOIN stock_movements m ON m.product_id = p.id AND m.org_id = $1
              WHERE p.org_id = $1
                AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
              GROUP BY p.id
              HAVING (NOT $3::boolean OR COALESCE(SUM(CASE WHEN m.movement_type = 'in' THEN m.quantity WHEN m.movement_type = 'out' THEN -m.quantity ELSE m.quantity END),0) <= p.reorder_point)
              ORDER BY p.name ASC
              LIMIT $4`,
            [query ?? null, low_stock_only, limit],
          ),
          { readOnly: true },
        );
        const products = rows.map((r) => ({ ...r, id: Number(r.id), unit_cost: Number(r.unit_cost), on_hand: Number(r.on_hand) }));
        const text = products.length
          ? `Found ${products.length} product(s):\n` + products.map((p) => `- ${p.sku} ${p.name}: ${p.on_hand} ${p.unit} on hand (reorder point ${p.reorder_point})`).join("\n")
          : "No products matched.";
        return { content: [{ type: "text", text }], structuredContent: { products } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  const stockInput = z.strictObject({ product_id: z.number().int().positive().describe("Product id (from list_products).") });
  const stockOut = z.object({
    product: productOut.nullable(),
    movements: z.array(z.object({ id: z.number().int(), movement_type: z.enum(["in", "out", "adjustment"]), quantity: z.number().int(), reason: z.string(), created_at: z.string() })),
  });

  registerAppTool(
    server,
    "get_stock_level",
    {
      title: "Get stock level",
      description: "Returns current on-hand and recent stock movements for one product in the signed-in user's company. Read-only; tenant-scoped. Use after list_products.",
      inputSchema: plainSchema(stockInput),
      outputSchema: plainSchema(stockOut),
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.reorderForm.uri } },
    },
    async ({ product_id }) => {
      try {
        const data = await forTenant(tenant, async (tx) => {
          const prows = await tx.query<{
            id: number | string; sku: string; name: string; unit: string; unit_cost: string; reorder_point: number; reorder_qty: number; on_hand: string; active: boolean;
          }>(
            `SELECT p.id, p.sku, p.name, p.unit, p.unit_cost::text, p.reorder_point, p.reorder_qty, p.active,
                    COALESCE(SUM(CASE WHEN m.movement_type = 'in' THEN m.quantity WHEN m.movement_type = 'out' THEN -m.quantity ELSE m.quantity END),0)::text AS on_hand
               FROM inventory_products p LEFT JOIN stock_movements m ON m.product_id = p.id AND m.org_id = $1
              WHERE p.org_id = $1 AND p.id = $2
              GROUP BY p.id`,
            [product_id],
          );
          const mrows = await tx.query<{ id: number | string; movement_type: "in" | "out" | "adjustment"; quantity: number; reason: string; created_at: Date }>(
            `SELECT id, movement_type, quantity, reason, created_at FROM stock_movements
              WHERE org_id = $1 AND product_id = $2 ORDER BY created_at DESC LIMIT 10`,
            [product_id],
          );
          return { p: prows[0] ?? null, mrows };
        }, { readOnly: true });
        if (!data.p) return toolError(`No product found with id ${product_id} in your company. Use list_products to pick a valid product.`);
        const product = { ...data.p, id: Number(data.p.id), unit_cost: Number(data.p.unit_cost), on_hand: Number(data.p.on_hand) };
        const movements = data.mrows.map((m) => ({ ...m, id: Number(m.id), created_at: new Date(m.created_at).toISOString() }));
        const text = `${product.sku} ${product.name}: ${product.on_hand} ${product.unit} on hand. Recent movements: ${movements.length}.`;
        return { content: [{ type: "text", text }], structuredContent: { product, movements } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  const moveInput = z.strictObject({
    product_id: z.number().int().positive(),
    movement_type: z.enum(["in", "out", "adjustment"]).describe("in = received, out = issued/sold, adjustment = counted correction (adds quantity)."),
    quantity: z.number().int().min(1).max(100000),
    reason: z.string().trim().min(1).max(200),
    confirmation_token: z.string().max(2000).optional(),
    confirm_text: z.string().max(320).optional(),
  });

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record stock movement",
      description: "Records a stock movement (in/out/adjustment) for a product in the signed-in user's company. REQUIRES confirmation (elicitation or two-call confirm_text) before it writes. Tenant-scoped; writes audit-worthy stock history.",
      inputSchema: plainSchema(moveInput),
      annotations: { ...WRITE, destructiveHint: false },
    },
    async (args, ctx) => {
      try {
        // confirm before write (fresh role already enforced per request; any member of company may record)
        const product = await forTenant(tenant, async (tx) => {
          const rows = await tx.query<{ id: number; sku: string; name: string; on_hand: string }>(
            `SELECT p.id, p.sku, p.name,
                    COALESCE(SUM(CASE WHEN m.movement_type='in' THEN m.quantity WHEN m.movement_type='out' THEN -m.quantity ELSE m.quantity END),0)::text AS on_hand
               FROM inventory_products p LEFT JOIN stock_movements m ON m.product_id=p.id AND m.org_id=$1
              WHERE p.org_id=$1 AND p.id=$2 GROUP BY p.id`,
            [args.product_id],
          );
          return rows[0] ?? null;
        }, { readOnly: true });
        if (!product) return toolError(`No product found with id ${args.product_id} in your company.`);
        const confirm = await confirmDestructive(ctx, {
          tool: "record_stock_movement",
          args,
          summary: `Record ${args.movement_type} of ${args.quantity} for ${product.sku} ${product.name} (current on hand ${product.on_hand}). Reason: ${args.reason}.`,
          word: "RECORD",
          irreversible: false,
        });
        if (!confirm.confirmed) return confirm.result;

        const row = await forTenant(tenant, async (tx) => {
          const rows = await tx.query<{ id: number | string }>(
            `INSERT INTO stock_movements (org_id, product_id, movement_type, quantity, reason, actor_user_id)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
            [args.product_id, args.movement_type, args.quantity, args.reason, tenant.userId],
          );
          return rows[0]!;
        });
        const movementId = Number(row.id);
        const text = `Recorded movement #${movementId}: ${args.movement_type} ${args.quantity} for ${product.sku} ${product.name}.`;
        return { content: [{ type: "text", text }], structuredContent: { movement_id: movementId, product_id: args.product_id, movement_type: args.movement_type, quantity: args.quantity } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );
}
