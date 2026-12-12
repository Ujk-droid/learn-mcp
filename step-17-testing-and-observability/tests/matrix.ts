import type { ClientBase } from "pg";
import type { Problem } from "../scripts/lib/query-check";
import { CONNECTOR_ROLE } from "../scripts/lib/role-check";

/**
 * The DATA MATRIX (book lesson 19.12): act as one company (or none) against
 * every table, and report anything of another company's that shows up.
 *
 * Each check RETURNS its problems instead of asserting, so the same check
 * can run twice: against the real setup (it must find nothing) and against a
 * planted bug (it must find something). A check that can't fail proves nothing.
 *
 * Every probe runs inside a transaction that is ROLLED BACK, so the write
 * probes never leave a row behind, even when a planted bug lets them succeed.
 */

/** Every table that holds company rows and that the connector can reach. */
export const MATRIX_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
  "staging.flat_sales",
  "company_settings",
  // Step 08: policies and their passages (with embeddings).
  "policy_documents",
  "policy_passages",
  // Step 10: each company's playbook.
  "company_playbooks",
  // Step 12: order imports and their per-row results.
  "imports",
  "import_row_results",
  // Step 13: year-end report runs.
  "sales_reports",
  // Step 14: report tasks.
  "report_tasks",
  // Step 15: the events outbox.
  "event_outbox",
  // Step 16: the audit log.
  "audit_log",
] as const;

/** Runs `fn` acting as the connector, with `orgId` set for the transaction (or no company at all), then rolls back. */
export type Probe = <T>(orgId: string | null, fn: (db: ClientBase) => Promise<T>) => Promise<T>;

/** The real thing: a connector connection (the HYPERDRIVE binding), exactly as forTenant uses it. */
export function connectorProbe(db: ClientBase): Probe {
  return async (orgId, fn) => {
    await db.query("BEGIN");
    try {
      if (orgId !== null) await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await fn(db);
    } finally {
      await db.query("ROLLBACK");
    }
  };
}

/**
 * For planted bugs: an OWNER connection that is already inside a transaction
 * holding the planted change. Each probe becomes the connector (SET LOCAL
 * ROLE) inside a savepoint, and rolling back to the savepoint undoes the
 * role, the company and any write. The planted change itself is rolled back
 * by the caller (withPlantedBug).
 */
export function plantedProbe(owner: ClientBase): Probe {
  return async (orgId, fn) => {
    await owner.query("SAVEPOINT probe");
    try {
      await owner.query(`SET LOCAL ROLE ${CONNECTOR_ROLE}`);
      if (orgId !== null) await owner.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await fn(owner);
    } finally {
      await owner.query("ROLLBACK TO SAVEPOINT probe");
    }
  };
}

/**
 * Runs `test` with a bug planted by `plant` (SQL run as the owner), inside
 * ONE transaction that is always rolled back: the bug never reaches the
 * branch, and nothing is ever committed here. Only ever used against
 * step-11-dev (the owner string comes from .env.step-11-dev).
 */
export async function withPlantedBug<T>(owner: ClientBase, plant: string, test: (probe: Probe) => Promise<T>): Promise<T> {
  await owner.query("BEGIN");
  try {
    // Don't wait long for a table lock another test file holds.
    await owner.query("SET LOCAL lock_timeout = '10s'");
    await owner.query(plant);
    return await test(plantedProbe(owner));
  } finally {
    await owner.query("ROLLBACK");
  }
}

const problem = (rule: string, detail: string): Problem => ({ file: "data matrix", rule, detail });
const codeOf = (error: unknown) => (error as { code?: string }).code;

/** What one SQL statement did when it was expected to be refused. */
async function attempt(db: ClientBase, sql: string, params: unknown[]): Promise<{ refused: string | undefined; rowCount: number }> {
  try {
    const result = await db.query(sql, params);
    return { refused: undefined, rowCount: result.rowCount ?? 0 };
  } catch (error) {
    return { refused: codeOf(error) ?? "error", rowCount: 0 };
  }
}

/**
 * READS. With no company set, every table looks empty. With a company set,
 * every row visible belongs to it. The probe queries deliberately have NO
 * `WHERE org_id` clause: they test the database's lock (RLS) on its own.
 */
export async function checkReads(probe: Probe, companies: readonly string[]): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const table of MATRIX_TABLES) {
    const none = await probe(null, async (db) => Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n));
    if (none > 0) problems.push(problem("reads-without-company", `${table}: ${none} row(s) visible with NO company set`));

    for (const company of companies) {
      const foreign = await probe(company, async (db) =>
        Number((await db.query<{ n: string }>(`SELECT count(*) FILTER (WHERE org_id <> $1) AS n FROM ${table}`, [company])).rows[0]?.n),
      );
      if (foreign > 0) problems.push(problem("reads-other-company", `${table}: acting as ${company}, ${foreign} row(s) of other companies are visible`));
    }
  }
  return problems;
}

/** Row counts each company can see, per table (for the tests' sanity checks). */
export async function visibleCounts(probe: Probe, company: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of MATRIX_TABLES) {
    counts[table] = await probe(company, async (db) => Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n));
  }
  return counts;
}

/**
 * WRITES. Acting as company `actor`, try to write into company `victim`.
 * `victimCustomerId` is one of the victim's customer ids (read beforehand by the owner).
 */
export async function checkWrites(probe: Probe, actor: string, victim: string, victimCustomerId: string): Promise<Problem[]> {
  const problems: Problem[] = [];
  const expectRefused = async (what: string, sql: string, params: unknown[]) => {
    const result = await probe(actor, (db) => attempt(db, sql, params));
    if (!result.refused && result.rowCount > 0) problems.push(problem("writes-other-company", `${what}: allowed (${result.rowCount} row(s))`));
  };

  // WITH CHECK: a new row for another company is refused...
  await expectRefused("insert a category for another company", "INSERT INTO categories (org_id, name) VALUES ($1, 'matrix probe')", [victim]);
  // ...and so is moving one of your own rows to another company.
  await expectRefused("move own category to another company", "UPDATE categories SET org_id = $2 WHERE org_id = $1", [actor, victim]);
  // USING: another company's rows can't be found to change or delete.
  await expectRefused("update another company's customers", "UPDATE customers SET city = city WHERE org_id = $1", [victim]);
  await expectRefused("delete another company's order lines", "DELETE FROM order_items WHERE org_id = $1", [victim]);
  // The composite foreign key: your order can't point at their customer.
  await expectRefused(
    "an order pointing at another company's customer",
    "INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'MATRIX-PROBE', $2::bigint, CURRENT_DATE)",
    [actor, victimCustomerId],
  );

  // Step 08: a policy document can't be written for another company, and
  // another company's passages can't be found to delete.
  await expectRefused(
    "insert a policy document for another company",
    "INSERT INTO policy_documents (org_id, slug, title, embedding_model, updated_by) VALUES ($1, 'matrix-probe', 'probe', 'test-hash-v1', 'matrix')",
    [victim],
  );
  await expectRefused("delete another company's policy passages", "DELETE FROM policy_passages WHERE org_id = $1", [victim]);

  // Step 10: a playbook can't be written for another company, nor another
  // company's playbook changed (its rows can't even be found).
  await expectRefused(
    "insert a playbook for another company",
    "INSERT INTO company_playbooks (org_id, updated_by) VALUES ($1, 'matrix')",
    [victim],
  );
  await expectRefused("change another company's playbook", "UPDATE company_playbooks SET version = version + 1 WHERE org_id = $1", [victim]);

  // Step 12: an import can't be recorded for another company, another
  // company's import can't be stopped, and no result can be added to it.
  await expectRefused(
    "insert an import for another company",
    "INSERT INTO imports (org_id, import_id, started_by, total_rows, total_orders) VALUES ($1, gen_random_uuid(), 'matrix', 1, 1)",
    [victim],
  );
  await expectRefused("stop another company's import", "UPDATE imports SET status = 'refused', refused_reason = 'matrix' WHERE org_id = $1", [victim]);
  await expectRefused(
    "add a result to another company's import",
    `INSERT INTO import_row_results (org_id, import_id, row_number, ok, reason)
     SELECT $1, import_id, 1000, false, 'matrix' FROM imports WHERE org_id = $1`,
    [victim],
  );

  // Step 13: a report run can't be recorded for another company, and
  // another company's report can't be published.
  await expectRefused(
    "insert a report run for another company",
    "INSERT INTO sales_reports (org_id, run_id, started_by, year) VALUES ($1, gen_random_uuid(), 'matrix', 2026)",
    [victim],
  );
  await expectRefused("publish another company's report", "UPDATE sales_reports SET status = 'published' WHERE org_id = $1", [victim]);

  // Step 14: a task can't be recorded for another company, and another
  // company's task can't be cancelled or answered.
  await expectRefused(
    "insert a report task for another company",
    "INSERT INTO report_tasks (org_id, task_id, started_by, from_year, to_year) VALUES ($1, gen_random_uuid(), 'matrix', 2026, 2026)",
    [victim],
  );
  await expectRefused("cancel another company's task", "UPDATE report_tasks SET state = 'cancelled' WHERE org_id = $1", [victim]);

  // Step 15: an event can't be planted in another company's outbox (it would
  // be delivered to that company's subscribers), nor its events marked sent.
  await expectRefused(
    "insert an event for another company",
    "INSERT INTO event_outbox (org_id, name, dedupe_key, payload, actor_user_id, request_id) VALUES ($1, 'order.created', 'matrix', '{}'::jsonb, 'matrix', 'matrix')",
    [victim],
  );
  await expectRefused("mark another company's events published", "UPDATE event_outbox SET published_at = now() WHERE org_id = $1", [victim]);

  // Step 16: the audit log is append-only and per company: no planting rows
  // in another company's log, and no rewriting or deleting anyone's.
  await expectRefused(
    "write another company's audit log",
    "INSERT INTO audit_log (org_id, user_id, tool, outcome, duration_ms, request_id) VALUES ($1, 'matrix', 'list_orders', 'ok', 1, 'matrix')",
    [victim],
  );
  await expectRefused("rewrite the audit log", "UPDATE audit_log SET outcome = 'ok' WHERE org_id = $1", [actor]);
  await expectRefused("delete from the audit log", "DELETE FROM audit_log WHERE org_id = $1", [actor]);

  // TRUNCATE skips RLS entirely, so it must be refused outright.
  for (const table of ["categories", "policy_passages", "company_playbooks", "imports", "import_row_results", "sales_reports", "report_tasks", "event_outbox", "audit_log"]) {
    const truncate = await probe(actor, (db) => attempt(db, `TRUNCATE ${table} CASCADE`, []));
    if (!truncate.refused) problems.push(problem("truncate-allowed", `the connector could TRUNCATE ${table} (every company's rows)`));
  }
  return problems;
}

/**
 * ONE POOLED CONNECTION. Company A's transaction, then company B's, `rounds`
 * times on the same connection, and between transactions the connection
 * must see nothing. This is what Hyperdrive does: it hands the same
 * server connection to the next request.
 *
 * `connectionWide: true` plants bug 3 on purpose: it sets the company with
 * set_config(..., false), as code outside forTenant might, so the setting
 * survives COMMIT and the next query outside a transaction sees that company.
 */
export async function checkPooledConnection(
  db: ClientBase,
  companies: readonly [string, string],
  rounds: number,
  { connectionWide = false } = {},
): Promise<Problem[]> {
  const problems: Problem[] = [];
  try {
    for (let round = 0; round < rounds; round++) {
      for (const company of companies) {
        await db.query("BEGIN");
        await db.query("SELECT set_config('app.tenant_id', $1, $2)", [company, !connectionWide]);
        const foreign = Number((await db.query<{ n: string }>("SELECT count(*) FILTER (WHERE org_id <> $1) AS n FROM orders", [company])).rows[0]?.n);
        await db.query("COMMIT");
        if (foreign > 0) problems.push(problem("pooled-other-company", `round ${round}: ${company} saw ${foreign} other-company order(s)`));

        // Between transactions: the next request's first query, outside forTenant.
        const leftover = Number((await db.query<{ n: string }>("SELECT count(*) AS n FROM orders")).rows[0]?.n);
        if (leftover > 0) {
          problems.push(problem("pooled-leftover-company", `round ${round}: after ${company}'s COMMIT, a query with no company saw ${leftover} order(s)`));
        }
      }
      if (problems.length > 0) break; // one failing round is enough to report
    }
  } finally {
    // Leave the connection clean (it is closed right after anyway).
    await db.query("ROLLBACK").catch(() => {});
    await db.query("RESET app.tenant_id").catch(() => {});
  }
  return problems;
}
