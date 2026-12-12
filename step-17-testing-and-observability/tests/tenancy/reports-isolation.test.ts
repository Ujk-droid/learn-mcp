import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callRefused, claimsOf, connect, newUser, ORIGIN } from "../helpers";
import { reportRow, sendApproval, startRun } from "../report-helpers";
import { deleteCompanySales, hasDb, hasEnterpriseDb, seedTinyCompany, withEnterpriseOwnerDb } from "../sales-helpers";

/**
 * Step 13: tenant isolation and AUTHORITY AT RUN TIME for report runs.
 *
 * A run carries the tenant envelope. Its publish step can come long after
 * the approval was sent, so it re-reads the approver's and the starter's
 * CURRENT rights in D1, and publishes nothing if either is gone. Another
 * company can neither see nor approve a run.
 */

const orgs: string[] = [];

async function seededAdmin(name: string) {
  const token = await connect(newUser(name));
  const orgId = claimsOf(token).org_id as string;
  orgs.push(orgId);
  await seedTinyCompany(orgId);
  return { token, orgId, userId: claimsOf(token).sub as string };
}

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});

afterAll(async () => {
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

describe.skipIf(!hasDb)("authority at run time", { timeout: 120_000 }, () => {
  it("the approver is DEMOTED between approval and publish: the report is not published", async () => {
    const who = await seededAdmin("Ghazanfar");
    const { runId, instance } = await startRun(who, 2026);
    try {
      await instance.waitForStepResult({ name: "save report" });
      // approve_report checked she was an admin and sent the approval; before
      // the publish step runs, she is demoted. (The event is sent here after
      // the demotion, so the order is certain rather than a race.)
      await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
      await sendApproval(runId, who.userId);
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "refused" });
    } finally {
      await instance.dispose();
    }
    const row = await reportRow(who.orgId, runId);
    expect(row).toMatchObject({ status: "refused", published_at: null, approved_by: null });
    expect(row?.reason).toContain("no longer a company admin");
  });

  it("the starter is REMOVED before the run reads anything: it is refused and reads nothing", async () => {
    const who = await seededAdmin("Hina");
    await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
    const { runId, instance } = await startRun(who, 2026);
    try {
      await instance.waitForStatus("complete");
    } finally {
      await instance.dispose();
    }
    const row = await reportRow(who.orgId, runId);
    expect(row).toMatchObject({ status: "refused", report: null });
    expect(row?.reason).toContain("no longer a member");
  });

  it("an approval from someone who isn't in the company publishes nothing", async () => {
    const a = await seededAdmin("Imran");
    const b = await seededAdmin("Javeria"); // an admin, but of ANOTHER company
    const { runId, instance } = await startRun(a, 2026);
    try {
      await instance.waitForStepResult({ name: "save report" });
      await sendApproval(runId, b.userId);
      await instance.waitForStatus("complete");
    } finally {
      await instance.dispose();
    }
    expect(await reportRow(a.orgId, runId)).toMatchObject({ status: "refused", published_at: null });
  });
});

describe.skipIf(!hasDb)("one company's runs are invisible to another", { timeout: 120_000 }, () => {
  it("get_report_status and approve_report: another company's run is 'not found', and it stays untouched", async () => {
    const a = await seededAdmin("Kamran");
    const b = await seededAdmin("Lubna");
    const { runId, instance } = await startRun(a, 2026, (m) => m.forceEventTimeout({ name: "wait for approval" }));
    try {
      await instance.waitForStepResult({ name: "save report" });
      const peek = await callRefused(b.token, "get_report_status", { run_id: runId });
      const approve = await callRefused(b.token, "approve_report", { run_id: runId });
      const madeUp = await callRefused(b.token, "get_report_status", { run_id: crypto.randomUUID() });
      expect(peek).toContain("No report run");
      expect(approve).toContain("No report run");
      expect(peek.replace(runId, "<id>")).toBe(madeUp.replace(/[0-9a-f-]{36}/, "<id>"));
      await instance.waitForStatus("complete");
    } finally {
      await instance.dispose();
    }
    // B's attempts changed nothing: A's run ended on its own (no approval came).
    expect(await reportRow(a.orgId, runId)).toMatchObject({ status: "expired", approved_by: null });
  });
});

describe.skipIf(!hasEnterpriseDb)("a dedicated company's report", () => {
  it("is read from and saved to its own database, never the shared one", { timeout: 120_000 }, async () => {
    const who = await seededAdmin("Mansoor");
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
      const { runId, instance } = await startRun(who, 2026, (m) => m.forceEventTimeout({ name: "wait for approval" }), { enterprise: true });
      try {
        await instance.waitForStatus("complete");
      } finally {
        await instance.dispose();
      }
      // Its own data (60.00), not the shared database's tiny order (100.00).
      expect(await reportRow(who.orgId, runId, { enterprise: true })).toMatchObject({ status: "expired", report: { revenue: 60, orders: 1 } });
      expect(await reportRow(who.orgId, runId)).toBeUndefined();
    } finally {
      await env.DB.prepare("DELETE FROM tenant WHERE orgId = ?").bind(who.orgId).run();
      await withEnterpriseOwnerDb(async (db) => {
        for (const table of ["sales_reports", "order_items", "orders", "products", "customers", "categories"]) {
          await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [who.orgId]);
        }
      });
    }
  });
});
