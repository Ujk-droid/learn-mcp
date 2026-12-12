import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callOk, claimsOf, connect, mcpRequest, newUser, ORIGIN, rpcOk, taskRpc, type ToolResult } from "./helpers";
import { startRun, taskRow } from "./report-helpers";
import { deleteCompanySales, hasDb, seedTinyCompany, TINY } from "./sales-helpers";

/**
 * Step 14: the year-end report as an MCP TASK (the Tasks extension,
 * io.modelcontextprotocol/tasks), driven over JSON-RPC exactly as a
 * task-capable client would: tools/call returns a task handle, tasks/get
 * follows it, tasks/update answers its question, tasks/cancel stops it.
 * Against the step-11-dev branch; each test has its own company with the
 * tiny catalog (one order on 2026-03-02, 4 x 25.00 = 100).
 */

const orgs: string[] = [];

async function seededAdmin(name: string) {
  const token = await connect(newUser(name));
  const orgId = claimsOf(token).org_id as string;
  orgs.push(orgId);
  await seedTinyCompany(orgId);
  return { token, orgId, userId: claimsOf(token).sub as string };
}

type Task = {
  resultType?: string;
  taskId: string;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  inputRequests?: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: Record<string, unknown> } }>;
  result?: ToolResult;
  error?: { code: number; message: string };
};

/** Starts the report as a task-capable client: the answer must be a task handle. */
async function startTask(token: string, args: Record<string, unknown>): Promise<Task> {
  const reply = await taskRpc<Task>(token, "tools/call", { name: "generate_sales_report", arguments: args });
  expect(reply.error).toBeUndefined();
  return reply.result!;
}

/** Polls tasks/get (as a client would, a little faster) until the status leaves `from`. */
async function pollTask(token: string, taskId: string, from: Task["status"][]): Promise<Task> {
  let task: Task | undefined;
  for (let i = 0; i < 60; i++) {
    const reply = await taskRpc<Task>(token, "tasks/get", { taskId });
    expect(reply.error).toBeUndefined();
    task = reply.result!;
    if (!from.includes(task.status)) return task;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return task!;
}

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});

afterAll(async () => {
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

describe("the Tasks extension on the wire", () => {
  it("is declared in server/discover", async () => {
    const token = await connect(newUser("Nadia"));
    const result = await rpcOk<{ capabilities: { extensions?: Record<string, unknown> } }>(token, "server/discover");
    expect(result.capabilities.extensions?.["io.modelcontextprotocol/tasks"]).toEqual({});
  });

  it("tasks/* from a client that didn't declare the extension: -32021", async () => {
    const token = await connect(newUser("Omar"));
    // The SDK answers before our handler, with HTTP 400 and the missing capability named.
    const response = await mcpRequest(token, "tasks/get", { taskId: crypto.randomUUID() }, 1, {});
    const reply = (await response.json()) as { error?: { code: number; data?: unknown } };
    expect(reply.error?.code).toBe(-32021);
    expect(reply.error?.data).toEqual({ requiredCapabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } } });
  });
});

describe.skipIf(!hasDb)("a report as a task", { timeout: 120_000 }, () => {
  it("a task-capable client gets a task handle at once, and tasks/get goes from working to completed with the report", async () => {
    const who = await seededAdmin("Parveen");
    const created = await startTask(who.token, { from_year: 2026 });
    expect(created).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 3000 });
    expect(created.taskId).toMatch(/^[0-9a-f-]{36}$/);

    const done = await pollTask(who.token, created.taskId, ["working"]);
    expect(done.status).toBe("completed");
    expect(done.result?.isError).toBe(false);
    expect(done.result?.structuredContent).toMatchObject({
      run_id: created.taskId,
      state: "awaiting_approval",
      summary: { revenue: TINY.revenue, orders: 1, best_month: { month: "2026-03", revenue: 100 } },
    });

    // The same run through the fallback tool: one record, two ways to read it.
    const status = await callOk(who.token, "get_report_status", { run_id: created.taskId });
    expect(status.structuredContent).toMatchObject({ state: "awaiting_approval" });

    // Cancelling a finished task is acknowledged and changes nothing.
    expect((await taskRpc(who.token, "tasks/cancel", { taskId: created.taskId })).error).toBeUndefined();
    expect((await pollTask(who.token, created.taskId, [])).status).toBe("completed");
  });

  it("a client without Tasks gets the plain fallback: a run_id, not a task", async () => {
    const who = await seededAdmin("Qasim");
    const result = await callOk(who.token, "generate_sales_report", { from_year: 2026 });
    expect(result.structuredContent).toMatchObject({ year: 2026, to_year: 2026, state: "running" });
    expect((result as { resultType?: string }).resultType).not.toBe("task");

    // More than a year: the fallback reports the size and starts nothing until confirmed.
    const ask = await callOk(who.token, "generate_sales_report", { from_year: 2025, to_year: 2026 });
    expect(ask.structuredContent).toMatchObject({ state: "needs_confirmation", order_count: 1 });
    const go = await callOk(who.token, "generate_sales_report", { from_year: 2025, to_year: 2026, confirm_size: true });
    expect(go.structuredContent).toMatchObject({ state: "running", to_year: 2026 });
  });

  it("more than a year: input_required with a form stating the size; tasks/update with accept carries on to completed", async () => {
    const who = await seededAdmin("Rabia");
    const created = await startTask(who.token, { from_year: 2025, to_year: 2026 });
    const asking = await pollTask(who.token, created.taskId, ["working"]);
    expect(asking.status).toBe("input_required");
    const question = asking.inputRequests?.confirm_size;
    expect(question).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
    expect(question?.params.message).toContain("2 years (2025 to 2026) and 1 orders");

    const ack = await taskRpc(who.token, "tasks/update", {
      taskId: created.taskId,
      inputResponses: { confirm_size: { action: "accept", content: { confirm: true } } },
    });
    expect(ack.error).toBeUndefined();
    const done = await pollTask(who.token, created.taskId, ["input_required", "working"]);
    expect(done.status).toBe("completed");
    expect(done.result?.structuredContent).toMatchObject({ year: 2025, to_year: 2026, summary: { orders: 1 } });
  });

  it("declining the size cancels the task, with the reason", async () => {
    const who = await seededAdmin("Saima");
    const created = await startTask(who.token, { from_year: 2025, to_year: 2026 });
    await pollTask(who.token, created.taskId, ["working"]);
    await taskRpc(who.token, "tasks/update", { taskId: created.taskId, inputResponses: { confirm_size: { action: "decline" } } });
    const done = await pollTask(who.token, created.taskId, ["input_required", "working"]);
    expect(done).toMatchObject({ status: "cancelled" });
    expect(done.statusMessage).toContain("chose not to build");
  });

  it("tasks/cancel TERMINATES the Workflow run, and the task reads as cancelled", async () => {
    const who = await seededAdmin("Tahir");
    const created = await startTask(who.token, { from_year: 2025, to_year: 2026 });
    await pollTask(who.token, created.taskId, ["working"]); // waiting in input_required: a run that is still going

    const ack = await taskRpc<Record<string, unknown>>(who.token, "tasks/cancel", { taskId: created.taskId });
    expect(ack.error).toBeUndefined();
    const instance = await env.SALES_REPORTS.get(created.taskId);
    expect((await instance.status()).status).toBe("terminated");

    const task = await pollTask(who.token, created.taskId, []);
    expect(task).toMatchObject({ status: "cancelled", statusMessage: "Cancelled by the user who started it." });
    expect(task.inputRequests).toBeUndefined();
    expect(await callOk(who.token, "get_report_status", { run_id: created.taskId })).toMatchObject({
      structuredContent: { state: "cancelled" },
    });
  });

  it("a step that keeps failing ends the task as failed, with a JSON-RPC error", async () => {
    const who = await seededAdmin("Uzair");
    const { runId, instance } = await startRun(who, 2026, (m) => m.mockStepError({ name: "read orders page 1" }, new Error("database down")));
    try {
      await instance.waitForStatus("errored");
    } finally {
      await instance.dispose();
    }
    expect(await taskRow(who.orgId, runId)).toMatchObject({ state: "failed" });
    const task = await pollTask(who.token, runId, []);
    expect(task).toMatchObject({ status: "failed", error: { code: -32603 } });
    expect(task.statusMessage).toContain("Start a new report");
  });
});
