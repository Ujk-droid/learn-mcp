import { forTenant, type TenantQuery } from "../db/client";
import { PLAN_STOPPED_REASON, planAllowsBackgroundWork } from "../tenant/plan";
import { recheckEnvelope } from "../tenant/envelope";
import { tenantForService } from "../tenant/context";
import type { EventActor } from "../events/outbox";
import { publishSoon } from "../events/publish";
import { insertOrder, type OrderRefusal } from "../tools/create-order";
import { todayUtc } from "../tools/dates";
import { checkOrderRows, type ImportRow } from "./csv";
import { importMessageSchema, type ImportMessage } from "./messages";

/**
 * Step 12: the Worker's queue consumer, in the same Worker that serves /mcp.
 *
 * Delivery is AT LEAST ONCE: a message can arrive twice, or two copies at
 * the same moment. So each message is ONE transaction that writes its
 * orders AND one result per row together, and a row that already has a
 * result is skipped. A redelivery therefore changes nothing; two racing
 * copies collide on import_row_results' primary key, one rolls back and
 * retries, then finds the rows done.
 *
 * What is retried, and what isn't:
 *   - BAD DATA never throws: an unknown customer, a bad date, a taken
 *     order_ref become failed rows with a reason, and the message is acked.
 *     Retrying can't fix them.
 *   - Anything that THROWS is infrastructure (the database or D1 unreachable,
 *     two copies racing), so the message is retried with a growing delay.
 *     After max_retries (wrangler.jsonc) it goes to the dead-letter queue,
 *     whose consumer below marks its rows failed so the import still finishes.
 *   - A malformed message is acked and logged: retrying can't fix it either.
 */
export async function consumeImports(batch: MessageBatch<unknown>): Promise<void> {
  // Step 18: by suffix, so staging's dead-letter queue counts too.
  const deadLetters = batch.queue.endsWith("-dlq");
  for (const message of batch.messages) {
    try {
      if (deadLetters) await failDeadLetter(message.body);
      else await processImportMessage(message.body);
      message.ack();
    } catch (error) {
      // Only the code and the attempt: never rows, SQL or connection details.
      console.error("Import batch failed; retrying", { queue: batch.queue, code: codeOf(error), attempts: message.attempts });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

/** 10 s, 20 s, 40 s, then 60 s: a database blip usually passes in seconds. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(10 * 2 ** Math.max(attempts - 1, 0), 60);
}

export type MessageOutcome = "imported" | "already_done" | "refused" | "not_found" | "malformed";

/** One message of the order-imports queue. Exported for the tests. */
export async function processImportMessage(body: unknown): Promise<MessageOutcome> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error("Import message malformed; dropped", { queue: "order-imports" });
    return "malformed";
  }
  const message = parsed.data;

  // AUTHORITY AT RUN TIME. The user may have been removed or demoted since
  // they started the import, so read their CURRENT membership and role now,
  // right before writing, exactly as a new request would.
  const recheck = await recheckEnvelope(message.envelope);
  if (!recheck.ok) {
    await refuseImport(message, "The user who started this import is no longer a member of the company, so the remaining rows were not imported.");
    return "refused";
  }
  if (recheck.tenant.role !== "admin") {
    await refuseImport(message, "The user who started this import is no longer a company admin, so the remaining rows were not imported.");
    return "refused";
  }
  const tenant = recheck.tenant;
  // Step 20: the company's CURRENT plan must still include background work.
  if (!(await planAllowsBackgroundWork(tenant))) {
    await refuseImport(message, `${PLAN_STOPPED_REASON} The remaining rows were not imported.`);
    return "refused";
  }

  // The company comes from the re-checked envelope; forTenant sets it for this
  // transaction and routes a dedicated company to its own database.
  const outcome = await forTenant(tenant, async (tx): Promise<MessageOutcome> => {
    // The import must belong to THIS company: another company's import id is
    // invisible under row-level security and simply isn't found.
    const [entry] = await tx.query<{ status: string }>(FIND_IMPORT, [message.importId]);
    if (!entry) {
      console.error("Import message names an import this company doesn't have; dropped", { orgId: tenant.orgId });
      return "not_found";
    }
    if (entry.status === "refused") return "refused";

    const done = new Set(
      (await tx.query<{ row_number: number }>(DONE_ROWS, [message.importId, message.rows.map((r) => r.row)])).map((r) => r.row_number),
    );
    const results: RowResult[] = [];
    for (const lines of ordersOf(message.rows)) {
      // A redelivery: this order's rows were recorded (and the order saved)
      // in an earlier, committed transaction. Nothing to do.
      if (lines.every((l) => done.has(l.row))) continue;
      results.push(...(await importOrder(tx.query, message.envelope, message.importId, lines)));
    }
    if (results.length === 0) return "already_done";
    await tx.query(INSERT_RESULTS, [
      message.importId,
      results.map((r) => r.row),
      results.map((r) => r.ok),
      results.map((r) => r.orderRef),
      results.map((r) => r.reason),
    ]);
    return "imported";
  });
  // Step 15: the batch's order.created events committed with its orders; nudge the publisher.
  if (outcome === "imported") await publishSoon(tenant);
  return outcome;
}

/**
 * The dead-letter queue: messages that failed every retry. Their rows are
 * recorded as failed (those not already recorded), so the import finishes
 * and the user knows exactly which rows to send again. Bookkeeping only,
 * with no person behind it, so it runs under the service identity and
 * never writes an order.
 */
export async function failDeadLetter(body: unknown): Promise<void> {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) {
    console.error("Dead-letter message malformed; dropped", { queue: "order-imports-dlq" });
    return;
  }
  const message = parsed.data;
  const service = await tenantForService(message.envelope.orgId);
  if (!service) {
    console.error("Dead-letter message for a company this server can't reach; dropped", { orgId: message.envelope.orgId });
    return;
  }
  const reason = "This row couldn't be processed after several attempts (the database was unavailable). Import it again.";
  await forTenant(service, async (tx) => {
    const [entry] = await tx.query(FIND_IMPORT, [message.importId]);
    if (!entry) return;
    await tx.query(INSERT_RESULTS + " ON CONFLICT DO NOTHING", [
      message.importId,
      message.rows.map((r) => r.row),
      message.rows.map(() => false),
      message.rows.map((r) => clipRef(r.order_ref)),
      message.rows.map(() => reason),
    ]);
  });
  console.log("Dead-lettered import batch recorded as failed", { orgId: message.envelope.orgId, importId: message.importId, actor: service.userId });
}

// ---------------------------------------------------------------------------

const FIND_IMPORT = `SELECT status FROM imports WHERE org_id = $1 AND import_id = $2::uuid`;
const DONE_ROWS = `SELECT row_number FROM import_row_results WHERE org_id = $1 AND import_id = $2::uuid AND row_number = ANY($3::int[])`;
const INSERT_RESULTS = `
  INSERT INTO import_row_results (org_id, import_id, row_number, ok, order_ref, reason)
  SELECT $1, $2::uuid, r.row_number, r.ok, r.order_ref, r.reason
    FROM unnest($3::int[], $4::bool[], $5::text[], $6::text[]) AS r(row_number, ok, order_ref, reason)`;
const REFUSE_IMPORT = `
  UPDATE imports SET status = 'refused', refused_reason = $3
   WHERE org_id = $1 AND import_id = $2::uuid AND status = 'queued'`;

interface RowResult {
  row: number;
  ok: boolean;
  orderRef: string | null;
  reason: string | null;
}

/** The message's rows grouped back into orders (bulk_import_orders sends whole orders). */
function ordersOf(rows: ImportRow[]): ImportRow[][] {
  const orders = new Map<string, ImportRow[]>();
  for (const row of rows) {
    const key = row.order_ref === "" ? `\u0000row-${row.row}` : row.order_ref;
    orders.set(key, [...(orders.get(key) ?? []), row]);
  }
  return [...orders.values()];
}

/** Checks and saves ONE order; returns a result for each of its rows. */
async function importOrder(query: TenantQuery, actor: EventActor, importId: string, lines: ImportRow[]): Promise<RowResult[]> {
  const failAll = (reason: string): RowResult[] => lines.map((l) => ({ row: l.row, ok: false, orderRef: clipRef(l.order_ref), reason }));
  const checked = checkOrderRows(lines, todayUtc());
  if (!checked.ok) return failAll(checked.reason);

  // The events' actor is the user who started the import (re-checked above), with their request id.
  const saved = await insertOrder(query, checked, actor, { importId, importRow: lines[0]!.row });
  if (!saved.ok) return failAll(rowReason(saved.refusal));
  return lines.map((l) => ({ row: l.row, ok: true, orderRef: checked.order_ref, reason: null }));
}

/** The consumer's wording of a refusal: for the user reading the import's failed rows. */
function rowReason(refusal: OrderRefusal): string {
  switch (refusal.kind) {
    case "unknown_customer":
      return `No customer with the email ${refusal.email.slice(0, 120)} in your company. Add the customer first, or fix the address.`;
    case "unknown_products":
      return `Not in your catalog: ${refusal.names.map((n) => `"${n.slice(0, 60)}"`).join(", ").slice(0, 200)}. Names must match exactly.`;
    case "ref_taken":
      return `An order with the reference ${refusal.ref} already exists, so this one was skipped.`;
  }
}

/**
 * Marks an import refused, so this and every later message of it stops.
 * Written under the service identity: the user's own access is what was just
 * found gone, and recording that is bookkeeping, not an action for them.
 */
async function refuseImport(message: ImportMessage, reason: string): Promise<void> {
  const service = await tenantForService(message.envelope.orgId);
  if (!service) return;
  await forTenant(service, (tx) => tx.query(REFUSE_IMPORT, [message.importId, reason]));
  // The audit line: which company, which import, why, and who acted.
  console.log("Import refused at run time", { orgId: message.envelope.orgId, importId: message.importId, actor: service.userId, reason });
}

/** order_ref is stored with a failed row only if it fits the column. */
const clipRef = (ref: string): string | null => (ref === "" ? null : ref.slice(0, 40));

const codeOf = (error: unknown): string =>
  (error as { code?: string })?.code ?? (error instanceof Error ? error.name : "unknown");
