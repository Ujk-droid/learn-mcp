import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { databaseToolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { WIDGETS } from "../widgets/resources";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function registerDashboardTool(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "get_sales_and_stock_dashboard",
    {
      title: "Get sales and stock dashboard",
      description: "Returns KPI summary for the signed-in user's company: product count, low-stock count, open POs, total on-hand value, and top low-stock items. Use for 'how are we doing', 'stock health', 'what needs reordering'. Read-only; tenant-scoped. Renders the KPI dashboard widget.",
      inputSchema: plainSchema(z.strictObject({ low_stock_limit: z.number().int().min(1).max(20).default(5) })),
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
    },
    async ({ low_stock_limit }) => {
      try {
        const data = await forTenant(tenant, async (tx) => {
          const totals = (await tx.query<{ products: string; low_stock: string; open_pos: string; on_hand_value: string }>(
            `WITH stock AS (
               SELECT p.id, p.reorder_point, p.unit_cost,
                      COALESCE(SUM(CASE WHEN m.movement_type='in' THEN m.quantity WHEN m.movement_type='out' THEN -m.quantity ELSE m.quantity END),0) AS on_hand
                 FROM inventory_products p LEFT JOIN stock_movements m ON m.product_id=p.id AND m.org_id=$1
                WHERE p.org_id=$1 AND p.active=true
                GROUP BY p.id
             )
             SELECT COUNT(*)::text AS products,
                    COUNT(*) FILTER (WHERE on_hand <= reorder_point)::text AS low_stock,
                    (SELECT COUNT(*)::text FROM purchase_orders WHERE org_id=$1 AND status IN ('draft','approved','sent')) AS open_pos,
                    COALESCE(SUM(on_hand * unit_cost),0)::text AS on_hand_value
               FROM stock`,
          ))[0]!;
          const low = await tx.query<{ id: number; sku: string; name: string; on_hand: string; reorder_point: number; reorder_qty: number }>(
            `SELECT p.id, p.sku, p.name,
                    COALESCE(SUM(CASE WHEN m.movement_type='in' THEN m.quantity WHEN m.movement_type='out' THEN -m.quantity ELSE m.quantity END),0)::text AS on_hand,
                    p.reorder_point, p.reorder_qty
               FROM inventory_products p LEFT JOIN stock_movements m ON m.product_id=p.id AND m.org_id=$1
              WHERE p.org_id=$1 AND p.active=true
              GROUP BY p.id
              HAVING COALESCE(SUM(CASE WHEN m.movement_type='in' THEN m.quantity WHEN m.movement_type='out' THEN -m.quantity ELSE m.quantity END),0) <= p.reorder_point
              ORDER BY (COALESCE(SUM(CASE WHEN m.movement_type='in' THEN m.quantity WHEN m.movement_type='out' THEN -m.quantity ELSE m.quantity END),0) - p.reorder_point) ASC
              LIMIT $2`,
            [low_stock_limit],
          );
          return { totals, low };
        }, { readOnly: true });

        const kpis = {
          products: Number(data.totals.products),
          low_stock: Number(data.totals.low_stock),
          open_pos: Number(data.totals.open_pos),
          on_hand_value: Number(data.totals.on_hand_value),
        };
        const low_stock_items = data.low.map((r) => ({ ...r, on_hand: Number(r.on_hand) }));
        const text = `Inventory: ${kpis.products} products, ${kpis.low_stock} low/out of stock, ${kpis.open_pos} open PO(s), on-hand value ${kpis.on_hand_value.toFixed(2)}.`;
        return { content: [{ type: "text", text }], structuredContent: { kpis, low_stock_items } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );
}
