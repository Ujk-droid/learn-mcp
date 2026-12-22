import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { inSpan } from "../observability/trace";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client";
import { APPROVAL_EVENT, type Approval } from "../reports/params";
import { beginRun, cancelForCaller, findRun, instanceStatus, statusOf, statusOutput, statusText, type RunRow } from "../reports/runs";
import { limitWrites } from "../state/limits";
import { declaresTasks } from "../tasks/protocol";
import { createdTask } from "../tasks/report-task";
import type { TenantContext } from "../tenant/context";
import { WIDGETS } from "../widgets/resources";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { confirmationFields, confirmDestructive, withConfirmation } from "../security/confirm";

/**
 * Step 13: the tools that drive the report Workflow (src/reports/workflow.ts).
 *
 *   start_sales_report   records the run in Neon, starts a Workflow instance
 *                        with the same id, and answers at once with that id
 *   get_report_status    the run's state, current step and, once saved, a summary
 *   approve_report       an admin's approval: sends the event the run waits for
 *
 * Step 14: the same Workflow as an MCP TASK.
 *
 *   generate_sales_report  for a client that declares the Tasks extension,
 *                          answers with a task handle (CreateTaskResult); the
 *                          client then follows it with tasks/get, answers its
 *                          size question with tasks/update, and can stop it
 *                          with tasks/cancel (src/tasks/handlers.ts). Any other
 *                          client gets the run_id, as start_sales_report does.
 *   cancel_sales_report    the fallback for tasks/cancel
 *
 * start_sales_report and get_report_status stay as the fallback for clients
 * without Tasks. A run is looked up in Neon FIRST, under row-level security,
 * so another company's run id is "not found" (the same as a made-up one)
 * before the Workflow is ever touched. No tool takes a company or a user.
 */

const COUNT_ORDERS = `
  SELECT count(*)::int AS orders FROM orders
   WHERE org_id = $1 AND order_date >= make_date($2::int, 1, 1) AND order_date < make_date($3::int + 1, 1, 1)`;

const thisYear = () => new Date().getUTCFullYear();

/** At most this many years in one report: a bound on the work one call can start. */
const MAX_YEARS = 5;

const startInput = z.strictObject({
  year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, e.g. 2026. Not in the future."),
});
const generateInput = z.strictObject({
  from_year: z.number().int().min(2000).max(2100).describe("The first calendar year to report on, e.g. 2025. Not in the future."),
  to_year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe(`The last calendar year, for a report over several years (at most ${MAX_YEARS}). Leave it out for one year.`),
  confirm_size: z
    .boolean()
    .optional()
    .describe(
      "Only for clients without task support: set true on a second call, after the user has agreed to the size this tool reported for a report over more than one year.",
    ),
});
const runIdInput = z.strictObject({
  run_id: z.uuid().describe("The run_id start_sales_report or generate_sales_report returned."),
});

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
      // Step 20: plus the confirmation fields, for a report that uses a large share of the plan (src/billing/gate.ts).
      inputSchema: plainSchema(startInput.extend(confirmationFields)),
      outputSchema: plainSchema(z.object({ run_id: z.string(), year: z.number().int(), state: z.literal("running") })),
      // Starts work and writes a row: not read-only. Adds a report, changes
      // nothing else: not destructive. A second call starts a second run.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      if (year > thisYear()) return toolError(`${year} is in the future. Choose ${thisYear()} or an earlier year.`);
      const limited = await limitWrites(tenant);
      if (limited) return limited;

      let started;
      try {
        started = await beginRun(tenant, { year, toYear: year, asksToConfirm: false });
      } catch (error) {
        return databaseToolError(error);
      }
      if (!started.ok) return toolError(started.message);
      return {
        content: [
          {
            type: "text",
            text:
              `Started the ${year} sales report: run ${started.runId}. It runs in the background and can take a few minutes. ` +
              "Call get_report_status with this run_id to follow it.",
          },
        ],
        structuredContent: { run_id: started.runId, year, state: "running" as const },
      };
    },
  );

  // Step 14: linked to the TaskStatus widget, which shows the progress and
  // then the report, refreshing itself through this same tool.
  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Shows a sales report run of the signed-in user's company: its state, the step it is on and its progress, why it ended if it did, and once the " +
        "report is saved a short summary (revenue, orders, best month, top products and customers). Call it again while state is running; wait a few seconds between calls.",
      inputSchema: plainSchema(runIdInput),
      outputSchema: plainSchema(statusOutput),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async ({ run_id }) => {
      let row: RunRow | undefined;
      try {
        row = await findRun(tenant, run_id);
      } catch (error) {
        return databaseToolError(error);
      }
      if (!row) return notFound(run_id);
      const status = statusOf(run_id, row, await instanceStatus(run_id));
      return { content: [{ type: "text", text: statusText(status) }], structuredContent: status };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approves a saved sales report of the signed-in user's company so it gets published. Company admins only, and only when " +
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
        row = await findRun(tenant, run_id);
      } catch (error) {
        return databaseToolError(error);
      }
      if (!row) return notFound(run_id);
      if (row.task_state === "cancelled") return toolError("This report was cancelled, so it can't be approved. Start a new report if one is needed.");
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
        await inSpan("workflow.send_event", { "workflow.name": "sales-report", "workflow.event": APPROVAL_EVENT }, async () =>
          (await env.SALES_REPORTS.get(run_id)).sendEvent({ type: APPROVAL_EVENT, payload: approval }),
        );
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

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report (task)",
      description:
        `Builds the sales report of the signed-in user's company for one calendar year, or several (from_year to to_year, at most ${MAX_YEARS}), as a ` +
        "background job. Clients that support MCP tasks get a task to follow; a report over more than one year asks the user to confirm its size first. " +
        "Other clients get a run_id at once: follow it with get_report_status. For more than one year, this tool then first reports the size and asks " +
        "to be called again with confirm_size: true once the user agrees. A saved report still needs a company admin's approve_report to be published.",
      // Step 20: plus the confirmation fields, for a report that uses a large share of the plan (src/billing/gate.ts).
      inputSchema: plainSchema(generateInput.extend(confirmationFields)),
      // No outputSchema: the answer is either a task handle or a tool result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async ({ from_year, to_year, confirm_size }, ctx): Promise<CallToolResult> => {
      const toYear = to_year ?? from_year;
      if (toYear < from_year) return toolError(`to_year (${toYear}) is before from_year (${from_year}). Swap them.`);
      if (toYear > thisYear()) return toolError(`${toYear} is in the future. Choose ${thisYear()} or an earlier year.`);
      if (toYear - from_year + 1 > MAX_YEARS) {
        return toolError(`That is ${toYear - from_year + 1} years; one report covers at most ${MAX_YEARS}. Split it.`);
      }
      // Tasks: a task only for a client that declared the extension ON THIS REQUEST.
      const asTask = declaresTasks(ctx.mcpReq.envelope);
      const severalYears = toYear > from_year;

      // Fallback, more than a year: the plain two-call confirmation. The size
      // is counted now, and nothing starts until the user agrees.
      if (!asTask && severalYears && confirm_size !== true) {
        let orders: number;
        try {
          orders = await forTenant(tenant, async (tx) => (await tx.query<{ orders: number }>(COUNT_ORDERS, [from_year, toYear]))[0]?.orders ?? 0, {
            readOnly: true,
          });
        } catch (error) {
          return databaseToolError(error);
        }
        return {
          content: [
            {
              type: "text",
              text:
                `Nothing started yet. A report for ${from_year} to ${toYear} covers ${toYear - from_year + 1} years and ${orders} orders, so it takes ` +
                "longer than a one-year report. Ask the user to confirm; if they agree, call generate_sales_report again with the same years and confirm_size: true.",
            },
          ],
          structuredContent: { state: "needs_confirmation", from_year, to_year: toYear, order_count: orders },
        };
      }

      const limited = await limitWrites(tenant);
      if (limited) return limited;
      let started;
      try {
        // A task over several years asks its size question itself (input_required).
        started = await beginRun(tenant, { year: from_year, toYear, asksToConfirm: asTask && severalYears });
      } catch (error) {
        return databaseToolError(error);
      }
      if (!started.ok) return toolError(started.message);

      if (asTask) {
        // A CreateTaskResult, not a CallToolResult: the SDK passes resultType "task" through.
        return createdTask(started.runId, new Date().toISOString()) as unknown as CallToolResult;
      }
      const years = severalYears ? `${from_year} to ${toYear}` : `${from_year}`;
      return {
        content: [
          {
            type: "text",
            text:
              `Started the ${years} sales report: run ${started.runId}. It runs in the background and can take a few minutes. ` +
              "Call get_report_status with this run_id to follow it.",
          },
        ],
        structuredContent: { run_id: started.runId, year: from_year, to_year: toYear, state: "running" },
      };
    },
  );

  server.registerTool(
    "cancel_sales_report",
    {
      title: "Cancel a sales report",
      description:
        "Stops a sales report run of the signed-in user's company that is still running or waiting for its size to be confirmed: its background job " +
        "is terminated and nothing more is read. Only the user who started it or a company admin can cancel it. A finished report is left as it is. " +
        "It can't be resumed, so the user must confirm by typing CANCEL: the first call asks (a form, or a confirmation_token to send back with what the user typed).",
      inputSchema: plainSchema(runIdInput.extend(confirmationFields)),
      outputSchema: plainSchema(withConfirmation(z.object({ run_id: z.string(), cancelled: z.boolean() }))),
      // Step 16: destructive: a stopped run can't be resumed (its work so far is lost). A second call changes nothing.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { run_id } = args;
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      const check = await confirmDestructive(ctx, {
        tool: "cancel_sales_report",
        args,
        summary: `Sales report run ${run_id} will be stopped. It can't be resumed; you would have to start a new report.`,
        word: "CANCEL",
      });
      if (!check.confirmed) return check.result;
      let outcome;
      try {
        outcome = await cancelForCaller(tenant, run_id);
      } catch (error) {
        return databaseToolError(error);
      }
      if (!outcome.ok) return outcome.notFound ? notFound(run_id) : toolError(outcome.message);
      return {
        content: [
          {
            type: "text",
            text: outcome.changed
              ? `Cancelled report run ${run_id}. Its background job was stopped.`
              : `Report run ${run_id} had already finished, so nothing was cancelled. Check get_report_status for its result.`,
          },
        ],
        structuredContent: { run_id, cancelled: outcome.changed },
      };
    },
  );
}

/** The same answer for a made-up id and another company's. */
function notFound(runId: string) {
  return toolError(`No report run ${runId} in your company. Check the run_id that start_sales_report or generate_sales_report returned.`);
}
