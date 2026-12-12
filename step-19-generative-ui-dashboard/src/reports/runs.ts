import { env } from "cloudflare:workers";
import { inSpan } from "../observability/trace";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { envelopeFor } from "../tenant/envelope";
import { SIZE_EVENT, type ReportParams, type SizeAnswer } from "./params";
import { cancelRun } from "./store";
import type { SalesReport } from "./summary";

/**
 * Step 14: one report run, as the tools (step 13's fallback tools and
 * generate_sales_report) and the Tasks methods (src/tasks/) see it.
 *
 * A run has two rows with the same id, written together: sales_reports
 * (the report, its stage and approval, from step 13) and report_tasks (its
 * record as an MCP task). A run is ALWAYS looked up in Neon first, under
 * row-level security, so another company's id is "not found", exactly like
 * a made-up one, before the Workflow instance is touched.
 */

const INSERT_RUN = `INSERT INTO sales_reports (org_id, run_id, started_by, year) VALUES ($1, $2::uuid, $3, $4)`;
const INSERT_TASK = `
  INSERT INTO report_tasks (org_id, task_id, started_by, from_year, to_year, status_message)
  VALUES ($1, $2::uuid, $3, $4, $5, 'Starting')`;
const FAIL_RUN = `
  UPDATE sales_reports SET status = 'failed', stage = 'failed', reason = $3, updated_at = now()
   WHERE org_id = $1 AND run_id = $2::uuid`;
const FAIL_TASK = `
  UPDATE report_tasks SET state = 'failed', reason = $3, status_message = 'The report job could not start', updated_at = now()
   WHERE org_id = $1 AND task_id = $2::uuid`;
const FIND_RUN = `
  SELECT s.status, s.stage, s.year, s.report, s.reason, s.started_by,
         to_char(s.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         to_char(s.published_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at,
         to_char(greatest(s.updated_at, t.updated_at), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
         coalesce(t.to_year, s.year) AS to_year,
         t.order_count, coalesce(t.state, 'working') AS task_state, t.status_message, t.input_key,
         t.reason AS task_reason
    FROM sales_reports s
    LEFT JOIN report_tasks t ON t.org_id = $1 AND t.task_id = s.run_id
   WHERE s.org_id = $1 AND s.run_id = $2::uuid`;

export type TaskState = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface RunRow {
  status: "running" | "awaiting_approval" | "published" | "refused" | "failed" | "expired";
  stage: string;
  year: number;
  to_year: number;
  report: SalesReport | null;
  reason: string | null;
  started_by: string;
  started_at: string;
  published_at: string | null;
  updated_at: string;
  order_count: number | null;
  task_state: TaskState;
  status_message: string | null;
  input_key: string | null;
  task_reason: string | null;
}

/** The run, read under the caller's row-level security; undefined for another company's id or a made-up one. */
export async function findRun(tenant: TenantContext, runId: string): Promise<RunRow | undefined> {
  return forTenant(tenant, async (tx) => (await tx.query<RunRow & Record<string, unknown>>(FIND_RUN, [runId]))[0], { readOnly: true });
}

/** The Workflow instance's own status, or null if it can't be read. Never throws. */
export async function instanceStatus(runId: string): Promise<string | null> {
  try {
    return await inSpan("workflow.status", { "workflow.name": "sales-report" }, async () => (await (await env.SALES_REPORTS.get(runId)).status()).status);
  } catch {
    return null;
  }
}

export type Started = { ok: true; runId: string } | { ok: false; message: string };

/**
 * Records a run (both rows, one transaction) and starts its Workflow
 * instance with the same id. The rows are written BEFORE the instance is
 * created and before any answer is sent, so a status check or tasks/get
 * finds the run at once (Tasks: a task must exist before its handle is returned).
 */
export async function beginRun(tenant: TenantContext, range: { year: number; toYear: number; asksToConfirm: boolean }): Promise<Started> {
  // crypto.randomUUID(): 122 random bits, so a run id (a task handle) can't be guessed.
  const runId = crypto.randomUUID();
  await forTenant(tenant, async (tx) => {
    await tx.query(INSERT_RUN, [runId, tenant.userId, range.year]);
    await tx.query(INSERT_TASK, [runId, tenant.userId, range.year, range.toYear]);
  });
  // The tenant envelope, from the VERIFIED context: never from input.
  const params: ReportParams = { envelope: envelopeFor(tenant), runId, ...range };
  try {
    await inSpan("workflow.create", { "workflow.name": "sales-report" }, () => env.SALES_REPORTS.create({ id: runId, params }));
  } catch (error) {
    console.error("Starting the report Workflow failed", { orgId: tenant.orgId, runId, code: (error as Error)?.name ?? "unknown" });
    const reason = "The report job couldn't be started. Try again in a moment.";
    await forTenant(tenant, async (tx) => {
      await tx.query(FAIL_RUN, [runId, reason]);
      await tx.query(FAIL_TASK, [runId, reason]);
    }).catch(() => {});
    return { ok: false, message: "The report job couldn't be started. Nothing was built. Try again in a moment." };
  }
  return { ok: true, runId };
}

export type Outcome = { ok: true; changed: boolean } | { ok: false; notFound?: true; message: string };

const isOpen = (row: RunRow) => row.task_state === "working" || row.task_state === "input_required";

/**
 * Cancels a run (tasks/cancel and cancel_sales_report). The user who
 * started it or a company admin may cancel; anyone else in the company is
 * refused, and another company's id is "not found". A run that has already
 * ended is left as it is (Tasks: cancelling is a request, not a guarantee).
 * Cancelling TERMINATES the Workflow instance, so no further step runs.
 */
export async function cancelForCaller(tenant: TenantContext, runId: string): Promise<Outcome> {
  const row = await findRun(tenant, runId);
  if (!row) return { ok: false, notFound: true, message: "Task not found" };
  const isStarter = row.started_by === tenant.userId;
  if (!isStarter && tenant.role !== "admin") {
    return { ok: false, message: "Only the user who started this report or a company admin can cancel it." };
  }
  if (!isOpen(row)) return { ok: true, changed: false };
  try {
    await inSpan("workflow.terminate", { "workflow.name": "sales-report" }, async () => (await env.SALES_REPORTS.get(runId)).terminate());
  } catch (error) {
    // Already finished (or never started): there is nothing left to stop.
    console.warn("Terminating a report run found nothing to stop", { orgId: tenant.orgId, runId, code: (error as Error)?.name ?? "unknown" });
  }
  const changed = await cancelRun(tenant, runId, isStarter ? "Cancelled by the user who started it." : "Cancelled by a company admin.");
  return { ok: true, changed };
}

/**
 * Delivers the answer to the size question (tasks/update). Only the user
 * who started the report may answer, only while it is waiting, and only for
 * the question it asked; the run itself re-checks that user's membership
 * when the answer arrives.
 */
export async function answerSize(tenant: TenantContext, runId: string, key: string, confirm: boolean): Promise<Outcome> {
  const row = await findRun(tenant, runId);
  if (!row) return { ok: false, notFound: true, message: "Task not found" };
  if (row.started_by !== tenant.userId) {
    return { ok: false, message: "Only the user who started this report can answer its questions." };
  }
  // Tasks: answers to a key that isn't outstanding are ignored, not errors.
  if (row.task_state !== "input_required" || row.input_key !== key) return { ok: true, changed: false };
  const answer: SizeAnswer = { userId: tenant.userId, confirm };
  await inSpan("workflow.send_event", { "workflow.name": "sales-report", "workflow.event": SIZE_EVENT }, async () =>
    (await env.SALES_REPORTS.get(runId)).sendEvent({ type: SIZE_EVENT, payload: answer }),
  );
  return { ok: true, changed: true };
}

// ---------------------------------------------------------------------------
// How a run is described to the model: get_report_status's output, and the
// result of a completed task.

export const summarySchema = z.object({
  revenue: z.number(),
  orders: z.number().int(),
  units: z.number().int(),
  best_month: z.object({ month: z.string().describe("YYYY-MM"), revenue: z.number() }).nullable(),
  top_products: z.array(z.object({ name: z.string(), units: z.number().int(), revenue: z.number() })),
  top_customers: z.array(z.object({ name: z.string(), orders: z.number().int(), revenue: z.number() })),
});

export const statusOutput = z.object({
  run_id: z.string(),
  year: z.number().int().describe("The first year the report covers."),
  to_year: z.number().int().describe("The last year it covers (the same as year for one year)."),
  state: z
    .enum(["running", "awaiting_confirmation", "awaiting_approval", "published", "refused", "failed", "expired", "cancelled"])
    .describe(
      "running: steps are working. awaiting_confirmation: a report of more than a year waits for its starter to confirm the size. " +
        "awaiting_approval: the report is ready and waits for a company admin. published, refused, failed, expired, cancelled: finished.",
    ),
  stage: z.string().describe("The step the run is on, e.g. 'reading orders (page 2)'."),
  message: z.string().nullable().describe("A progress message for the user, e.g. 'Reading orders (page 2 of 3)'."),
  progress: z
    .object({ page: z.number().int(), pages: z.number().int() })
    .nullable()
    .describe("While reading orders: the page being read and the measured number of pages."),
  order_count: z.number().int().nullable().describe("How many orders the report covers, once measured."),
  reason: z.string().nullable().describe("Why it was refused, failed, expired or cancelled."),
  summary: summarySchema.nullable().describe("Once the report is saved: revenue, orders, best month, top 3 products and customers."),
  started_at: z.string(),
  published_at: z.string().nullable(),
});
export type Status = z.infer<typeof statusOutput>;

function shortSummary(report: SalesReport): z.infer<typeof summarySchema> {
  return {
    revenue: report.revenue,
    orders: report.orders,
    units: report.units,
    best_month: report.best_month,
    top_products: report.top_products.slice(0, 3),
    top_customers: report.top_customers.slice(0, 3),
  };
}

/** The run's status for the model: Neon's two rows, corrected by the instance's own state. */
export function statusOf(runId: string, row: RunRow, instance: string | null): Status {
  let state: Status["state"] = row.status;
  let reason = row.reason;
  if (row.task_state === "cancelled") {
    state = "cancelled";
    reason = row.task_reason;
  } else if (row.task_state === "input_required" && row.status === "running") {
    state = "awaiting_confirmation";
  }
  // The rows say it is going, but the instance itself stopped (terminated
  // from the dashboard, or broken before it could record it).
  if ((state === "running" || state === "awaiting_confirmation" || state === "awaiting_approval") && (instance === "errored" || instance === "terminated")) {
    state = "failed";
    reason = "The report job stopped before finishing. Start a new report.";
  }
  const page = /page (\d+)/.exec(row.stage);
  const pages = row.order_count === null ? null : Math.max(1, Math.ceil(row.order_count / 200));
  return {
    run_id: runId,
    year: row.year,
    to_year: row.to_year,
    state,
    stage: row.stage,
    message: row.status_message,
    progress: state === "running" && page && pages ? { page: Number(page[1]), pages: Math.max(pages, Number(page[1])) } : null,
    order_count: row.order_count,
    reason,
    summary: row.report ? shortSummary(row.report) : null,
    started_at: row.started_at,
    published_at: row.published_at,
  };
}

const years = (s: Pick<Status, "year" | "to_year">) => (s.to_year > s.year ? `${s.year} to ${s.to_year}` : `${s.year}`);

/** The same status in words, for the model and the user. */
export function statusText(s: Status): string {
  const name = `The ${years(s)} report (run ${s.run_id})`;
  const head: Record<Status["state"], string> = {
    running: `${name} is running: ${s.message ?? s.stage}. Check again in a few seconds.`,
    awaiting_confirmation: `${name} covers ${s.order_count ?? "many"} orders and waits for the user who started it to confirm the size.`,
    awaiting_approval: `${name} is ready and waiting for a company admin to approve it with approve_report.`,
    published: `${name} is published${s.published_at ? ` (${s.published_at})` : ""}.`,
    refused: `${name} was not published: ${s.reason ?? "refused"}`,
    failed: `${name} failed: ${s.reason ?? "a step kept failing"}`,
    expired: `${name} expired: ${s.reason ?? "nobody approved it in time"}`,
    cancelled: `${name} was cancelled: ${s.reason ?? "cancelled"}`,
  };
  if (!s.summary) return head[s.state];
  const m = s.summary;
  return (
    `${head[s.state]}\nRevenue ${m.revenue} from ${m.orders} orders (${m.units} units).` +
    (m.best_month ? ` Best month: ${m.best_month.month} (${m.best_month.revenue}).` : "") +
    (m.top_products.length ? `\nTop products: ${m.top_products.map((p) => `${p.name} (${p.revenue})`).join(", ")}.` : "") +
    (m.top_customers.length ? `\nTop customers: ${m.top_customers.map((c) => `${c.name} (${c.revenue})`).join(", ")}.` : "")
  );
}
