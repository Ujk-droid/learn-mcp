import { z } from "zod";

/**
 * Step 13: what a report run is started with, and what an approval carries.
 *
 * The envelope is the step 7 tenant envelope, built by start_sales_report
 * from the verified token (envelopeFor). It says WHO and FOR WHICH COMPANY,
 * never a role: each step re-reads the current role from D1. Checked again
 * when the Workflow reads it, because params are data from outside the run.
 */
export const reportParamsSchema = z.strictObject({
  envelope: z.strictObject({ orgId: z.string(), userId: z.string(), requestId: z.string() }),
  runId: z.uuid(),
  year: z.number().int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** The event approve_report sends, and the one type the "wait for approval" step accepts. */
export const APPROVAL_EVENT = "approval";
export const approvalSchema = z.strictObject({
  approverUserId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  requestId: z.string().max(128),
});
export type Approval = z.infer<typeof approvalSchema>;

/** How long a saved report waits for an admin before the run ends as expired. */
export const APPROVAL_TIMEOUT = "7 days";
