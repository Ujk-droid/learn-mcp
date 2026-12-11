import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import worker from "../src/index";
import { batchRows, readOrderCsv } from "../src/imports/csv";
import { IMPORT_DLQ, IMPORT_QUEUE, type ImportMessage } from "../src/imports/messages";
import { withEnterpriseOwnerDb, withOwnerDb } from "./sales-helpers";

/**
 * Step 12 test helpers. The consumer is driven DIRECTLY with batches built
 * here (createMessageBatch), not through the real local queue, so each test
 * decides exactly which messages arrive, how often and in what order:
 * a duplicate delivery is just the same message sent twice.
 */

export const CUSTOMER = "orders@kestrel.example.com";
export const FLOUR = "Sourdough Flour 16kg";
export const HEADER = "order_ref,order_date,customer_email,product,quantity";

/**
 * Records an import the way bulk_import_orders does (as the owner here, as
 * test setup) and returns its queue messages, without sending them.
 */
export async function prepareImport(
  who: { orgId: string; userId: string },
  csv: string,
  options: { enterprise?: boolean } = {},
): Promise<{ importId: string; messages: ImportMessage[] }> {
  const read = readOrderCsv(csv);
  if (!read.ok) throw new Error(read.message);
  const { batches, orders } = batchRows(read.rows);
  const importId = crypto.randomUUID();
  const withDb = options.enterprise ? withEnterpriseOwnerDb : withOwnerDb;
  await withDb((db) =>
    db.query("INSERT INTO imports (org_id, import_id, started_by, total_rows, total_orders) VALUES ($1, $2, $3, $4, $5)", [
      who.orgId,
      importId,
      who.userId,
      read.rows.length,
      orders,
    ]),
  );
  const envelope = { orgId: who.orgId, userId: who.userId, requestId: crypto.randomUUID() };
  return { importId, messages: batches.map((rows, i) => ({ envelope, importId, batchNo: i + 1, rows })) };
}

let nextId = 0;

/** Delivers these bodies to the Worker's queue() handler as one batch; returns what it acked and retried. */
export async function deliver(bodies: unknown[], options: { deadLetter?: boolean; attempts?: number } = {}) {
  const batch = createMessageBatch(
    options.deadLetter ? IMPORT_DLQ : IMPORT_QUEUE,
    bodies.map((body) => ({ id: `msg-${++nextId}`, timestamp: Date.now(), attempts: options.attempts ?? 1, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks.length, retried: result.retryMessages.length, result };
}

/** An import's orders and row results, straight from Neon (as the owner). */
export async function importRows(orgId: string, importId: string, options: { enterprise?: boolean } = {}) {
  const withDb = options.enterprise ? withEnterpriseOwnerDb : withOwnerDb;
  return withDb(async (db) => {
    const orders = (await db.query("SELECT order_ref, import_row FROM orders WHERE org_id = $1 AND import_id = $2 ORDER BY import_row", [orgId, importId])).rows;
    const results = (
      await db.query("SELECT row_number, ok, reason FROM import_row_results WHERE org_id = $1 AND import_id = $2 ORDER BY row_number", [orgId, importId])
    ).rows as { row_number: number; ok: boolean; reason: string | null }[];
    const [entry] = (await db.query("SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows;
    return { orders, results, entry: entry as { status: string; refused_reason: string | null } | undefined };
  });
}

/** n simple, valid one-line orders for the tiny catalog: IMP-<tag>-1 ... */
export function simpleOrders(tag: string, n: number, date = "2026-03-10"): string {
  const lines = Array.from({ length: n }, (_, i) => `IMP-${tag}-${i + 1},${date},${CUSTOMER},${FLOUR},${i + 1}`);
  return [HEADER, ...lines].join("\n");
}
