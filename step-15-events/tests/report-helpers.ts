import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { APPROVAL_EVENT, SIZE_EVENT, type ReportParams } from "../src/reports/params";
import { withEnterpriseOwnerDb, withOwnerDb } from "./sales-helpers";

/**
 * Step 13 test helpers. A run is started DIRECTLY here (not through
 * start_sales_report) so the test knows its id in advance and can attach an
 * introspector BEFORE it starts: that is how a test fails a step on
 * purpose, skips retry delays, or forces the approval to time out.
 */

export type Who = { orgId: string; userId: string };

/** Records the run (as the owner, test setup) and starts the Workflow with an introspector attached. */
export async function startRun(
  who: Who,
  year: number,
  setup: (m: Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflowInstance>>["modify"]>[0]>[0]) => Promise<void> = async () => {},
  options: { enterprise?: boolean; toYear?: number; asksToConfirm?: boolean } = {},
) {
  const runId = crypto.randomUUID();
  const withDb = options.enterprise ? withEnterpriseOwnerDb : withOwnerDb;
  const toYear = options.toYear ?? year;
  // Both rows, as beginRun writes them (step 14: every run also has a report_tasks row).
  await withDb(async (db) => {
    await db.query("INSERT INTO sales_reports (org_id, run_id, started_by, year) VALUES ($1, $2, $3, $4)", [who.orgId, runId, who.userId, year]);
    await db.query("INSERT INTO report_tasks (org_id, task_id, started_by, from_year, to_year) VALUES ($1, $2, $3, $4, $5)", [
      who.orgId,
      runId,
      who.userId,
      year,
      toYear,
    ]);
  });
  const instance = await introspectWorkflowInstance(env.SALES_REPORTS, runId);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    await setup(m);
  });
  const params: ReportParams = {
    envelope: { orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() },
    runId,
    year,
    toYear,
    asksToConfirm: options.asksToConfirm ?? false,
  };
  await env.SALES_REPORTS.create({ id: runId, params });
  return { runId, instance };
}

/** Sends the approval event exactly as approve_report does after its admin check. */
export async function sendApproval(runId: string, approverUserId: string): Promise<void> {
  const instance = await env.SALES_REPORTS.get(runId);
  await instance.sendEvent({ type: APPROVAL_EVENT, payload: { approverUserId, requestId: crypto.randomUUID() } });
}

/** Step 14: sends the size answer exactly as tasks/update does after its checks. */
export async function sendSizeAnswer(runId: string, userId: string, confirm: boolean): Promise<void> {
  const instance = await env.SALES_REPORTS.get(runId);
  await instance.sendEvent({ type: SIZE_EVENT, payload: { userId, confirm } });
}

/** Step 14: a run's task row, straight from Neon (as the owner). */
export async function taskRow(orgId: string, runId: string) {
  return withOwnerDb(async (db) => {
    const { rows } = await db.query("SELECT state, status_message, input_key, reason, order_count FROM report_tasks WHERE org_id = $1 AND task_id = $2", [
      orgId,
      runId,
    ]);
    return rows[0] as { state: string; status_message: string | null; input_key: string | null; reason: string | null; order_count: number | null } | undefined;
  });
}

/** A run's row, straight from Neon (as the owner). */
export async function reportRow(orgId: string, runId: string, options: { enterprise?: boolean } = {}) {
  const withDb = options.enterprise ? withEnterpriseOwnerDb : withOwnerDb;
  return withDb(async (db) => {
    const { rows } = await db.query(
      "SELECT status, stage, reason, approved_by, report, published_at FROM sales_reports WHERE org_id = $1 AND run_id = $2",
      [orgId, runId],
    );
    return rows[0] as
      | { status: string; stage: string; reason: string | null; approved_by: string | null; report: { revenue: number; orders: number } | null; published_at: Date | null }
      | undefined;
  });
}

/** Adds `count` one-line orders (1 x Sourdough Flour at 25.00) on 2025-06-15 to a tiny-catalog company. */
export async function addManyOrders(orgId: string, count: number): Promise<void> {
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query(
      `INSERT INTO orders (org_id, order_ref, customer_id, order_date)
       SELECT $1, 'BULK-' || g, c.customer_id, DATE '2025-06-15'
         FROM generate_series(1, $2::int) AS g, customers c WHERE c.org_id = $1`,
      [orgId, count],
    );
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, o.order_id, p.product_id, 1, 25.00
         FROM orders o JOIN products p ON p.org_id = o.org_id
        WHERE o.org_id = $1 AND o.order_ref LIKE 'BULK-%'`,
      [orgId],
    );
    await db.query("COMMIT");
  });
}
