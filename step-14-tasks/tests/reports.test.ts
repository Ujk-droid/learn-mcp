import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN } from "./helpers";
import { addManyOrders, reportRow, sendApproval, startRun } from "./report-helpers";
import { deleteCompanySales, hasDb, seedTinyCompany, TINY } from "./sales-helpers";

/**
 * Step 13: the year-end report Workflow against the step-11-dev branch
 * (shared with steps 11 and 12, free-plan limits). Each test has its own
 * company with the tiny catalog: one order on 2026-03-02, 4 x 25.00 = 100.
 */

const orgs: string[] = [];

async function seededAdmin(name: string) {
  const token = await connect(newUser(name));
  const orgId = claimsOf(token).org_id as string;
  orgs.push(orgId);
  await seedTinyCompany(orgId);
  return { token, orgId, userId: claimsOf(token).sub as string };
}

/** Calls get_report_status until the state is no longer `from` (like the model would). */
async function pollUntilNot(token: string, runId: string, from: string[]) {
  let status: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) {
    status = (await callOk(token, "get_report_status", { run_id: runId })).structuredContent as Record<string, unknown>;
    if (!from.includes(status.state as string)) return status;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return status;
}

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});

afterAll(async () => {
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

describe.skipIf(!hasDb)("the report tools, end to end", { timeout: 120_000 }, () => {
  it("start answers at once; the run saves the report, waits, and publishes after an admin approves", async () => {
    const who = await seededAdmin("Aamir");
    const started = await callOk(who.token, "start_sales_report", { year: 2026 });
    const runId = (started.structuredContent as { run_id: string }).run_id;
    expect(started.structuredContent).toMatchObject({ year: 2026, state: "running" });

    const waiting = await pollUntilNot(who.token, runId, ["running"]);
    expect(waiting).toMatchObject({
      state: "awaiting_approval",
      stage: "waiting for approval",
      summary: { revenue: TINY.revenue, orders: 1, units: 4, best_month: { month: "2026-03", revenue: 100 } },
    });
    expect((waiting.summary as { top_customers: { name: string }[] }).top_customers[0]!.name).toBe(TINY.customer);

    await callOk(who.token, "approve_report", { run_id: runId });
    const done = await pollUntilNot(who.token, runId, ["awaiting_approval"]);
    expect(done).toMatchObject({ state: "published", stage: "published" });
    expect((await reportRow(who.orgId, runId))?.approved_by).toBe(who.userId);

    // Once published, a second approval is refused with a clear reason.
    expect(await callRefused(who.token, "approve_report", { run_id: runId })).toContain("it is published");
  });

  it("refuses a future year before starting anything", async () => {
    const who = await seededAdmin("Bano");
    expect(await callRefused(who.token, "start_sales_report", { year: new Date().getUTCFullYear() + 1 })).toContain("in the future");
  });

  it("approve_report is for company admins only", async () => {
    const who = await seededAdmin("Chandni");
    const { runId } = await startRun(who, 2026, (m) => m.forceEventTimeout({ name: "wait for approval" }));
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
    expect(await callRefused(who.token, "approve_report", { run_id: runId })).toContain("Forbidden");
  });
});

describe.skipIf(!hasDb)("durable steps", { timeout: 120_000 }, () => {
  it("reads a big year in pages, and a saved report survives an approval that never comes (expired)", async () => {
    const who = await seededAdmin("Danish");
    await addManyOrders(who.orgId, 205); // 205 orders in 2025: two pages of 200
    const { runId, instance } = await startRun(who, 2025, (m) => m.forceEventTimeout({ name: "wait for approval" }));
    try {
      expect(await instance.waitForStepResult({ name: "read orders page 2" })).toMatchObject({ orders: 5, full: false });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "expired" });
    } finally {
      await instance.dispose();
    }
    const row = await reportRow(who.orgId, runId);
    expect(row).toMatchObject({ status: "expired", report: { orders: 205, revenue: 5125 } });
    expect(row?.reason).toContain("Nobody approved");
  });

  it("a step that fails twice is retried, and the run still finishes", async () => {
    const who = await seededAdmin("Erum");
    const { runId, instance } = await startRun(who, 2026, (m) => m.mockStepError({ name: "read orders page 1" }, new Error("database blip"), 2));
    try {
      await instance.waitForStepResult({ name: "save report" });
      await sendApproval(runId, who.userId);
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "published" });
    } finally {
      await instance.dispose();
    }
    expect((await reportRow(who.orgId, runId))?.status).toBe("published");
  });

  it("a step that keeps failing ends the run as failed, with a reason the user can read", async () => {
    const who = await seededAdmin("Farah");
    const { runId, instance } = await startRun(who, 2026, (m) => m.mockStepError({ name: "read orders page 1" }, new Error("database down")));
    try {
      await instance.waitForStatus("errored");
    } finally {
      await instance.dispose();
    }
    const row = await reportRow(who.orgId, runId);
    expect(row).toMatchObject({ status: "failed", report: null });
    expect(row?.reason).toContain("Start a new report");

    const status = await callOk(who.token, "get_report_status", { run_id: runId });
    expect(status.structuredContent).toMatchObject({ state: "failed" });
  });
});
