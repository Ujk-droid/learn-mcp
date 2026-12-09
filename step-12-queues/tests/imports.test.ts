import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN } from "./helpers";
import { CUSTOMER, deliver, FLOUR, HEADER, importRows, prepareImport, simpleOrders } from "./import-helpers";
import { deleteCompanySales, hasDb, seedTinyCompany } from "./sales-helpers";

/**
 * Step 12: bulk imports against the step-11-dev branch (shared with step 11,
 * free-plan limits). Each test has its own company with the tiny catalog:
 * one customer (orders@kestrel.example.com) and one product (Sourdough Flour
 * 16kg at 25.00). Consumer tests deliver batches straight to queue().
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

describe.skipIf(!hasDb)("the import consumer", { timeout: 120_000 }, () => {
  it("imports good orders, records bad rows with reasons, and acks every message", async () => {
    const who = await seededAdmin("Iqra");
    const csv = [
      HEADER,
      `GOOD-1,2026-03-10,${CUSTOMER},${FLOUR},2`,
      `BAD-CUST,2026-03-10,nobody@example.com,${FLOUR},1`,
      `BAD-PROD,2026-03-10,${CUSTOMER},No Such Flour,1`,
      `BAD-DATE,2026-02-30,${CUSTOMER},${FLOUR},1`,
      `KB-1,2026-03-10,${CUSTOMER},${FLOUR},1`, // KB-1 already exists in the tiny company
    ].join("\n");
    const { importId, messages } = await prepareImport(who, csv);
    expect(await deliver(messages)).toMatchObject({ acked: messages.length, retried: 0 });

    const { orders, results } = await importRows(who.orgId, importId);
    expect(orders).toEqual([{ order_ref: "GOOD-1", import_row: 2 }]);
    expect(results.map((r) => [r.row_number, r.ok])).toEqual([[2, true], [3, false], [4, false], [5, false], [6, false]]);
    expect(results[1]!.reason).toContain("No customer with the email nobody@example.com");
    expect(results[2]!.reason).toContain('"No Such Flour"');
    expect(results[3]!.reason).toContain("isn't a real date");
    expect(results[4]!.reason).toContain("already exists");
  });

  it("is idempotent: the same batch delivered twice saves each order once", async () => {
    const who = await seededAdmin("Jawad");
    const { importId, messages } = await prepareImport(who, simpleOrders("DUP", 3));
    await deliver(messages);
    await deliver(messages); // at-least-once: a redelivery of the very same message
    const { orders, results } = await importRows(who.orgId, importId);
    expect(orders).toHaveLength(3);
    expect(results).toHaveLength(3);
  });

  it("two copies of one message at the same moment: one saves, the other retries and then finds it done", async () => {
    const who = await seededAdmin("Kiran");
    const { importId, messages } = await prepareImport(who, simpleOrders("RACE", 2));
    const outcomes = await Promise.all([deliver(messages), deliver(messages)]);
    // Either both committed in turn (the second skipped) or one collided and asked for a retry.
    expect(outcomes.reduce((n, o) => n + o.acked + o.retried, 0)).toBe(2);
    if (outcomes.some((o) => o.retried > 0)) await deliver(messages);
    const { orders, results } = await importRows(who.orgId, importId);
    expect(orders).toHaveLength(2);
    expect(results).toHaveLength(2);
  });

  it("retries, without writing, when the database can't be reached", async () => {
    const who = await seededAdmin("Laleh");
    const { importId, messages } = await prepareImport(who, simpleOrders("DOWN", 1));
    // Point the company at a dedicated database this server knows but can't reach.
    await env.DB.prepare("INSERT INTO tenant (orgId, tier, database) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(who.orgId).run();
    try {
      const hasEnterprise = (env as unknown as { TEST_HAS_ENTERPRISE: boolean }).TEST_HAS_ENTERPRISE;
      const outcome = await deliver(messages);
      // With the enterprise database reachable, the import id simply isn't there (acked, not found).
      expect(outcome).toMatchObject(hasEnterprise ? { acked: 1, retried: 0 } : { acked: 0, retried: 1 });
      if (!hasEnterprise) expect(outcome.result.retryMessages[0]!.delaySeconds).toBe(10);
    } finally {
      await env.DB.prepare("DELETE FROM tenant WHERE orgId = ?").bind(who.orgId).run();
    }
    expect((await importRows(who.orgId, importId)).orders).toHaveLength(0);
  });

  it("the dead-letter consumer marks a failed batch's rows failed, so the import finishes", async () => {
    const who = await seededAdmin("Mehr");
    const { importId, messages } = await prepareImport(who, simpleOrders("DLQ", 4));
    expect(await deliver(messages, { deadLetter: true })).toMatchObject({ acked: 1, retried: 0 });
    const { orders, results } = await importRows(who.orgId, importId);
    expect(orders).toHaveLength(0);
    expect(results.every((r) => !r.ok && r.reason!.includes("Import it again"))).toBe(true);
    expect(results).toHaveLength(4);

    const status = await callOk(who.token, "get_import_status", { import_id: importId });
    expect(status.structuredContent).toMatchObject({ state: "finished", rows_imported: 0, rows_failed: 4, rows_pending: 0 });
  });

  it("drops a malformed message instead of retrying it forever", async () => {
    expect(await deliver([{ importId: "nope" }, "text", null])).toMatchObject({ acked: 3, retried: 0 });
  });
});

describe.skipIf(!hasDb)("bulk_import_orders and get_import_status", { timeout: 120_000 }, () => {
  it("answers at once with an import id; the local queue then imports it in the background", async () => {
    const who = await seededAdmin("Nadia");
    const csv = [HEADER, `NOW-1,2026-03-11,${CUSTOMER},${FLOUR},2`, `NOW-2,2026-03-11,${CUSTOMER},Rye,1`].join("\n");
    const started = await callOk(who.token, "bulk_import_orders", { csv });
    const importId = (started.structuredContent as { import_id: string }).import_id;
    expect(started.structuredContent).toMatchObject({ total_rows: 2, orders: 2, batches: 1 });

    // Poll like the model would, until the consumer has processed the batch.
    let status: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) {
      status = (await callOk(who.token, "get_import_status", { import_id: importId })).structuredContent as Record<string, unknown>;
      if (status.state !== "in_progress") break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    expect(status).toMatchObject({ state: "finished", rows_imported: 1, rows_failed: 1, more_failures: 0 });
    expect(status.failures).toEqual([{ row: 3, order_ref: "NOW-2", reason: expect.stringContaining('"Rye"') }]);
  });

  it("refuses a bad header before recording anything", async () => {
    const who = await seededAdmin("Omar");
    const text = await callRefused(who.token, "bulk_import_orders", { csv: "ref,date\nx,y" });
    expect(text).toContain("Nothing was imported");
    expect(text).toContain("missing order_ref");
  });

  it("refuses an order with too many lines, saying how to fix it", async () => {
    const who = await seededAdmin("Parveen");
    const lines = Array.from({ length: 26 }, (_, i) => `BIG-1,2026-03-01,${CUSTOMER},Product ${i},1`);
    expect(await callRefused(who.token, "bulk_import_orders", { csv: [HEADER, ...lines].join("\n") })).toContain("at most 25");
  });

  it("is for company admins only", async () => {
    const who = await seededAdmin("Qasim");
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
    expect(await callRefused(who.token, "bulk_import_orders", { csv: simpleOrders("MEM", 1) })).toContain("Forbidden");
  });

  it("get_import_status lists at most 10 failures and counts the rest", async () => {
    const who = await seededAdmin("Rubina");
    const csv = [HEADER, ...Array.from({ length: 14 }, (_, i) => `MANY-${i + 1},2026-03-01,nobody@example.com,${FLOUR},1`)].join("\n");
    const { importId, messages } = await prepareImport(who, csv);
    await deliver(messages);
    const status = (await callOk(who.token, "get_import_status", { import_id: importId })).structuredContent as { failures: unknown[]; more_failures: number };
    expect(status.failures).toHaveLength(10);
    expect(status.more_failures).toBe(4);
  });
});
