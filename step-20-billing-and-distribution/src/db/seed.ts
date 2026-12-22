import type { ClientBase } from "pg";

/**
 * Copies one company's sales data into another company: the flat spreadsheet
 * (so compare_designs works) and the five normalized tables. Used by
 * scripts/seed-company.ts (to give YOUR company the demo data) and by the
 * tests, as the OWNER role (it reads one company and writes another, which
 * row-level security forbids the connector). Never by the Worker.
 *
 * - Runs in ONE transaction: all of it is copied, or none of it.
 * - Copies nothing if the target company already has sales data, so running
 *   it twice changes nothing.
 * - New ids are made by Postgres; rows are matched up by their natural keys
 *   (category name, customer email, product name, order ref), because the
 *   ids in the target company are different from the source's.
 *
 * Shared by Node and the Workers test runtime, so it imports nothing Workers-only.
 */
export interface SeedResult {
  copied: boolean;
  counts: { flat_sales: number; categories: number; customers: number; products: number; orders: number; order_items: number };
}

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export async function copyCompanySales(db: ClientBase, fromOrg: string, toOrg: string): Promise<SeedResult> {
  if (!ORG_ID.test(fromOrg) || !ORG_ID.test(toOrg)) throw new Error("Company ids may only contain letters, digits, '-' and '_'.");
  if (fromOrg === toOrg) throw new Error("The source and target company must be different.");

  await db.query("BEGIN");
  try {
    // Lock out a second copy into the same company running at the same time.
    await db.query("SELECT pg_advisory_xact_lock(hashtext('seed:' || $1))", [toOrg]);

    const existing = await db.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM customers WHERE org_id = $1)
            + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS n`,
      [toOrg],
    );
    if (Number(existing.rows[0]?.n) > 0) {
      await db.query("ROLLBACK");
      return { copied: false, counts: { flat_sales: 0, categories: 0, customers: 0, products: 0, orders: 0, order_items: 0 } };
    }

    // $1 = source company, $2 = target company in every statement below.
    const run = async (sql: string) => (await db.query(sql, [fromOrg, toOrg])).rowCount ?? 0;

    const counts = {
      // The raw spreadsheet rows, as they were (row numbers included).
      flat_sales: await run(`
        INSERT INTO staging.flat_sales
          (org_id, row_no, order_ref, order_date, customer_name, customer_email, customer_city,
           product_name, product_category, unit_price, quantity)
        SELECT $2, row_no, order_ref, order_date, customer_name, customer_email, customer_city,
               product_name, product_category, unit_price, quantity
          FROM staging.flat_sales WHERE org_id = $1`),
      // Parents before children, so every foreign key has a row to point at.
      categories: await run(`
        INSERT INTO categories (org_id, name)
        SELECT $2, name FROM categories WHERE org_id = $1`),
      customers: await run(`
        INSERT INTO customers (org_id, name, email, city)
        SELECT $2, name, email, city FROM customers WHERE org_id = $1`),
      // The source's category_id means nothing in the target company, so
      // find the target's category with the same name.
      products: await run(`
        INSERT INTO products (org_id, category_id, name, list_price, description, description_embedding, description_embedding_model)
        SELECT $2, tc.category_id, p.name, p.list_price, p.description, p.description_embedding, p.description_embedding_model
          FROM products p
          JOIN categories sc ON sc.org_id = p.org_id AND sc.category_id = p.category_id
          JOIN categories tc ON tc.org_id = $2 AND tc.name = sc.name
         WHERE p.org_id = $1`),
      orders: await run(`
        INSERT INTO orders (org_id, order_ref, customer_id, order_date)
        SELECT $2, o.order_ref, tcu.customer_id, o.order_date
          FROM orders o
          JOIN customers scu ON scu.org_id = o.org_id AND scu.customer_id = o.customer_id
          JOIN customers tcu ON tcu.org_id = $2 AND tcu.email = scu.email
         WHERE o.org_id = $1`),
      order_items: await run(`
        INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
        SELECT $2, tor.order_id, tp.product_id, oi.quantity, oi.unit_price
          FROM order_items oi
          JOIN orders so    ON so.org_id = oi.org_id AND so.order_id = oi.order_id
          JOIN orders tor   ON tor.org_id = $2 AND tor.order_ref = so.order_ref
          JOIN products sp  ON sp.org_id = oi.org_id AND sp.product_id = oi.product_id
          JOIN products tp  ON tp.org_id = $2 AND tp.name = sp.name
         WHERE oi.org_id = $1`),
    };

    await db.query("COMMIT");
    return { copied: true, counts };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
