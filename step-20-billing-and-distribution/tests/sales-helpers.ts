import { env } from "cloudflare:workers";
import { Client } from "pg";
import { withVerifiedTls } from "../src/db/connection-string";
import { copyCompanySales } from "../src/db/seed";

/**
 * Sales test data on the step-11-dev branch. Each test company is a fresh
 * Better Auth organization (a random id), so test runs never collide, and
 * every test file deletes its companies' rows when it finishes.
 *
 * Two roles (see vitest.config.ts):
 * - the tools run as the CONNECTOR, through the HYPERDRIVE binding, exactly
 *   as in production;
 * - setup and cleanup run as the OWNER (withOwnerDb), which skips row-level
 *   security on Neon, because seeding copies one company's rows into another.
 */
const testEnv = env as unknown as { OWNER_DATABASE_URL: string; TEST_HAS_CONNECTOR: boolean };
export const hasDb = testEnv.TEST_HAS_CONNECTOR && testEnv.OWNER_DATABASE_URL.length > 0;
if (!hasDb) {
  console.warn(
    "Skipping Neon tests: put the step-11-dev connector string in .env and the owner string in .env.step-11-dev (see .dev.vars.example).",
  );
}

/**
 * Connects with a 10 second limit, trying up to 5 times with growing
 * pauses, like forTenant does in tests (src/db/client.ts). From your machine
 * every connection crosses the internet to Neon, and a connect sometimes
 * fails. Only the connect is retried: no SQL has run yet, so nothing can
 * happen twice. Each call retries the SAME database it was given.
 * Logs the error's name and message (never the connection string).
 */
async function connectWithRetry(connectionString: () => string): Promise<Client> {
  for (let attempt = 1; ; attempt++) {
    const db = new Client({ connectionString: connectionString(), connectionTimeoutMillis: 10_000 });
    db.on("error", () => {}); // the socket's read loop fails after end(); expected
    try {
      await db.connect();
      return db;
    } catch (error) {
      await db.end().catch(() => {});
      const { name, message } = error as Error;
      console.warn(`test connect failed (attempt ${attempt}): ${name}: ${redact(String(message))}`);
      if (attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
}

/** pg's messages don't carry the connection string, but make sure: no URLs, no Neon host names. */
const redact = (text: string) => text.replace(/postgres(ql)?:\/\/\S+/gi, "<url>").replace(/[\w.-]+\.neon\.tech/gi, "<neon host>");

/** One owner connection for test setup. Never used by the Worker. */
export async function withOwnerDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = await connectWithRetry(() => withVerifiedTls(testEnv.OWNER_DATABASE_URL));
  try {
    return await fn(db);
  } finally {
    await db.end().catch(() => {});
  }
}

/** One CONNECTOR connection (the HYPERDRIVE binding), for probes that must act exactly like the Worker. */
export async function withConnectorDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = await connectWithRetry(() => env.HYPERDRIVE.connectionString);
  try {
    return await fn(db);
  } finally {
    await db.end().catch(() => {});
  }
}

/**
 * Step 07: the dedicated (enterprise) tenant database. Tests that need it
 * skip unless BOTH its connector string (.env) and its owner string
 * (.env.tenant-enterprise-dev) are set.
 */
const enterpriseEnv = env as unknown as { ENTERPRISE_OWNER_DATABASE_URL: string; TEST_HAS_ENTERPRISE: boolean };
export const hasEnterpriseDb = hasDb && enterpriseEnv.TEST_HAS_ENTERPRISE;

/** One owner connection to the DEDICATED database, for test setup. */
export async function withEnterpriseOwnerDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = await connectWithRetry(() => withVerifiedTls(enterpriseEnv.ENTERPRISE_OWNER_DATABASE_URL));
  try {
    return await fn(db);
  } finally {
    await db.end().catch(() => {});
  }
}

/** The demo company's totals after migrations 0001-0004 (see db/queries/check-3nf.sql). */
export const DEMO = { orders: 118, revenue: 12186.2 } as const;

/** Gives a company a copy of the demo data (the same code as `npm run db:seed`). */
export async function seedDemoInto(orgId: string): Promise<void> {
  const result = await withOwnerDb((db) => copyCompanySales(db, "demo", orgId));
  if (!result.copied) throw new Error(`Test company ${orgId} already had sales data`);
}

/** A second, deliberately different company: one customer, one order of 4 x 25.00. */
export const TINY = { customer: "Kestrel Bakery Supplies", orders: 1, revenue: 100 } as const;

export async function seedTinyCompany(orgId: string): Promise<void> {
  await withOwnerDb(async (db) => {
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
/** Every table with company rows, children before parents, for test cleanup. */
export const COMPANY_TABLES = [
  // Step 20: billing.
  "stripe_events",
  "checkout_sessions",
  "company_plans",
  // Step 16: the audit log.
  "audit_log",
  // Step 15: the events outbox.
  "event_outbox",
  // Step 14: report tasks.
  "report_tasks",
  // Step 13: year-end report runs.
  "sales_reports",
  // Step 12: import results before their imports (foreign key).
  "import_row_results",
  "imports",
  "policy_passages",
  "policy_documents",
  "order_items",
  "orders",
  "products",
  "customers",
  "categories",
  "staging.flat_sales",
  "company_settings",
  "company_playbooks",
] as const;

export async function deleteCompanySales(orgIds: string[]): Promise<void> {
  if (!hasDb || orgIds.length === 0) return;
  await withOwnerDb(async (db) => {
    for (const table of COMPANY_TABLES) {
      await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [orgIds]);
    }
  });
}
