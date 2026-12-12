import type { McpServer } from "@modelcontextprotocol/server";
import { answerSize, cancelForCaller, findRun, instanceStatus } from "../reports/runs";
import { limitWrites } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { taskView } from "./report-task";
import {
  cancelTaskParams,
  declaresTasks,
  elicitResponse,
  getTaskParams,
  missingTasksCapability,
  taskNotFound,
  taskRefused,
  TASKS_EXTENSION,
  updateTaskParams,
  UUID,
} from "./protocol";

/**
 * Step 14: the Tasks extension's three methods, on each request's server.
 * createMcpHandler builds a fresh server per request (src/server.ts), so
 * these handlers hold nothing: every answer is read from Neon and the
 * Workflow instance, and any copy of the Worker can serve any task.
 *
 * Every method:
 *   1. requires THIS request to declare the extension (-32021 otherwise;
 *      the SDK already refuses such a request with HTTP 400, and this check
 *      stays as a second line in case that changes);
 *   2. looks the task up in Neon under the caller's row-level security, so
 *      another company's task is "Task not found", the same as a made-up id;
 *   3. only then touches the Workflow instance.
 */
export function attachTasks(server: McpServer, tenant: TenantContext): void {
  // Advertised in server/discover. An empty object: no settings are defined yet.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.server.setRequestHandler("tasks/get", { params: getTaskParams }, async (params, ctx) => {
    if (!declaresTasks(ctx.mcpReq.envelope)) throw missingTasksCapability();
    if (!UUID.test(params.taskId)) throw taskNotFound();
    // Any member of the company may follow the company's tasks, as get_report_status does.
    const row = await findRun(tenant, params.taskId);
    if (!row) throw taskNotFound();
    return taskView(params.taskId, row, await instanceStatus(params.taskId));
  });

  server.server.setRequestHandler("tasks/update", { params: updateTaskParams }, async (params, ctx) => {
    if (!declaresTasks(ctx.mcpReq.envelope)) throw missingTasksCapability();
    if (!UUID.test(params.taskId)) throw taskNotFound();
    if ((await limitWrites(tenant)) !== null) throw taskRefused("Too many changes in a short time. Wait a minute, then answer again.");
    // The answers: the SDK hands them over in ctx.mcpReq.inputResponses
    // (unvalidated client input, so each one is parsed below).
    const responses: Record<string, unknown> = params.inputResponses ?? ctx.mcpReq.inputResponses ?? {};
    // This task asks one question; answers to any other key are ignored (the spec says so).
    for (const [key, raw] of Object.entries(responses)) {
      const response = elicitResponse.safeParse(raw);
      if (!response.success) continue;
      // Only an explicit accept with confirm: true builds the report; decline and cancel stop it.
      const confirm = response.data.action === "accept" && response.data.content?.confirm === true;
      const outcome = await answerSize(tenant, params.taskId, key, confirm);
      if (!outcome.ok) throw outcome.notFound ? taskNotFound() : taskRefused(outcome.message);
    }
    // If there was nothing to answer, still check the task exists and is visible.
    if (Object.keys(responses).length === 0 && !(await findRun(tenant, params.taskId))) throw taskNotFound();
    return {};
  });

  server.server.setRequestHandler("tasks/cancel", { params: cancelTaskParams }, async (params, ctx) => {
    if (!declaresTasks(ctx.mcpReq.envelope)) throw missingTasksCapability();
    if (!UUID.test(params.taskId)) throw taskNotFound();
    const outcome = await cancelForCaller(tenant, params.taskId);
    if (!outcome.ok) throw outcome.notFound ? taskNotFound() : taskRefused(outcome.message);
    // An empty acknowledgement, whether it stopped the run or the run had already ended.
    return {};
  });
}
