import { z } from "zod";

/**
 * Step 13: what a report run is started with, and what an approval carries.
 *
 * The envelope is the step 7 tenant envelope, built by start_sales_report
 * from the verified token (envelopeFor). It says WHO and FOR WHICH COMPANY,
 * never a role: each step re-reads the current role from D1. Checked again
 * when the Workflow reads it, because params are data from outside the run.
 */
export const reportParamsSchema = z
  .strictObject({
    envelope: z.strictObject({ orgId: z.string(), userId: z.string(), requestId: z.string() }),
    runId: z.uuid(),
    // Step 14: a report covers the years `year` to `toYear` (the same year for one year).
    year: z.number().int().min(2000).max(2100),
    toYear: z.number().int().min(2000).max(2100),
    // Step 14: true when the run must ask the user to confirm its size before
    // reading (a task covering more than one year). The fallback tool asks
    // with a second call instead, before the run starts.
    asksToConfirm: z.boolean(),
  })
  .refine((p) => p.toYear >= p.year, { message: "toYear must not be before year" });
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** The event approve_report sends, and the one type the "wait for approval" step accepts. */
export const APPROVAL_EVENT = "approval";
export const approvalSchema = z.strictObject({
  approverUserId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  requestId: z.string().max(128),
});
export type Approval = z.infer<typeof approvalSchema>;

/**
 * Step 14: the size question. The task asks it as an input request with this
 * key; tasks/update delivers the answer to the run as this event.
 */
export const SIZE_INPUT_KEY = "confirm_size";
export const SIZE_EVENT = "size_confirmation";
export const SIZE_TIMEOUT = "1 day";
export const sizeAnswerSchema = z.strictObject({
  userId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  confirm: z.boolean(),
});
export type SizeAnswer = z.infer<typeof sizeAnswerSchema>;

/** How long a saved report waits for an admin before the run ends as expired. */
export const APPROVAL_TIMEOUT = "7 days";
