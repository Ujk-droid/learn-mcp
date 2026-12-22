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
          const totalsRow = (await tx.query<{ products: string; low_stock: string; open_pos: string; on_hand_value: string }>(
            `WITH stock AS (
               SELECT p.id AS product_id,
                      p.reorder_point AS reorder_point,
                      p.unit_cost AS unit_cost,
                      COALESCE(SUM(
                        CASE
                          WHEN m.movement_type = 'in' THEN m.quantity
                          WHEN m.movement_type = 'out' THEN -m.quantity
                          ELSE m.quantity
                        END
                      ), 0)::numeric AS on_hand
                 FROM inventory_products p
                 LEFT JOIN stock_movements m
                   ON m.product_id = p.id
                  AND m.org_id = $1
                WHERE p.org_id = $1
                  AND p.active = true
                GROUP BY p.id, p.reorder_point, p.unit_cost
             )
             SELECT COUNT(*)::text AS products,
                    COUNT(*) FILTER (WHERE stock.on_hand <= stock.reorder_point)::text AS low_stock,
                    (SELECT COUNT(*)::text FROM purchase_orders po WHERE po.org_id = $1 AND po.status IN ('draft', 'approved', 'sent')) AS open_pos,
                    COALESCE(SUM(stock.on_hand * stock.unit_cost), 0)::text AS on_hand_value
               FROM stock`,
          ))[0];

          const low = await tx.query<{ id: number | string; sku: string; name: string; on_hand: string; reorder_point: number; reorder_qty: number }>(
            `SELECT p.id AS id,
                    p.sku AS sku,
                    p.name AS name,
                    COALESCE(SUM(
                      CASE
                        WHEN m.movement_type = 'in' THEN m.quantity
                        WHEN m.movement_type = 'out' THEN -m.quantity
                        ELSE m.quantity
                      END
                    ), 0)::text AS on_hand,
                    p.reorder_point AS reorder_point,
                    p.reorder_qty AS reorder_qty
               FROM inventory_products p
               LEFT JOIN stock_movements m
                 ON m.product_id = p.id
                AND m.org_id = $1
              WHERE p.org_id = $1
                AND p.active = true
              GROUP BY p.id, p.sku, p.name, p.reorder_point, p.reorder_qty
              HAVING COALESCE(SUM(
                      CASE
                        WHEN m.movement_type = 'in' THEN m.quantity
                        WHEN m.movement_type = 'out' THEN -m.quantity
                        ELSE m.quantity
                      END
                    ), 0) <= p.reorder_point
              ORDER BY (COALESCE(SUM(
                      CASE
                        WHEN m.movement_type = 'in' THEN m.quantity
                        WHEN m.movement_type = 'out' THEN -m.quantity
                        ELSE m.quantity
                      END
                    ), 0) - p.reorder_point) ASC, p.name ASC
              LIMIT $2`,
            [low_stock_limit],
          );

          return {
            totals: totalsRow ?? { products: "0", low_stock: "0", open_pos: "0", on_hand_value: "0" },
            low,
          };
        }, { readOnly: true });

        const kpis = {
          products: Number(data.totals.products),
          low_stock: Number(data.totals.low_stock),
          open_pos: Number(data.totals.open_pos),
          on_hand_value: Number(data.totals.on_hand_value),
        };
        const low_stock_items = data.low.map((row) => ({
          id: Number(row.id),
          sku: row.sku,
          name: row.name,
          on_hand: Number(row.on_hand),
          reorder_point: row.reorder_point,
          reorder_qty: row.reorder_qty,
        }));
        const text = `Inventory: ${kpis.products} products, ${kpis.low_stock} low/out of stock, ${kpis.open_pos} open PO(s), on-hand value ${kpis.on_hand_value.toFixed(2)}.`;
        return { content: [{ type: "text", text }], structuredContent: { kpis, low_stock_items } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );
}
