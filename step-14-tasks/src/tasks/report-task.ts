import { statusOf, statusText, type RunRow } from "../reports/runs";
import { POLL_INTERVAL_MS } from "./protocol";

/**
 * Step 14: a report run, described as an MCP task (the spec's DetailedTask).
 *
 *   working          the Workflow is measuring or reading; statusMessage
 *                    says which page (Tasks has no progress notifications,
 *                    so the message IS the progress)
 *   input_required   a report of more than a year asks its starter to
 *                    confirm the size: one elicitation form in inputRequests
 *   completed        the report is saved; `result` is the tool result
 *                    (a refusal before the report is completed with isError,
 *                    because "failed" is only for protocol errors)
 *   failed           a step kept failing: `error` is a JSON-RPC error
 *   cancelled        tasks/cancel or cancel_sales_report, a declined or
 *                    unanswered size question, or the starter removed
 */

/** Rows are kept (no task is purged), so the time-to-live is unlimited. */
const TTL_MS = null;

/** The size question: one elicitation form, keyed by the run's input_key. */
function sizeQuestion(row: RunRow) {
  const years = row.to_year - row.year + 1;
  const orders = row.order_count ?? 0;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${years} years (${row.year} to ${row.to_year}) and ${orders.toLocaleString("en-US")} orders, ` +
        `so it will take longer than a one-year report. Build it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Build this report", description: `Read ${orders.toLocaleString("en-US")} orders and build the report.` },
        },
        required: ["confirm"],
      },
    },
  };
}

/** The task as tasks/get returns it (without resultType: the SDK stamps "complete"). */
export function taskView(runId: string, row: RunRow, instance: string | null): Record<string, unknown> {
  const status = statusOf(runId, row, instance);
  let state = row.task_state;
  // The instance stopped without the rows saying so (terminated from the
  // dashboard, or broken before it could record why).
  if ((state === "working" || state === "input_required") && instance === "terminated") state = "cancelled";
  if ((state === "working" || state === "input_required") && instance === "errored") state = "failed";

  const base = {
    taskId: runId,
    status: state,
    createdAt: row.started_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  switch (state) {
    case "working":
      return { ...base, statusMessage: row.status_message ?? "Working" };
    case "input_required":
      return {
        ...base,
        statusMessage: row.status_message ?? "Waiting for your answer",
        // A snapshot of every outstanding request, repeated on each poll until answered.
        inputRequests: row.input_key ? { [row.input_key]: sizeQuestion(row) } : {},
      };
    case "completed":
      return {
        ...base,
        statusMessage: row.status_message ?? "Done",
        result: status.summary
          ? { content: [{ type: "text", text: statusText(status) }], structuredContent: status, isError: false }
          : { content: [{ type: "text", text: statusText(status) }], isError: true },
      };
    case "failed":
      return {
        ...base,
        statusMessage: row.task_reason ?? status.reason ?? "The report job failed",
        error: { code: -32603, message: row.task_reason ?? status.reason ?? "The report job failed" },
      };
    case "cancelled":
      return { ...base, statusMessage: row.task_reason ?? "Cancelled" };
  }
}

/** The CreateTaskResult a task-capable tools/call answers with: the seed state, before any step ran. */
export function createdTask(runId: string, now: string): Record<string, unknown> {
  return {
    resultType: "task",
    taskId: runId,
    status: "working",
    statusMessage: "Starting the report",
    createdAt: now,
    lastUpdatedAt: now,
    ttlMs: TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
}
