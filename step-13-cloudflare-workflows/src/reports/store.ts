import { forTenant } from "../db/client";
import { loadAccess, tenantForService } from "../tenant/context";
import { recheckEnvelope } from "../tenant/envelope";
import type { Approval, ReportParams } from "./params";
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
 */

/** Orders per page. Small enough for one quick query, big enough for few steps. */
export const PAGE_SIZE = 200;

export type Refusal = { refused: string };

/** The starter's CURRENT access, from D1. Refused if they were removed since the run started. */
async function starterTenant(params: ReportParams) {
  const recheck = await recheckEnvelope(params.envelope);
  if (!recheck.ok) return { refused: "The user who started this report is no longer a member of the company." } satisfies Refusal;
  return recheck.tenant;
}

const SET_STAGE = `
  UPDATE sales_reports SET stage = $3, updated_at = now()
   WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`;
// The year's orders, one page at a time, by order id (keyset paging: no OFFSET,
// so a page costs the same however far into the year it is).
const PAGE_LINES = `
  SELECT o.order_id::text AS order_id,
         extract(month FROM o.order_date)::int AS month,
         c.name AS customer,
         p.name AS product,
         i.quantity::int AS quantity,
         round(i.quantity * i.unit_price * 100)::bigint AS cents
    FROM (SELECT order_id, order_date, customer_id
            FROM orders
           WHERE org_id = $1
             AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($2::int + 1, 1, 1)
             AND order_id > $3::bigint
           ORDER BY order_id
           LIMIT $4) o
    JOIN order_items i ON i.org_id = $1 AND i.order_id = o.order_id
    JOIN customers c ON c.org_id = $1 AND c.customer_id = o.customer_id
    JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
   ORDER BY o.order_id`;
const PAGE_ORDER_IDS = `
  SELECT order_id::text AS order_id
    FROM orders
   WHERE org_id = $1
     AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($2::int + 1, 1, 1)
     AND order_id > $3::bigint
   ORDER BY order_id
   LIMIT $4`;

/** Step "check access": the starter is still a member of the company. */
export async function checkStarter(params: ReportParams): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tenant = await starterTenant(params);
  if ("refused" in tenant) return { ok: false, reason: tenant.refused };
  await forTenant(tenant, (tx) => tx.query(SET_STAGE, [params.runId, "reading orders"]));
  return { ok: true };
}

/** Step "read orders page N": one page of the year's orders, aggregated. */
export async function readPage(params: ReportParams, afterOrderId: string, page: number): Promise<PagePartial | Refusal> {
  const tenant = await starterTenant(params);
  if ("refused" in tenant) return tenant;
  return forTenant(tenant, async (tx) => {
    await tx.query(SET_STAGE, [params.runId, `reading orders (page ${page})`]);
    const ids = (await tx.query<{ order_id: string }>(PAGE_ORDER_IDS, [params.year, afterOrderId, PAGE_SIZE])).map((r) => r.order_id);
    const rows = await tx.query<{ order_id: string; month: number; customer: string; product: string; quantity: number; cents: string }>(
      PAGE_LINES,
      [params.year, afterOrderId, PAGE_SIZE],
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

/** Step "save report": stores the finished report and marks the run as waiting for approval. */
export async function saveReport(params: ReportParams, report: SalesReport): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tenant = await starterTenant(params);
  if ("refused" in tenant) return { ok: false, reason: tenant.refused };
  await forTenant(tenant, (tx) => tx.query(SAVE_REPORT, [params.runId, JSON.stringify(report)]));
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

/**
 * Ends a run as refused, failed or expired, with a reason for the user.
 * Bookkeeping with no person behind it (the starter may be gone), so it
 * runs under the service identity, and only ever touches this one run's row.
 */
export async function finishRun(params: ReportParams, status: "refused" | "failed" | "expired", reason: string): Promise<void> {
  const service = await tenantForService(params.envelope.orgId);
  if (!service) return;
  await forTenant(service, (tx) => tx.query(FINISH, [params.runId, status, reason.slice(0, 300), status]));
  // The audit line: which company, which run, what happened, and who acted.
  const { orgId } = params.envelope;
  const { runId } = params;
  console.log("Report run ended", { orgId, runId, status, actor: service.userId });
}
