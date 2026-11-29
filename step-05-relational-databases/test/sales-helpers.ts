import { env } from "cloudflare:workers";
import { withDb } from "../src/db/client";
import { copyCompanySales } from "../src/db/seed";

/**
 * Sales test data on the step-05-dev branch. Each test company is a fresh
 * Better Auth organization (a random id), so test runs never collide, and
 * every test file deletes its companies' rows when it finishes.
 */
export const hasDb = env.DATABASE_URL.length > 0;
if (!hasDb) console.warn("Skipping Neon tests: put the step-05-dev DATABASE_URL in .dev.vars to run them.");

/** The demo company's totals after migrations 0001-0004 (see db/queries/check-3nf.sql). */
export const DEMO = { orders: 118, revenue: 12186.2 } as const;

/** Gives a company a copy of the demo data (the same code as `npm run db:seed`). */
export async function seedDemoInto(orgId: string): Promise<void> {
  const result = await withDb((db) => copyCompanySales(db, "demo", orgId));
  if (!result.copied) throw new Error(`Test company ${orgId} already had sales data`);
}

/** A second, deliberately different company: one customer, one order of 4 x 25.00. */
export const TINY = { customer: "Kestrel Bakery Supplies", orders: 1, revenue: 100 } as const;

export async function seedTinyCompany(orgId: string): Promise<void> {
  await withDb(async (db) => {
    await db.query("BEGIN");
    await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Bakery')", [orgId]);
    await db.query(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, 'orders@kestrel.example.com', 'Glasgow')",
      [orgId, TINY.customer],
    );
    await db.query(
      `INSERT INTO products (org_id, category_id, name, list_price)
       SELECT $1, category_id, 'Sourdough Flour 16kg', 25.00 FROM categories WHERE org_id = $1`,
      [orgId],
    );
    await db.query(
      `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
       SELECT $1, 'KB-1', customer_id, DATE '2026-03-02' FROM customers WHERE org_id = $1`,
      [orgId],
    );
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, o.order_id, p.product_id, 4, 25.00
         FROM orders o JOIN products p ON p.org_id = o.org_id
        WHERE o.org_id = $1`,
      [orgId],
    );
    await db.query("COMMIT");
  });
}

/** Deletes every sales row of these test companies, children first. */
export async function deleteCompanySales(orgIds: string[]): Promise<void> {
  if (!hasDb || orgIds.length === 0) return;
  await withDb(async (db) => {
    for (const table of ["order_items", "orders", "products", "customers", "categories", "staging.flat_sales"]) {
      await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgIds]);
    }
  });
}
