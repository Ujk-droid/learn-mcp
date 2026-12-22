import { forTenant, type TenantQuery } from "../db/client";
import { PLAN_STOPPED_REASON, planAllowsBackgroundWork } from "../tenant/plan";
import { loadAccess, tenantForService } from "../tenant/context";
import { recheckEnvelope } from "../tenant/envelope";
import type { Approval, ReportParams, SizeAnswer } from "./params";
import { aggregatePage, type PagePartial, type ReportLine, type SalesReport } from "./summary";

/**
 * Step 13: everything the report Workflow does in Neon, one function per
 * step. Each one is SAFE TO RUN TWICE, because Workflows retries a step that
 * throws, and a step can also run again if the Worker crashes after the work
 * but before its result was saved:
 *   - reading a page only reads (plus setting the stage, which is the same value again);
 *   - saving the report writes the same report again;
 *   - publishing and finishing only change a run that is still in the state
 *     they expect, so a second run of them changes nothing.
 * Every query goes through forTenant: the company is set for the
 * transaction and row-level security applies, on the shared or the dedicated database.
 *
 * Step 14: every run also has a report_tasks row, its record as an MCP
 * task (state, progress message, size question). Each step keeps that row
 * in step with sales_reports, in the SAME transaction.
 */

/** Orders per page. Small enough for one quick query, big enough for few steps. */
export const PAGE_SIZE = 200;

export type Refusal = { refused: string };

/** The starter's CURRENT access, from D1. Refused if they were removed since the run started. */
async function starterTenant(params: ReportParams) {
  const recheck = await recheckEnvelope(params.envelope);
  if (!recheck.ok) return { refused: "The user who started this report is no longer a member of the company." } satisfies Refusal;
  // Step 20: the company's CURRENT plan must still include reports.
  if (!(await planAllowsBackgroundWork(recheck.tenant))) return { refused: PLAN_STOPPED_REASON } satisfies Refusal;
  return recheck.tenant;
}

const SET_STAGE = `
  UPDATE sales_reports SET stage = $3, updated_at = now()
   WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`;
// The task's progress message, only while it is still working.
const SET_MESSAGE = `
  UPDATE report_tasks SET status_message = $3, updated_at = now()
   WHERE org_id = $1 AND task_id = $2::uuid AND state = 'working'`;

/** Sets the stage (sales_reports) and the task's progress message together. */
async function setProgress(query: TenantQuery, params: ReportParams, stage: string, message: string): Promise<void> {
  await query(SET_STAGE, [params.runId, stage]);
  await query(SET_MESSAGE, [params.runId, message]);
}

// The range's orders, one page at a time, by order id (keyset paging: no
// OFFSET, so a page costs the same however far into the range it is).
const RANGE = `order_date >= make_date($2::int, 1, 1) AND order_date < make_date($3::int + 1, 1, 1)`;
const PAGE_LINES = `
  SELECT o.order_id::text AS order_id,
         to_char(o.order_date, 'YYYY-MM') AS month,
         c.name AS customer,
         p.name AS product,
         i.quantity::int AS quantity,
         round(i.quantity * i.unit_price * 100)::bigint AS cents
    FROM (SELECT order_id, order_date, customer_id
            FROM orders
           WHERE org_id = $1 AND ${RANGE}
             AND order_id > $4::bigint
           ORDER BY order_id
           LIMIT $5) o
    JOIN order_items i ON i.org_id = $1 AND i.order_id = o.order_id
    JOIN customers c ON c.org_id = $1 AND c.customer_id = o.customer_id
    JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
   ORDER BY o.order_id`;
const PAGE_ORDER_IDS = `
  SELECT order_id::text AS order_id
    FROM orders
   WHERE org_id = $1 AND ${RANGE}
     AND order_id > $4::bigint
   ORDER BY order_id
   LIMIT $5`;
const COUNT_ORDERS = `SELECT count(*)::int AS orders FROM orders WHERE org_id = $1 AND ${RANGE}`;
const SET_ORDER_COUNT = `
  UPDATE report_tasks SET order_count = $3, updated_at = now()
   WHERE org_id = $1 AND task_id = $2::uuid`;

/** Step "check access": the starter is still a member of the company. */
export async function checkStarter(params: ReportParams): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tenant = await starterTenant(params);
  if ("refused" in tenant) return { ok: false, reason: tenant.refused };
  await forTenant(tenant, (tx) => setProgress(tx.query, params, "measuring", "Counting the orders to report on"));
  return { ok: true };
}

export type Size = { orders: number; pages: number };

/** Step "measure size" (step 14): how many orders the range covers, for the size question and "page N of M". */
export async function measureSize(params: ReportParams): Promise<Size | Refusal> {
  const tenant = await starterTenant(params);
  if ("refused" in tenant) return tenant;
  return forTenant(tenant, async (tx) => {
    const [row] = await tx.query<{ orders: number }>(COUNT_ORDERS, [params.year, params.toYear]);
    const orders = row?.orders ?? 0;
    await tx.query(SET_ORDER_COUNT, [params.runId, orders]);
    return { orders, pages: Math.max(1, Math.ceil(orders / PAGE_SIZE)) };
  });
}

const ASK = `
  UPDATE report_tasks
     SET state = 'input_required', input_key = $3, status_message = $4, updated_at = now()
   WHERE org_id = $1 AND task_id = $2::uuid AND state IN ('working', 'input_required')`;

/** Step "ask to confirm size" (step 14): the task now waits for the user's answer. */
export async function askToConfirm(params: ReportParams, key: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tenant = await starterTenant(params);
  if ("refused" in tenant) return { ok: false, reason: tenant.refused };
  await forTenant(tenant, async (tx) => {
    await tx.query(SET_STAGE, [params.runId, "waiting for size confirmation"]);
    await tx.query(ASK, [params.runId, key, "Waiting for you to confirm the report's size"]);
  });
  return { ok: true };
}

const RESUME = `
  UPDATE report_tasks SET state = 'working', input_key = NULL, status_message = $3, updated_at = now()
   WHERE org_id = $1 AND task_id = $2::uuid AND state = 'input_required'`;

export type ConfirmOutcome = { go: true } | { go: false; reason: string };

/**
 * Step "check confirmation" (step 14). AUTHORITY AT RUN TIME: the answer may
 * come hours after the question, and the user may have been removed from
 * the company meanwhile. So re-read their membership in D1 RIGHT NOW; if
 * it is gone, nothing more is read and the caller cancels the task.
 */
export async function checkConfirmation(params: ReportParams, answer: SizeAnswer): Promise<ConfirmOutcome> {
  if (answer.userId !== params.envelope.userId) {
    return { go: false, reason: "The size was confirmed by someone other than the user who started the report, so it was cancelled." };
  }
  const tenant = await starterTenant(params);
  if ("refused" in tenant) {
    return { go: false, reason: "The user who started this report was removed from the company while it waited for confirmation, so it was cancelled." };
  }
  if (!answer.confirm) return { go: false, reason: "You chose not to build this report." };
  await forTenant(tenant, async (tx) => {
    await tx.query(RESUME, [params.runId, "Confirmed; reading orders"]);
    await tx.query(SET_STAGE, [params.runId, "reading orders"]);
  });
  return { go: true };
}

/** Step "read orders page N": one page of the range's orders, aggregated. */
export async function readPage(params: ReportParams, afterOrderId: string, page: number, pages: number): Promise<PagePartial | Refusal> {
  const tenant = await starterTenant(params);
  if ("refused" in tenant) return tenant;
  return forTenant(tenant, async (tx) => {
    // "of M" is the measured count; orders added since may add a page, so never show N of fewer.
    await setProgress(tx.query, params, `reading orders (page ${page})`, `Reading orders (page ${page} of ${Math.max(page, pages)})`);
    const range = [params.year, params.toYear, afterOrderId, PAGE_SIZE];
    const ids = (await tx.query<{ order_id: string }>(PAGE_ORDER_IDS, range)).map((r) => r.order_id);
    const rows = await tx.query<{ order_id: string; month: string; customer: string; product: string; quantity: number; cents: string }>(
      PAGE_LINES,
      range,
    );
    const lines: ReportLine[] = rows.map((r) => ({
      orderId: r.order_id,
      month: r.month,
      customer: r.customer,
      product: r.product,
      quantity: r.quantity,
      cents: Number(r.cents), // bigint arrives as text; a line's cents fit in a JS number
    }));
    return aggregatePage(lines, ids, PAGE_SIZE);
  });
}

const SAVE_REPORT = `
  UPDATE sales_reports
     SET report = $3::jsonb, status = 'awaiting_approval', stage = 'waiting for approval', updated_at = now()
   WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_approval')`;
// The task is done once the report is saved: the report is its result.
// Approval and publishing carry on as a business step (approve_report).
const COMPLETE_TASK = `
  UPDATE report_tasks
     SET state = 'completed', input_key = NULL, status_message = 'The report is ready and waits for a company admin to approve it', updated_at = now()
   WHERE org_id = $1 AND task_id = $2::uuid AND state = 'working'`;

/** Step "save report": stores the finished report, marks the run as waiting for approval and the task completed. */
export async function saveReport(params: ReportParams, report: SalesReport): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tenant = await starterTenant(params);
  if ("refused" in tenant) return { ok: false, reason: tenant.refused };
  await forTenant(tenant, async (tx) => {
    await tx.query(SAVE_REPORT, [params.runId, JSON.stringify(report)]);
    await tx.query(COMPLETE_TASK, [params.runId]);
  });
  return { ok: true };
}

const PUBLISH = `
  UPDATE sales_reports
     SET status = 'published', stage = 'published', approved_by = $3, published_at = now(), updated_at = now()
   WHERE org_id = $1 AND run_id = $2::uuid AND status = 'awaiting_approval'`;
const CURRENT_STATUS = `SELECT status FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid`;

export type PublishOutcome = { status: "published" } | { status: "refused"; reason: string };

/**
 * Step "publish". AUTHORITY AT RUN TIME: the approval may have been sent
 * minutes or days ago, so re-read RIGHT NOW, in D1, that the approver is
 * still an admin of this company and the starter is still a member. If
 * either right is gone, nothing is published; the caller ends the run as refused.
 */
export async function publish(params: ReportParams, approval: Approval): Promise<PublishOutcome> {
  const { orgId } = params.envelope;
  const approver = await loadAccess(approval.approverUserId, orgId);
  if (!approver.ok) return { status: "refused", reason: "The admin who approved this report is no longer a member of the company, so it was not published." };
  if (approver.access.role !== "admin") {
    return { status: "refused", reason: "The person who approved this report is no longer a company admin, so it was not published." };
  }
  const starter = await loadAccess(params.envelope.userId, orgId);
  if (!starter.ok) return { status: "refused", reason: "The user who started this report is no longer a member of the company, so it was not published." };

  // Published by the approver, in their CURRENT context (tier and all).
  const tenant = { orgId, userId: approval.approverUserId, ...approver.access };
  return forTenant(tenant, async (tx) => {
    await tx.query(PUBLISH, [params.runId, approval.approverUserId]);
    const [row] = await tx.query<{ status: string }>(CURRENT_STATUS, [params.runId]);
    // A retry after a crash finds it already published: the same outcome, nothing written twice.
    return row?.status === "published" ? { status: "published" } : { status: "refused", reason: "The report was no longer waiting for approval." };
  });
}

const FINISH = `
  UPDATE sales_reports SET status = $3, reason = $4, stage = $5, updated_at = now()
   WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_approval')`;
// The task's matching end, only if it hasn't ended already (a report saved
// before a refusal or an expiry stays a completed task: its result is the report).
// A refusal before the report is a completed task with an error result
// (Tasks: "failed" is only for protocol errors); a step that kept failing is "failed".
const FINISH_TASK = `
  UPDATE report_tasks SET state = $3, reason = $4, input_key = NULL, status_message = $5, updated_at = now()
   WHERE org_id = $1 AND task_id = $2::uuid AND state IN ('working', 'input_required')`;

const TASK_END: Record<"refused" | "failed" | "expired", { state: "completed" | "failed"; message: string }> = {
  refused: { state: "completed", message: "The report was refused" },
  failed: { state: "failed", message: "The report job failed" },
  expired: { state: "completed", message: "The report expired" },
};

/**
 * Ends a run as refused, failed or expired, with a reason for the user.
 * Bookkeeping with no person behind it (the starter may be gone), so it
 * runs under the service identity, and only ever touches this one run's rows.
 */
export async function finishRun(params: ReportParams, status: "refused" | "failed" | "expired", reason: string): Promise<void> {
  const service = await tenantForService(params.envelope.orgId);
  if (!service) return;
  const why = reason.slice(0, 300);
  await forTenant(service, async (tx) => {
    await tx.query(FINISH, [params.runId, status, why, status]);
    await tx.query(FINISH_TASK, [params.runId, TASK_END[status].state, why, TASK_END[status].message]);
  });
  // The audit line: which company, which run, what happened, and who acted.
  const { orgId } = params.envelope;
  const { runId } = params;
  console.log("Report run ended", { orgId, runId, status, actor: service.userId });
}

// A cancelled run: sales_reports has no "cancelled" status (step 13's table
// is shared and not changed), so its stage says so and report_tasks.state
// is the record. get_report_status reads both.
const CANCEL_STAGE = `
  UPDATE sales_reports SET stage = 'cancelled', updated_at = now()
   WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`;
const CANCEL_TASK = `
  UPDATE report_tasks SET state = 'cancelled', reason = $3, input_key = NULL, status_message = 'Cancelled', updated_at = now()
   WHERE org_id = $1 AND task_id = $2::uuid AND state IN ('working', 'input_required')`;

/**
 * Cancels a run that hasn't finished, with a reason. Used by the Workflow
 * (size declined, unanswered, or the user removed) under the service
 * identity, and by tasks/cancel and cancel_sales_report in the caller's own
 * context. Returns whether THIS call cancelled it (false: it had already ended).
 */
export async function cancelRun(
  tenant: Parameters<typeof forTenant>[0],
  runId: string,
  reason: string,
): Promise<boolean> {
  return forTenant(tenant, async (tx) => {
    const cancelled = await tx.query<{ task_id: string }>(`${CANCEL_TASK} RETURNING task_id`, [runId, reason.slice(0, 300)]);
    if (cancelled.length === 0) return false;
    await tx.query(CANCEL_STAGE, [runId]);
    return true;
  });
}

/** The Workflow's own cancellations, under the service identity. */
export async function cancelRunAsService(params: ReportParams, reason: string): Promise<void> {
  const service = await tenantForService(params.envelope.orgId);
  if (!service) return;
  await cancelRun(service, params.runId, reason);
  const { orgId } = params.envelope;
  const { runId } = params;
  console.log("Report run cancelled", { orgId, runId, actor: service.userId });
}
