import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  approvalSchema,
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  reportParamsSchema,
  SIZE_EVENT,
  SIZE_INPUT_KEY,
  SIZE_TIMEOUT,
  sizeAnswerSchema,
  type Approval,
} from "./params";
import { askToConfirm, cancelRunAsService, checkConfirmation, checkStarter, finishRun, measureSize, publish, readPage, saveReport } from "./store";
import { buildReport, type PagePartial } from "./summary";

/**
 * Step 13: generate_sales_report, a Cloudflare Workflow defined and bound in
 * the same Worker that serves /mcp (wrangler.jsonc "workflows").
 *
 * DURABLE EXECUTION. Each `step.do` is a named step whose RESULT IS SAVED.
 * If the Worker crashes or is redeployed mid-run, the run starts again from
 * the top of run(), but every step that already finished returns its saved
 * result instead of running again, so the job resumes where it stopped.
 * That is also why run() itself must do nothing outside a step except
 * decide what to do next: anything else would happen again on every resume.
 *
 * The steps, in order:
 *   check access          the starter is still a member (re-read from D1)
 *   measure size          (step 14) counts the orders, for "page N of M"
 *   ask to confirm size   (step 14, a task spanning more than a year) the
 *                         task goes to input_required, the run SLEEPS until
 *                         tasks/update delivers the answer (or a day passes),
 *                         then "check confirmation" re-checks the user is
 *                         STILL a member before reading anything
 *   read orders page N    one page of the year's orders, saved as a small aggregate
 *   compute summary       merges the pages into the report (pure)
 *   save report           stores it in Neon; the run now awaits approval
 *   wait for approval     the instance SLEEPS (no CPU, no cost) until approve_report
 *                         sends the event, or 7 days pass
 *   publish               re-checks the approver is STILL an admin and the
 *                         starter STILL a member, then publishes
 * A refusal, a failure after retries, or a timeout ends the run with a
 * status and a reason the user can read (finishRun).
 */

/** Database steps: retried 3 times, 5 s then 10 s then 20 s apart, each try at most 1 minute. */
const DB_STEP = { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" } as const;

/** A runaway guard: 2,000 pages x 200 orders = 400,000 orders in one year. */
const MAX_PAGES = 2_000;

export type ReportOutcome = { status: "published" | "refused" | "failed" | "expired" | "cancelled"; reason?: string };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, unknown> {
  async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep): Promise<ReportOutcome> {
    // Params come from start_sales_report, built from the verified token.
    // Checked anyway: a run with params of the wrong shape does nothing.
    const params = reportParamsSchema.parse(event.payload);

    const end = async (status: "refused" | "failed" | "expired", reason: string): Promise<ReportOutcome> => {
      await step.do(`mark ${status}`, DB_STEP, () => finishRun(params, status, reason));
      return { status, reason };
    };
    // Step 14: the run stops here and the task ends as cancelled, with a reason.
    const cancel = async (reason: string): Promise<ReportOutcome> => {
      await step.do("mark cancelled", DB_STEP, () => cancelRunAsService(params, reason));
      return { status: "cancelled", reason };
    };

    try {
      const access = await step.do("check access", DB_STEP, () => checkStarter(params));
      if (!access.ok) return await end("refused", access.reason);

      const size = await step.do("measure size", DB_STEP, () => measureSize(params));
      if ("refused" in size) return await end("refused", size.refused);

      // Step 14: a task covering more than one year asks first, and waits.
      if (params.asksToConfirm) {
        const asked = await step.do("ask to confirm size", DB_STEP, () => askToConfirm(params, SIZE_INPUT_KEY));
        if (!asked.ok) return await end("refused", asked.reason);
        let answer;
        try {
          const received = await step.waitForEvent("wait for size confirmation", { type: SIZE_EVENT, timeout: SIZE_TIMEOUT });
          answer = sizeAnswerSchema.safeParse(received.payload);
        } catch {
          // waitForEvent only throws when its timeout passes.
          return await cancel("Nobody confirmed the report's size within a day, so it was cancelled.");
        }
        if (!answer.success) return await cancel("The size confirmation was malformed, so the report was cancelled.");
        const confirmed = answer.data;
        const outcome = await step.do("check confirmation", DB_STEP, () => checkConfirmation(params, confirmed));
        if (!outcome.go) return await cancel(outcome.reason);
      }

      const pages: PagePartial[] = [];
      let after = "0";
      for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await step.do(`read orders page ${page}`, DB_STEP, () => readPage(params, after, page, size.pages));
        if ("refused" in result) return await end("refused", result.refused);
        pages.push(result);
        if (!result.full || result.lastOrderId === null) break;
        after = result.lastOrderId;
      }

      const report = await step.do("compute summary", async () => buildReport(params.year, pages, params.toYear));
      const saved = await step.do("save report", DB_STEP, () => saveReport(params, report));
      if (!saved.ok) return await end("refused", saved.reason);

      let approval: Approval;
      try {
        const received = await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
        const parsed = approvalSchema.safeParse(received.payload);
        if (!parsed.success) return await end("refused", "The approval was malformed, so the report was not published.");
        approval = parsed.data;
      } catch {
        // waitForEvent only throws when its timeout passes.
        return await end("expired", `Nobody approved the report within ${APPROVAL_TIMEOUT}. Start a new report if it is still needed.`);
      }

      const published = await step.do("publish", DB_STEP, () => publish(params, approval));
      if (published.status === "refused") return await end("refused", published.reason);
      return { status: "published" };
    } catch (error) {
      // A step failed after all its retries (or the run itself broke). Record
      // a plain reason for the user, then rethrow so the instance shows
      // "errored" in the dashboard with the real error for the developer.
      const { orgId } = params.envelope;
      const { runId } = params;
      console.error("Report run failed", { orgId, runId, code: (error as Error)?.name ?? "unknown" });
      await end("failed", "A step of the report job kept failing (the database may have been unavailable). Start a new report.");
      throw error;
    }
  }
}
