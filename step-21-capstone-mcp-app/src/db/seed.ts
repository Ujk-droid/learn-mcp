import type { Client } from "pg";
import { EMBEDDERS } from "../search/embedders.ts";

/**
 * Seed data for TechExa Stockroom (Step 21).
 *
 * Two demo tenants in the SAME Neon database (shared tables + RLS) to prove isolation:
 *   - apex-steel  : Apex Steel & Fabrication Supplies (steel/metal distributor)
 *   - corner-cart : Corner Cart Retail (SME/retail stockroom)
 *
 * Applied by scripts/seed-company.ts as the OWNER role (NOT the connector).
 * Every row carries org_id. Idempotent per company: delete-then-insert inside a tx.
 */

export type SeedCompany = "apex-steel" | "corner-cart";

interface ProductSeed { sku: string; name: string; unit: string; unit_cost: number; reorder_point: number; reorder_qty: number; on_hand: number }
interface SupplierSeed { name: string; email: string; lead_time_days: number; terms: string }
interface SupplierProductSeed { supplier: string; sku: string; supplier_sku: string; unit_cost: number; preferred: boolean }
interface PoSeed { po_number: string; supplier: string; status: "draft" | "approved" | "sent" | "received"; created_by: string; note: string; lines: { sku: string; qty: number; unit_cost: number }[] }

interface CompanySeed {
  label: string;
  products: ProductSeed[];
  suppliers: SupplierSeed[];
  supplierProducts: SupplierProductSeed[];
  pos: PoSeed[];
}

const APEX: CompanySeed = {
  label: "Apex Steel & Fabrication Supplies",
  products: [
    { sku: "STL-RBAR-12", name: "Mild Steel Rebar 12mm", unit: "length", unit_cost: 9.5, reorder_point: 80, reorder_qty: 200, on_hand: 140 },
    { sku: "STL-PLT-6", name: "MS Plate 6mm (8x4)", unit: "sheet", unit_cost: 118, reorder_point: 15, reorder_qty: 40, on_hand: 22 },
    { sku: "SS-SHT-304-2", name: "Stainless Sheet 304 2mm (8x4)", unit: "sheet", unit_cost: 265, reorder_point: 8, reorder_qty: 20, on_hand: 6 },
    { sku: "AL-FLT-40", name: "Aluminium Flat Bar 40x6mm", unit: "length", unit_cost: 14.2, reorder_point: 40, reorder_qty: 120, on_hand: 55 },
    { sku: "WLD-MIG-ER70S6", name: "MIG Wire ER70S-6 15kg", unit: "spool", unit_cost: 42, reorder_point: 10, reorder_qty: 30, on_hand: 9 },
    { sku: "WLD-ELC-6013", name: "Welding Electrodes 6013 5kg", unit: "box", unit_cost: 18.5, reorder_point: 20, reorder_qty: 60, on_hand: 34 },
  ],
  suppliers: [
    { name: "Gulf Metals Trading", email: "sales@gulfmetals.example.com", lead_time_days: 5, terms: "Net 30. Returns accepted on unopened stainless sheet within 14 days with RA number. No returns on cut-to-size plate. Lead time 5 business days for stocked items." },
    { name: "Prime Steel Distributors", email: "orders@primesteel.example.com", lead_time_days: 3, terms: "Net 15. Mild steel rebar and plate non-returnable once cut. Unopened bundles returnable within 7 days, 10% restocking fee. Lead time 3 days local." },
    { name: "WeldPro Supplies", email: "hello@weldpro.example.com", lead_time_days: 4, terms: "Net 30. Welding consumables (wire, electrodes) returnable if sealed and within 30 days. Damaged spools replaced same week. Lead time 4 days." },
  ],
  supplierProducts: [
    { supplier: "Prime Steel Distributors", sku: "STL-RBAR-12", supplier_sku: "PS-RB12", unit_cost: 9.2, preferred: true },
    { supplier: "Prime Steel Distributors", sku: "STL-PLT-6", supplier_sku: "PS-PL6", unit_cost: 115, preferred: true },
    { supplier: "Gulf Metals Trading", sku: "SS-SHT-304-2", supplier_sku: "GM-SS304-2", unit_cost: 260, preferred: true },
    { supplier: "Gulf Metals Trading", sku: "AL-FLT-40", supplier_sku: "GM-AL40", unit_cost: 14.0, preferred: true },
    { supplier: "WeldPro Supplies", sku: "WLD-MIG-ER70S6", supplier_sku: "WP-MIG70", unit_cost: 41, preferred: true },
    { supplier: "WeldPro Supplies", sku: "WLD-ELC-6013", supplier_sku: "WP-6013", unit_cost: 18.0, preferred: true },
  ],
  pos: [
    { po_number: "AP-PO-1001", supplier: "Prime Steel Distributors", status: "received", created_by: "seed", note: "Restock rebar for fabrication jobs.", lines: [{ sku: "STL-RBAR-12", qty: 200, unit_cost: 9.2 }] },
    { po_number: "AP-PO-1002", supplier: "Gulf Metals Trading", status: "approved", created_by: "seed", note: "Stainless sheet for kitchen contract.", lines: [{ sku: "SS-SHT-304-2", qty: 20, unit_cost: 260 }] },
  ],
};

const CORNER: CompanySeed = {
  label: "Corner Cart Retail",
  products: [
    { sku: "BVG-WATER-500", name: "Bottled Water 500ml (24-pack)", unit: "case", unit_cost: 4.2, reorder_point: 20, reorder_qty: 60, on_hand: 28 },
    { sku: "SNK-CHIPS-50", name: "Potato Chips 50g (box of 24)", unit: "box", unit_cost: 9.8, reorder_point: 10, reorder_qty: 30, on_hand: 8 },
    { sku: "HSE-DETRG-1L", name: "Laundry Detergent 1L", unit: "bottle", unit_cost: 3.6, reorder_point: 15, reorder_qty: 40, on_hand: 18 },
    { sku: "HSE-TISSUE-6", name: "Facial Tissue (6-pack)", unit: "pack", unit_cost: 5.5, reorder_point: 12, reorder_qty: 36, on_hand: 14 },
    { sku: "STN-NB-A5", name: "Notebook A5 Ruled", unit: "piece", unit_cost: 0.9, reorder_point: 30, reorder_qty: 100, on_hand: 45 },
  ],
  suppliers: [
    { name: "Metro Wholesale", email: "orders@metrowholesale.example.com", lead_time_days: 2, terms: "Net 7. Unopened cases returnable within 7 days. No returns on perishables. Lead time 2 days." },
    { name: "HomeCare Distributors", email: "sales@homecare.example.com", lead_time_days: 3, terms: "Net 14. Household goods returnable within 14 days if sealed. Damaged-in-transit replaced next delivery." },
  ],
  supplierProducts: [
    { supplier: "Metro Wholesale", sku: "BVG-WATER-500", supplier_sku: "MW-WAT500", unit_cost: 4.1, preferred: true },
    { supplier: "Metro Wholesale", sku: "SNK-CHIPS-50", supplier_sku: "MW-CHP50", unit_cost: 9.5, preferred: true },
    { supplier: "Metro Wholesale", sku: "STN-NB-A5", supplier_sku: "MW-NBA5", unit_cost: 0.85, preferred: true },
    { supplier: "HomeCare Distributors", sku: "HSE-DETRG-1L", supplier_sku: "HC-DET1", unit_cost: 3.5, preferred: true },
    { supplier: "HomeCare Distributors", sku: "HSE-TISSUE-6", supplier_sku: "HC-TIS6", unit_cost: 5.3, preferred: true },
  ],
  pos: [
    { po_number: "CC-PO-2001", supplier: "Metro Wholesale", status: "sent", created_by: "seed", note: "Weekly snacks and water restock.", lines: [{ sku: "BVG-WATER-500", qty: 60, unit_cost: 4.1 }, { sku: "SNK-CHIPS-50", qty: 30, unit_cost: 9.5 }] },
  ],
};

const SEEDS: Record<SeedCompany, CompanySeed> = { "apex-steel": APEX, "corner-cart": CORNER };

/** Tables in FK-safe delete order (children first). */
export const INVENTORY_TABLES = [
  "purchase_order_lines",
  "purchase_orders",
  "stock_movements",
  "supplier_products",
  "inventory_products",
  "suppliers",
  "audit_log",
  "policy_passages",
  "policy_documents",
  "company_settings",
] as const;

export async function seedCompany(db: Client, orgId: string, company: SeedCompany): Promise<void> {
  const seed = SEEDS[company];
  await db.query("BEGIN");
  try {
    // Idempotent: clear this company's rows (children first).
    for (const table of INVENTORY_TABLES) {
      await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
    }

    const productIds = new Map<string, number>();
    for (const p of seed.products) {
      const { rows } = await db.query<{ id: number }>(
        `INSERT INTO inventory_products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,true) RETURNING id`,
        [orgId, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty],
      );
      const id = rows[0]!.id;
      productIds.set(p.sku, id);
      // Opening balance as an 'in' movement.
      await db.query(
        `INSERT INTO stock_movements (org_id, product_id, movement_type, quantity, reason, actor_user_id)
         VALUES ($1,$2,'in',$3,'opening balance','seed')`,
        [orgId, id, p.on_hand],
      );
    }

    const supplierIds = new Map<string, number>();
    for (const s of seed.suppliers) {
      const { rows } = await db.query<{ id: number }>(
        `INSERT INTO suppliers (org_id, name, email, lead_time_days, terms)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [orgId, s.name, s.email, s.lead_time_days, s.terms],
      );
      supplierIds.set(s.name, rows[0]!.id);
    }

    await db.query(
      `INSERT INTO policy_documents (org_id, slug, title, source, embedding_model, updated_by)
       VALUES ($1, 'supplier-terms', $2, 'supplier_terms', $3, 'seed')
       ON CONFLICT (org_id, slug) DO UPDATE
         SET title = EXCLUDED.title, source = EXCLUDED.source, embedding_model = EXCLUDED.embedding_model,
             updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [orgId, `${seed.label} supplier terms`, EMBEDDERS["bge-m3"].model],
    );

    for (const sp of seed.supplierProducts) {
      await db.query(
        `INSERT INTO supplier_products (org_id, supplier_id, product_id, supplier_sku, unit_cost, preferred)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [orgId, supplierIds.get(sp.supplier), productIds.get(sp.sku), sp.supplier_sku, sp.unit_cost, sp.preferred],
      );
    }

    for (const po of seed.pos) {
      const { rows } = await db.query<{ id: number }>(
        `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [orgId, po.po_number, supplierIds.get(po.supplier), po.status, po.note, po.created_by],
      );
      const poId = rows[0]!.id;
      for (const line of po.lines) {
        await db.query(
          `INSERT INTO purchase_order_lines (org_id, purchase_order_id, product_id, quantity, unit_cost)
           VALUES ($1,$2,$3,$4,$5)`,
          [orgId, poId, productIds.get(line.sku), line.qty, line.unit_cost],
        );
      }
    }

    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  }
}

export function listSeedCompanies(): SeedCompany[] {
  return Object.keys(SEEDS) as SeedCompany[];
}
