import { env } from "cloudflare:workers";
import { inSpan } from "../observability/trace";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { batchRows, CSV_COLUMNS, MAX_CSV_BYTES, MAX_LINES_PER_ORDER, MAX_ROWS, readOrderCsv } from "../imports/csv";
import type { ImportMessage } from "../imports/messages";
import { limitWrites } from "../state/limits";
import type { TenantContext } from "../tenant/context";
import { envelopeFor } from "../tenant/envelope";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";

/**
 * Step 12: background order imports.
 *
 * bulk_import_orders is the PRODUCER: it checks the file, records the import
 * in Neon, puts the rows on the order-imports queue in batches, and answers
 * at once with an import id. The Worker's queue consumer
 * (src/imports/consumer.ts) writes the orders later. get_import_status reads
 * the progress back from Neon, never from the queue.
 */

const INSERT_IMPORT = `
  INSERT INTO imports (org_id, import_id, started_by, total_rows, total_orders)
  VALUES ($1, $2::uuid, $3, $4, $5)`;
const MARK_UNQUEUED = `
  UPDATE imports SET status = 'refused', refused_reason = $3
   WHERE org_id = $1 AND import_id = $2::uuid`;
// Only the CALLER's own imports: another user's (or another company's) id is "not found".
const FIND_IMPORT = `
  SELECT status, total_rows, total_orders, refused_reason, to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
    FROM imports WHERE org_id = $1 AND import_id = $2::uuid AND started_by = $3`;
const COUNT_RESULTS = `
  SELECT count(*) FILTER (WHERE ok)::int AS imported, count(*) FILTER (WHERE NOT ok)::int AS failed
    FROM import_row_results WHERE org_id = $1 AND import_id = $2::uuid`;
const FIRST_FAILURES = `
  SELECT row_number, order_ref, reason
    FROM import_row_results WHERE org_id = $1 AND import_id = $2::uuid AND NOT ok
   ORDER BY row_number LIMIT $3`;

/** How many failed rows get_import_status lists; the rest are counted. */
const FAILURES_SHOWN = 10;
/** Messages per sendBatch call, well inside the Queues API's per-call limits (100 messages, 256 KB). */
const MESSAGES_PER_SEND = 20;

const importInput = z.strictObject({
  csv: z
    .string()
    .min(1)
    .max(MAX_CSV_BYTES)
    .describe(
      `The orders as CSV text: a header line naming exactly these columns, in any order: ${CSV_COLUMNS.join(", ")}. ` +
        "One row per order line; rows with the same order_ref make one order (same date and customer on each). " +
        `Dates are YYYY-MM-DD, quantity a whole number. At most ${MAX_ROWS} rows and ${MAX_CSV_BYTES / 1000} KB.`,
    ),
});
const importOutput = z.object({
  import_id: z.string().describe("Pass this to get_import_status to follow the import."),
  total_rows: z.number().int(),
  orders: z.number().int(),
  batches: z.number().int(),
});

const statusInput = z.strictObject({
  import_id: z.uuid().describe("The import_id bulk_import_orders returned."),
});
const statusOutput = z.object({
  import_id: z.string(),
  state: z.enum(["in_progress", "finished", "refused"]).describe("finished: every row has a result. refused: stopped before the end; see refused_reason."),
  total_rows: z.number().int(),
  rows_imported: z.number().int(),
  rows_failed: z.number().int(),
  rows_pending: z.number().int().describe("Rows not processed yet (or never, if refused)."),
  failures: z.array(z.object({ row: z.number().int(), order_ref: z.string().nullable(), reason: z.string() }))
    .describe(`The first ${FAILURES_SHOWN} failed rows, by CSV line number (the header is line 1).`),
  more_failures: z.number().int().describe("Failed rows not listed above."),
  refused_reason: z.string().nullable(),
  started_at: z.string(),
});
type Status = z.infer<typeof statusOutput>;

export function registerImportTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      description:
        "Imports many past or new sales orders at once from CSV text, in the background, for the signed-in user's company. Company admins only. " +
        "It checks the header and size, queues the rows, and returns an import_id straight away, BEFORE any order is saved. " +
        "Then call get_import_status with that id to see progress and which rows failed and why; tell the user the import is running meanwhile. " +
        "Customers and products must already exist (matched by email and exact product name); prices come from the catalog, not the file. " +
        "Use create_order for a single order. Importing the same file twice doesn't duplicate orders: rows whose order_ref already exists fail with a reason.",
      inputSchema: plainSchema(importInput),
      outputSchema: plainSchema(importOutput),
      // Writes (not read-only), only ADDS orders (not destructive). Not
      // idempotent: a second call starts a second import (its rows then fail
      // as duplicates, but it's still a second import).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv }) => {
      if (tenant.role !== "admin") {
        return toolError(
          `Forbidden: only company admins can import orders, and your role is "${tenant.role}". ` +
            "Ask an admin of your company, or record orders one at a time with create_order.",
        );
      }
      const limited = await limitWrites(tenant);
      if (limited) return limited;

      const read = readOrderCsv(csv);
      if (!read.ok) return toolError(`Nothing was imported. ${read.message}`);
      // An over-long order is refused up front: it couldn't be saved anyway,
      // and it would make one queue message bigger than a batch should be.
      const tooLong = findLongOrder(read.rows);
      if (tooLong) {
        return toolError(
          `Nothing was imported. Order ${tooLong.ref} has ${tooLong.lines} lines; an order can have at most ${MAX_LINES_PER_ORDER}. ` +
            "Split it into separate orders with their own order_ref.",
        );
      }

      const { batches, orders } = batchRows(read.rows);
      const importId = crypto.randomUUID();
      try {
        await forTenant(tenant, (tx) => tx.query(INSERT_IMPORT, [importId, tenant.userId, read.rows.length, orders]));
      } catch (error) {
        return databaseToolError(error);
      }

      // The tenant envelope, from the VERIFIED context: never from the CSV.
      const envelope = envelopeFor(tenant);
      const messages: MessageSendRequest<ImportMessage>[] = batches.map((rows, i) => ({
        body: { envelope, importId, batchNo: i + 1, rows },
        contentType: "json",
      }));
      try {
        for (let i = 0; i < messages.length; i += MESSAGES_PER_SEND) {
          const batch = messages.slice(i, i + MESSAGES_PER_SEND);
          await inSpan("queue.send", { "queue.name": "order-imports", "queue.messages": batch.length }, () => env.ORDER_IMPORTS.sendBatch(batch));
        }
      } catch (error) {
        // The import exists but not all its batches are queued, so it could
        // never finish. Close it with a reason instead of leaving it hanging.
        console.error("Queueing import batches failed", { orgId: tenant.orgId, importId, code: (error as { code?: string })?.code ?? "send_failed" });
        await forTenant(tenant, (tx) =>
          tx.query(MARK_UNQUEUED, [importId, "The import couldn't be queued completely. Rows not listed as imported were not imported; import them again."]),
        ).catch(() => {});
        return toolError(
          `The import ${importId} couldn't be queued completely. Check get_import_status for what was imported, then import the remaining rows again.`,
        );
      }

      const result = { import_id: importId, total_rows: read.rows.length, orders, batches: batches.length };
      return {
        content: [
          {
            type: "text",
            text:
              `Import ${importId} started: ${result.total_rows} rows in ${orders} orders, queued in ${result.batches} batches. ` +
              "Nothing is saved yet; the orders are written in the background. Call get_import_status with this import_id to follow it.",
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Shows the progress of an order import the signed-in user started with bulk_import_orders: rows imported, rows failed (the first few with their " +
        "CSV line number and reason), rows still pending, and whether it has finished. Call it again while state is in_progress; wait a few seconds between calls.",
      inputSchema: plainSchema(statusInput),
      outputSchema: plainSchema(statusOutput),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      let status: Status | null;
      try {
        status = await forTenant(tenant, async (tx) => {
          const [entry] = await tx.query<{ status: string; total_rows: number; refused_reason: string | null; created_at: string }>(FIND_IMPORT, [
            import_id,
            tenant.userId,
          ]);
          if (!entry) return null;
          const [counts] = await tx.query<{ imported: number; failed: number }>(COUNT_RESULTS, [import_id]);
          const failures = await tx.query<{ row_number: number; order_ref: string | null; reason: string }>(FIRST_FAILURES, [import_id, FAILURES_SHOWN]);
          const imported = counts?.imported ?? 0;
          const failed = counts?.failed ?? 0;
          const pending = Math.max(entry.total_rows - imported - failed, 0);
          return {
            import_id,
            state: entry.status === "refused" ? "refused" : pending === 0 ? "finished" : "in_progress",
            total_rows: entry.total_rows,
            rows_imported: imported,
            rows_failed: failed,
            rows_pending: pending,
            failures: failures.map((f) => ({ row: f.row_number, order_ref: f.order_ref, reason: f.reason })),
            more_failures: Math.max(failed - failures.length, 0),
            refused_reason: entry.refused_reason,
            started_at: entry.created_at,
          } satisfies Status;
        }, { readOnly: true });
      } catch (error) {
        return databaseToolError(error);
      }
      if (!status) {
        // The same answer for a made-up id, another user's or another company's.
        return toolError(`No import ${import_id} started by you. Check the import_id that bulk_import_orders returned.`);
      }
      return { content: [{ type: "text", text: statusText(status) }], structuredContent: status };
    },
  );
}

/** An order with more lines than one order may have, or null. */
function findLongOrder(rows: { order_ref: string }[]): { ref: string; lines: number } | null {
  const counts = new Map<string, number>();
  for (const r of rows) if (r.order_ref !== "") counts.set(r.order_ref, (counts.get(r.order_ref) ?? 0) + 1);
  for (const [ref, lines] of counts) if (lines > MAX_LINES_PER_ORDER) return { ref: ref.slice(0, 40), lines };
  return null;
}

function statusText(s: Status): string {
  const head =
    s.state === "in_progress"
      ? `Import ${s.import_id} is in progress: ${s.rows_imported} of ${s.total_rows} rows imported, ${s.rows_failed} failed, ${s.rows_pending} pending. Check again in a few seconds.`
      : s.state === "finished"
        ? `Import ${s.import_id} finished: ${s.rows_imported} of ${s.total_rows} rows imported, ${s.rows_failed} failed.`
        : `Import ${s.import_id} was stopped: ${s.refused_reason ?? "no reason recorded"} ${s.rows_imported} rows were imported, ${s.rows_failed} failed, ${s.rows_pending} not imported.`;
  if (s.failures.length === 0) return head;
  const list = s.failures.map((f) => `line ${f.row}${f.order_ref ? ` (${f.order_ref})` : ""}: ${f.reason}`).join("\n");
  return `${head}\nFailed rows:\n${list}${s.more_failures > 0 ? `\n...and ${s.more_failures} more failed rows.` : ""}`;
}
