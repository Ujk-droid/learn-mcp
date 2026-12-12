import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auth } from "../../src/auth";
import { claimsOf, connect, newUser, ORIGIN, taskRpc } from "../helpers";
import { reportRow, sendSizeAnswer, startRun, taskRow } from "../report-helpers";
import { deleteCompanySales, hasDb, hasEnterpriseDb, seedTinyCompany, withEnterpriseOwnerDb } from "../sales-helpers";

/**
 * Step 14: tenant isolation and AUTHORITY AT RUN TIME for report tasks.
 *
 * A task id is a bearer of nothing: every tasks/get, tasks/update and
 * tasks/cancel looks the task up in Neon under the CALLER's row-level
 * security first, so another company's id gets the same -32602 "Task not
 * found" as a made-up one, and its run is untouched. A task waiting for
 * its size to be confirmed re-checks, when the answer arrives, that the
 * user who started it is STILL a member; if not, it is cancelled.
 */

const orgs: string[] = [];
const NOT_FOUND = "Failed to retrieve task: Task not found";

async function seededAdmin(name: string) {
  const token = await connect(newUser(name));
  const orgId = claimsOf(token).org_id as string;
  orgs.push(orgId);
  await seedTinyCompany(orgId);
  return { token, orgId, userId: claimsOf(token).sub as string };
}

/** A second user, added to `orgId` as a member, reconnected with that company chosen. */
async function memberOf(orgId: string, name: string) {
  const user = newUser(name);
  await connect(user);
  await auth.api.addMember({ body: { userId: user.userId!, organizationId: orgId, role: "member" } });
  await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie: user.cookie!, "cf-connecting-ip": user.ip },
    body: JSON.stringify({ organizationId: orgId }),
  });
  const token = await connect(user);
  expect(claimsOf(token).org_id).toBe(orgId);
  return { token, userId: user.userId! };
}

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});

afterAll(async () => {
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

describe.skipIf(!hasDb)("one company's tasks are invisible to another", { timeout: 120_000 }, () => {
  it("tasks/get, tasks/update and tasks/cancel refuse another company's task id like a made-up one, and the task keeps going", async () => {
    const a = await seededAdmin("Valeed");
    const b = await seededAdmin("Wajiha");
    const { runId, instance } = await startRun(a, 2025, async () => {}, { toYear: 2026, asksToConfirm: true });
    try {
      await instance.waitForStepResult({ name: "ask to confirm size" });

      const peek = await taskRpc(b.token, "tasks/get", { taskId: runId });
      const answer = await taskRpc(b.token, "tasks/update", {
        taskId: runId,
        inputResponses: { confirm_size: { action: "accept", content: { confirm: true } } },
      });
      const stop = await taskRpc(b.token, "tasks/cancel", { taskId: runId });
      const madeUp = await taskRpc(b.token, "tasks/get", { taskId: crypto.randomUUID() });
      for (const reply of [peek, answer, stop, madeUp]) expect(reply.error).toEqual({ code: -32602, message: NOT_FOUND });

      // B's attempts changed nothing: the run still waits for A's answer.
      expect(await taskRow(a.orgId, runId)).toMatchObject({ state: "input_required", input_key: "confirm_size" });
      expect((await (await env.SALES_REPORTS.get(runId)).status()).status).not.toBe("terminated");

      // A can still read and cancel it.
      expect((await taskRpc(a.token, "tasks/get", { taskId: runId })).result).toMatchObject({ status: "input_required" });
      expect((await taskRpc(a.token, "tasks/cancel", { taskId: runId })).error).toBeUndefined();
    } finally {
      await instance.dispose();
    }
  });

  it("someone else in the same company can read the task, but not answer its question", async () => {
    const a = await seededAdmin("Xenia");
    const colleague = await memberOf(a.orgId, "Yahya");
    const { runId, instance } = await startRun(a, 2025, async () => {}, { toYear: 2026, asksToConfirm: true });
    try {
      await instance.waitForStepResult({ name: "ask to confirm size" });
      expect((await taskRpc(colleague.token, "tasks/get", { taskId: runId })).result).toMatchObject({ status: "input_required" });
      const answer = await taskRpc(colleague.token, "tasks/update", {
        taskId: runId,
        inputResponses: { confirm_size: { action: "accept", content: { confirm: true } } },
      });
      expect(answer.error?.message).toContain("Only the user who started this report");
      // A member who didn't start it can't cancel it either (only the starter or an admin).
      expect((await taskRpc(colleague.token, "tasks/cancel", { taskId: runId })).error?.message).toContain("Only the user who started");
      expect(await taskRow(a.orgId, runId)).toMatchObject({ state: "input_required" });
    } finally {
      await instance.dispose();
    }
  });
});

describe.skipIf(!hasDb)("authority at run time", { timeout: 120_000 }, () => {
  it("the user is REMOVED while the task waits in input_required: the task is cancelled, not continued, and reads nothing", async () => {
    const who = await seededAdmin("Zubair");
    const { runId, instance } = await startRun(who, 2025, async () => {}, { toYear: 2026, asksToConfirm: true });
    try {
      await instance.waitForStepResult({ name: "ask to confirm size" });
      expect(await taskRow(who.orgId, runId)).toMatchObject({ state: "input_required" });
      // Removed from the company while the question waits; then the answer
      // arrives (it was already on its way, or sent just before the removal).
      await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
      await sendSizeAnswer(runId, who.userId, true);
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "cancelled" });
    } finally {
      await instance.dispose();
    }
    const task = await taskRow(who.orgId, runId);
    expect(task).toMatchObject({ state: "cancelled", input_key: null });
    expect(task?.reason).toContain("removed from the company while it waited");
    // Nothing was read or saved after the answer.
    expect(await reportRow(who.orgId, runId)).toMatchObject({ report: null, stage: "cancelled" });
  });

  it("nobody answers within a day: the task is cancelled with a reason", async () => {
    const who = await seededAdmin("Aisha");
    const { runId, instance } = await startRun(who, 2025, (m) => m.forceEventTimeout({ name: "wait for size confirmation" }), {
      toYear: 2026,
      asksToConfirm: true,
    });
    try {
      await instance.waitForStatus("complete");
    } finally {
      await instance.dispose();
    }
    expect((await taskRow(who.orgId, runId))?.reason).toContain("within a day");
  });
});

describe.skipIf(!hasEnterpriseDb)("a dedicated company's task", () => {
  it("is read through tasks/get from its own database", { timeout: 120_000 }, async () => {
    const who = await seededAdmin("Bushra");
    await env.DB.prepare("INSERT INTO tenant (orgId, tier, database) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(who.orgId).run();
    try {
      // Its own catalog and one order of 2 x 30.00 live in its own database.
      await withEnterpriseOwnerDb(async (db) => {
        await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Bakery')", [who.orgId]);
        await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Own Customer', 'own@example.com', 'Leeds')", [who.orgId]);
        await db.query("INSERT INTO products (org_id, category_id, name, list_price) SELECT $1, category_id, 'Own Product', 30.00 FROM categories WHERE org_id = $1", [who.orgId]);
        await db.query("INSERT INTO orders (org_id, order_ref, customer_id, order_date) SELECT $1, 'OWN-1', customer_id, DATE '2026-05-05' FROM customers WHERE org_id = $1", [who.orgId]);
        await db.query(
          "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) SELECT $1, o.order_id, p.product_id, 2, 30.00 FROM orders o JOIN products p ON p.org_id = o.org_id WHERE o.org_id = $1",
          [who.orgId],
        );
      });
      const { runId, instance } = await startRun(who, 2026, async () => {}, { enterprise: true });
      try {
        await instance.waitForStepResult({ name: "save report" });
      } finally {
        await instance.dispose();
      }
      // Its own data (60.00), not the shared database's tiny order (100.00).
      const task = (await taskRpc<{ status: string; result?: { structuredContent?: unknown } }>(who.token, "tasks/get", { taskId: runId })).result;
      expect(task).toMatchObject({ status: "completed", result: { structuredContent: { summary: { revenue: 60, orders: 1 } } } });
      expect(await taskRow(who.orgId, runId)).toBeUndefined(); // nothing in the shared database
    } finally {
      await env.DB.prepare("DELETE FROM tenant WHERE orgId = ?").bind(who.orgId).run();
      await withEnterpriseOwnerDb(async (db) => {
        for (const table of ["report_tasks", "sales_reports", "order_items", "orders", "products", "customers", "categories"]) {
          await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [who.orgId]);
        }
      });
    }
  });
});
