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

const poLineIn = z.object({
  product_id: z.number().int().positive(),
  quantity: z.number().int().min(1).max(100000),
  unit_cost: z.number().min(0).max(1_000_000).optional().describe("Override unit cost; defaults to product unit_cost."),
});

export function registerPurchaseOrderTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "create_purchase_order",
    {
      title: "Create purchase order",
      description: "Creates a draft purchase order for a supplier in the signed-in user's company. Tenant-scoped. Validates supplier/products belong to the company. Use after list_suppliers/list_products.",
      inputSchema: plainSchema(z.strictObject({
        supplier_id: z.number().int().positive(),
        note: z.string().trim().max(500).default(""),
        lines: z.array(poLineIn).min(1).max(50),
      })),
      annotations: { ...WRITE, idempotentHint: false },
    },
    async ({ supplier_id, note, lines }) => {
      try {
        const result = await forTenant(tenant, async (tx) => {
          const supplier = (await tx.query<{ id: number | string; name: string }>(`SELECT id, name FROM suppliers WHERE org_id=$1 AND id=$2`, [supplier_id]))[0];
          if (!supplier) return { error: `No supplier found with id ${supplier_id} in your company.` };
          const ids = lines.map((l) => l.product_id);
          const products = await tx.query<{ id: number | string; sku: string; name: string; unit_cost: string }>(
            `SELECT id, sku, name, unit_cost::text FROM inventory_products WHERE org_id=$1 AND id = ANY($2::bigint[])`,
            [ids],
          );
          const byId = new Map(products.map((p) => [Number(p.id), { ...p, id: Number(p.id) }]));
          for (const l of lines) {
            if (!byId.has(l.product_id)) return { error: `Product id ${l.product_id} not found in your company.` };
          }
          const poNumber = `PO-${Date.now().toString(36).toUpperCase()}`;
          const po = (await tx.query<{ id: number | string; po_number: string }>(
            `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, note, created_by)
             VALUES ($1,$2,$3,'draft',$4,$5) RETURNING id, po_number`,
            [poNumber, supplier_id, note, tenant.userId],
          ))[0]!;
          let total = 0;
          const outLines = [] as { product_id: number; sku: string; quantity: number; unit_cost: number }[];
          for (const l of lines) {
            const p = byId.get(l.product_id)!;
            const unitCost = l.unit_cost ?? Number(p.unit_cost);
            total += unitCost * l.quantity;
            await tx.query(
              `INSERT INTO purchase_order_lines (org_id, purchase_order_id, product_id, quantity, unit_cost)
               VALUES ($1,$2,$3,$4,$5)`,
              [po.id, l.product_id, l.quantity, unitCost],
            );
            outLines.push({ product_id: l.product_id, sku: p.sku, quantity: l.quantity, unit_cost: unitCost });
          }
          return { po: { ...po, id: Number(po.id) }, supplier: { ...supplier, id: Number(supplier.id) }, total, outLines };
        });
        if ("error" in result) return toolError(result.error!);
        const text = `Created draft ${result.po.po_number} for ${result.supplier.name} (${result.outLines.length} line(s), total ${result.total.toFixed(2)}). Status: draft.`;
        return { content: [{ type: "text", text }], structuredContent: { purchase_order: { id: result.po.id, po_number: result.po.po_number, supplier: result.supplier.name, status: "draft", total: result.total, lines: result.outLines } } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve purchase order",
      description: "Approves a draft purchase order. MANAGER-ONLY (fresh role checked per request). Tenant-scoped. Use before sending.",
      inputSchema: plainSchema(z.strictObject({ purchase_order_id: z.number().int().positive() })),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ purchase_order_id }) => {
      if (tenant.role !== "manager") {
        return toolError(`Forbidden: only a manager can approve purchase orders (your role: ${tenant.role}). Ask a manager.`);
      }
      try {
        const result = await forTenant(tenant, async (tx) => {
          const rows = await tx.query<{ id: number | string; po_number: string; status: string }>(
            `SELECT id, po_number, status FROM purchase_orders WHERE org_id=$1 AND id=$2`, [purchase_order_id],
          );
          const po = rows[0];
          if (!po) return { error: `No purchase order found with id ${purchase_order_id} in your company.` };
          if (po.status !== "draft") return { error: `PO ${po.po_number} cannot be approved (current status: ${po.status}). Only draft POs can be approved.` };
          await tx.query(`UPDATE purchase_orders SET status='approved', approved_by=$2, updated_at=now() WHERE org_id=$1 AND id=$3`, [tenant.userId, purchase_order_id]);
          return { po: { ...po, id: Number(po.id) } };
        });
        if ("error" in result) return toolError(result.error!);
        return { content: [{ type: "text", text: `Approved ${result.po.po_number}. Status: approved.` }], structuredContent: { purchase_order_id, status: "approved" } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  const sendInput = z.strictObject({
    purchase_order_id: z.number().int().positive(),
    confirmation_token: z.string().max(2000).optional(),
    confirm_text: z.string().max(320).optional(),
  });

  server.registerTool(
    "send_purchase_order",
    {
      title: "Send purchase order",
      description: "Marks an approved purchase order as sent to the supplier. REQUIRES confirmation (elicitation or two-call confirm_text) before it acts. Manager-only. Tenant-scoped.",
      inputSchema: plainSchema(sendInput),
      annotations: { ...WRITE, destructiveHint: false },
    },
    async (args, ctx) => {
      if (tenant.role !== "manager") {
        return toolError(`Forbidden: only a manager can send purchase orders (your role: ${tenant.role}). Ask a manager.`);
      }
      try {
        const po = await forTenant(tenant, async (tx) => {
          const rows = await tx.query<{ id: number | string; po_number: string; status: string; supplier_name: string }>(
            `SELECT po.id, po.po_number, po.status, s.name AS supplier_name
               FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id AND s.org_id=$1
              WHERE po.org_id=$1 AND po.id=$2`,
            [args.purchase_order_id],
          );
          const row = rows[0];
          return row ? { ...row, id: Number(row.id) } : null;
        }, { readOnly: true });
        if (!po) return toolError(`No purchase order found with id ${args.purchase_order_id} in your company.`);
        if (po.status !== "approved") return toolError(`PO ${po.po_number} cannot be sent (current status: ${po.status}). Approve it first.`);

        const confirm = await confirmDestructive(ctx, {
          tool: "send_purchase_order",
          args,
          summary: `Send ${po.po_number} to ${po.supplier_name} (status: ${po.status}). This marks the PO as sent.`,
          word: "SEND",
          irreversible: false,
        });
        if (!confirm.confirmed) return confirm.result;

        await forTenant(tenant, (tx) =>
          tx.query(`UPDATE purchase_orders SET status='sent', sent_at=now(), updated_at=now() WHERE org_id=$1 AND id=$2 AND status='approved'`, [args.purchase_order_id]),
        );
        return { content: [{ type: "text", text: `Sent ${po.po_number} to ${po.supplier_name}. Status: sent.` }], structuredContent: { purchase_order_id: args.purchase_order_id, po_number: po.po_number, status: "sent" } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Get purchase order",
      description: "Gets a purchase order and its lines for the signed-in user's company. Read-only; tenant-scoped. Used by the PO card widget.",
      inputSchema: plainSchema(z.strictObject({ purchase_order_id: z.number().int().positive() })),
      annotations: READ,
      _meta: { ui: { resourceUri: WIDGETS.poCard.uri } },
    },
    async ({ purchase_order_id }) => {
      try {
        const result = await forTenant(tenant, async (tx) => {
          const po = (await tx.query<{ id: number | string; po_number: string; status: string; note: string; supplier_name: string; created_at: Date }>(
            `SELECT po.id, po.po_number, po.status, po.note, s.name AS supplier_name, po.created_at
               FROM purchase_orders po JOIN suppliers s ON s.id=po.supplier_id AND s.org_id=$1
              WHERE po.org_id=$1 AND po.id=$2`, [purchase_order_id]))[0];
          if (!po) return null;
          const lines = await tx.query<{ product_id: number | string; sku: string; name: string; quantity: number; unit_cost: string }>(
            `SELECT l.product_id, p.sku, p.name, l.quantity, l.unit_cost::text
               FROM purchase_order_lines l JOIN inventory_products p ON p.id=l.product_id AND p.org_id=$1
              WHERE l.org_id=$1 AND l.purchase_order_id=$2 ORDER BY p.name`, [purchase_order_id]);
          return { po: { ...po, id: Number(po.id) }, lines };
        }, { readOnly: true });
        if (!result) return toolError(`No purchase order found with id ${purchase_order_id} in your company.`);
        const lines = result.lines.map((l) => ({ ...l, product_id: Number(l.product_id), unit_cost: Number(l.unit_cost) }));
        const total = lines.reduce((s, l) => s + l.quantity * l.unit_cost, 0);
        const text = `${result.po.po_number} (${result.po.status}) for ${result.po.supplier_name} — ${lines.length} line(s), total ${total.toFixed(2)}.`;
        return { content: [{ type: "text", text }], structuredContent: { purchase_order: { ...result.po, created_at: new Date(result.po.created_at).toISOString(), total, lines } } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );
}
