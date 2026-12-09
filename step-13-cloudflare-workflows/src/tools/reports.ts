import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { APPROVAL_EVENT, type Approval, type ReportParams } from "../reports/params";
import type { SalesReport } from "../reports/summary";
import { limitWrites } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { envelopeFor } from "../tenant/envelope";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";

/**
 * Step 13: the tools that drive the report Workflow (src/reports/workflow.ts).
 *
 *   start_sales_report   records the run in Neon, starts a Workflow instance
 *                        with the same id, and answers at once with that id
 *   get_report_status    the run's state, current step and, once saved, a summary
 *   approve_report       an admin's approval: sends the event the run waits for
 *
 * A run is looked up in Neon FIRST, under row-level security, so another
 * company's run id is "not found" (the same as a made-up one) before the
 * Workflow is ever touched. No tool takes a company or a user.
 */

const INSERT_RUN = `INSERT INTO sales_reports (org_id, run_id, started_by, year) VALUES ($1, $2::uuid, $3, $4)`;
const FAIL_RUN = `
  UPDATE sales_reports SET status = 'failed', stage = 'failed', reason = $3, updated_at = now()
   WHERE org_id = $1 AND run_id = $2::uuid`;
const FIND_RUN = `
  SELECT status, stage, year, report, reason, approved_by,
         to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         to_char(published_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
    FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid`;

interface RunRow {
  status: "running" | "awaiting_approval" | "published" | "refused" | "failed" | "expired";
  stage: string;
  year: number;
  report: SalesReport | null;
  reason: string | null;
  approved_by: string | null;
  started_at: string;
  published_at: string | null;
}

const thisYear = () => new Date().getUTCFullYear();

const startInput = z.strictObject({
  year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, e.g. 2026. Not in the future."),
});
const runIdInput = z.strictObject({
  run_id: z.uuid().describe("The run_id start_sales_report returned."),
});

const summarySchema = z.object({
  revenue: z.number(),
  orders: z.number().int(),
  units: z.number().int(),
  best_month: z.object({ month: z.number().int(), revenue: z.number() }).nullable(),
  top_products: z.array(z.object({ name: z.string(), units: z.number().int(), revenue: z.number() })),
  top_customers: z.array(z.object({ name: z.string(), orders: z.number().int(), revenue: z.number() })),
});
const statusOutput = z.object({
  run_id: z.string(),
  year: z.number().int(),
  state: z
    .enum(["running", "awaiting_approval", "published", "refused", "failed", "expired"])
    .describe("running: steps are working. awaiting_approval: the report is ready and waits for a company admin. published, refused, failed, expired: finished."),
  stage: z.string().describe("The step the run is on, e.g. 'reading orders (page 2)'."),
  reason: z.string().nullable().describe("Why it was refused, failed or expired."),
  summary: summarySchema.nullable().describe("Once the report is saved: revenue, orders, best month, top 3 products and customers."),
  started_at: z.string(),
  published_at: z.string().nullable(),
});
type Status = z.infer<typeof statusOutput>;

export function registerReportTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Starts building the year-end sales report for one calendar year of the signed-in user's company, as a background job that can take minutes. " +
        "Returns a run_id straight away, BEFORE the report is ready. Then call get_report_status with that run_id to follow it; " +
        "when it says awaiting_approval, a company admin must approve it with approve_report before it is published. " +
        "For a quick total right now, use get_sales_summary instead.",
      inputSchema: plainSchema(startInput),
      outputSchema: plainSchema(z.object({ run_id: z.string(), year: z.number().int(), state: z.literal("running") })),
      // Starts work and writes a row: not read-only. Adds a report, changes
      // nothing else: not destructive. A second call starts a second run.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      if (year > thisYear()) return toolError(`${year} is in the future. Choose ${thisYear()} or an earlier year.`);
      const limited = await limitWrites(tenant);
      if (limited) return limited;

      const runId = crypto.randomUUID();
      try {
        await forTenant(tenant, (tx) => tx.query(INSERT_RUN, [runId, tenant.userId, year]));
      } catch (error) {
        return databaseToolError(error);
      }
      // The tenant envelope, from the VERIFIED context: never from input.
      const params: ReportParams = { envelope: envelopeFor(tenant), runId, year };
      try {
        await env.SALES_REPORTS.create({ id: runId, params });
      } catch (error) {
        console.error("Starting the report Workflow failed", { orgId: tenant.orgId, runId, code: (error as Error)?.name ?? "unknown" });
        await forTenant(tenant, (tx) => tx.query(FAIL_RUN, [runId, "The report job couldn't be started. Try again in a moment."])).catch(() => {});
        return toolError("The report job couldn't be started. Nothing was built. Try again in a moment.");
      }
      return {
        content: [
          {
            type: "text",
            text:
              `Started the ${year} sales report: run ${runId}. It runs in the background and can take a few minutes. ` +
              "Call get_report_status with this run_id to follow it.",
          },
        ],
        structuredContent: { run_id: runId, year, state: "running" as const },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Shows a year-end sales report run of the signed-in user's company: its state, the step it is on, why it ended if it did, and once the report is " +
        "saved a short summary (revenue, orders, best month, top products and customers). Call it again while state is running; wait a few seconds between calls.",
      inputSchema: plainSchema(runIdInput),
      outputSchema: plainSchema(statusOutput),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      let row: RunRow | undefined;
      try {
        row = await forTenant(tenant, async (tx) => (await tx.query<RunRow & Record<string, unknown>>(FIND_RUN, [run_id]))[0], { readOnly: true });
      } catch (error) {
        return databaseToolError(error);
      }
      if (!row) return notFound(run_id);

      const status: Status = {
        run_id,
        year: row.year,
        state: row.status,
        stage: row.stage,
        reason: row.reason,
        summary: row.report ? shortSummary(row.report) : null,
        started_at: row.started_at,
        published_at: row.published_at,
      };
      // The row says running, but the instance itself may have stopped
      // (terminated from the dashboard, or broken before it could record it).
      if (row.status === "running" || row.status === "awaiting_approval") {
        const instanceState = await instanceStatus(run_id);
        if (instanceState === "errored" || instanceState === "terminated") {
          status.state = "failed";
          status.reason = "The report job stopped before finishing. Start a new report.";
        }
      }
      return { content: [{ type: "text", text: statusText(status) }], structuredContent: status };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approves a saved year-end sales report of the signed-in user's company so it gets published. Company admins only, and only when " +
        "get_report_status says awaiting_approval. Show the user the report summary and get their clear go-ahead before calling it. " +
        "Publishing happens in the background a moment later; check get_report_status afterwards.",
      inputSchema: plainSchema(runIdInput),
      outputSchema: plainSchema(z.object({ run_id: z.string(), state: z.literal("approval_sent") })),
      // Changes a report's state to published: not read-only, not
      // destructive (nothing is removed). A second call is refused, not repeated.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ run_id }) => {
      if (tenant.role !== "admin") {
        return toolError(
          `Forbidden: only company admins can approve reports, and your role is "${tenant.role}". Ask an admin of your company to approve it.`,
        );
      }
      const limited = await limitWrites(tenant);
      if (limited) return limited;

      let row: RunRow | undefined;
      try {
        row = await forTenant(tenant, async (tx) => (await tx.query<RunRow & Record<string, unknown>>(FIND_RUN, [run_id]))[0], { readOnly: true });
      } catch (error) {
        return databaseToolError(error);
      }
      if (!row) return notFound(run_id);
      if (row.status !== "awaiting_approval") {
        return toolError(
          row.status === "running"
            ? "This report isn't ready yet. Check get_report_status until it says awaiting_approval, then approve it."
            : `This report can't be approved: it is ${row.status.replace("_", " ")}. Start a new report if one is needed.`,
        );
      }

      // The approver is the VERIFIED caller, never input. The publish step
      // re-checks their CURRENT role before anything is published.
      const approval: Approval = { approverUserId: tenant.userId, requestId: tenant.requestId };
      try {
        await env.SALES_REPORTS.get(run_id).then((instance) => instance.sendEvent({ type: APPROVAL_EVENT, payload: approval }));
      } catch (error) {
        console.error("Sending the approval failed", { orgId: tenant.orgId, runId: run_id, code: (error as Error)?.name ?? "unknown" });
        return toolError("The approval couldn't be delivered to the report job. Check get_report_status; if it is still awaiting approval, try again.");
      }
      return {
        content: [{ type: "text", text: `Approved report run ${run_id}. It is published in the background in a moment; check get_report_status to confirm.` }],
        structuredContent: { run_id, state: "approval_sent" as const },
      };
    },
  );
}

/** The same answer for a made-up id and another company's. */
function notFound(runId: string) {
  return toolError(`No report run ${runId} in your company. Check the run_id that start_sales_report returned.`);
}

/** The Workflow instance's own state, or null if it can't be read. Never throws. */
async function instanceStatus(runId: string): Promise<string | null> {
  try {
    const instance = await env.SALES_REPORTS.get(runId);
    return (await instance.status()).status;
  } catch {
    return null;
  }
}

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

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function statusText(s: Status): string {
  const head: Record<Status["state"], string> = {
    running: `The ${s.year} report (run ${s.run_id}) is running: ${s.stage}. Check again in a few seconds.`,
    awaiting_approval: `The ${s.year} report (run ${s.run_id}) is ready and waiting for a company admin to approve it with approve_report.`,
    published: `The ${s.year} report (run ${s.run_id}) is published${s.published_at ? ` (${s.published_at})` : ""}.`,
    refused: `The ${s.year} report (run ${s.run_id}) was not published: ${s.reason ?? "refused"}`,
    failed: `The ${s.year} report (run ${s.run_id}) failed: ${s.reason ?? "a step kept failing"}`,
    expired: `The ${s.year} report (run ${s.run_id}) expired: ${s.reason ?? "nobody approved it in time"}`,
  };
  if (!s.summary) return head[s.state];
  const m = s.summary;
  return (
    `${head[s.state]}\nRevenue ${m.revenue} from ${m.orders} orders (${m.units} units).` +
    (m.best_month ? ` Best month: ${MONTHS[m.best_month.month - 1]} (${m.best_month.revenue}).` : "") +
    (m.top_products.length ? `\nTop products: ${m.top_products.map((p) => `${p.name} (${p.revenue})`).join(", ")}.` : "") +
    (m.top_customers.length ? `\nTop customers: ${m.top_customers.map((c) => `${c.name} (${c.revenue})`).join(", ")}.` : "")
  );
}
