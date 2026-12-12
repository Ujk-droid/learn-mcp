import { z } from "zod";
import { importRowSchema, ROWS_PER_MESSAGE } from "./csv";

/**
 * Step 12: ONE queue message = one batch of an import's rows (whole orders,
 * at most ROWS_PER_MESSAGE rows), wrapped in the step 7 tenant envelope.
 *
 * The envelope says WHO and FOR WHICH COMPANY, built from the verified token
 * by bulk_import_orders (envelopeFor). It never holds a role: the consumer
 * re-reads the user's current role right before writing. Nothing in the
 * message decides the company except the envelope: no CSV column can.
 *
 * Checked with this schema when it comes OFF the queue too, because a
 * message is data from outside the handler: strict objects, so an extra or
 * missing field is refused rather than half-used.
 */
export const importMessageSchema = z.strictObject({
  envelope: z.strictObject({ orgId: z.string(), userId: z.string(), requestId: z.string() }),
  importId: z.uuid(),
  batchNo: z.number().int().min(1).max(1000),
  rows: z.array(importRowSchema).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

/** The queue names, as wrangler.jsonc declares them. The step number keeps each step's messages its own. */
export const IMPORT_QUEUE = "learn-mcp-step-18-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-18-order-imports-dlq";
