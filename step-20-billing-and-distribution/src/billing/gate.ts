import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { confirmDestructive, sealUpgradeLink } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { type CompanyPlan, getCompanyPlan, nextPlan, type Plan } from "../tenant/plan";
import { companyUsage, currentMonth, resetsOn, type UsageCheck } from "./usage";

/**
 * Step 20: THE PLAN CHECK, run by the guard (src/security/guard.ts) at the
 * start of EVERY tool call, before the tool does anything:
 *
 *   1. Does the company's plan include this tool? Background work (bulk
 *      imports, reports) needs a paid plan.
 *   2. Is it a costly call (a report counts as REPORT_UNITS calls) that would
 *      use a large share of the monthly limit? Then the user confirms first,
 *      told exactly how much (form-mode elicitation, or the two-call fallback,
 *      reusing step 16's sealed confirmation).
 *   3. Count it in the company's usage object (src/billing/usage.ts). Over
 *      the limit: a clear, recoverable refusal, with an upgrade link that
 *      opens outside the chat (admins only, and only if BILLING_UPSELL is on).
 *
 * get_my_plan and upgrade_plan are never charged or blocked, so a company
 * at its limit can still see why and upgrade.
 */

/** Never charged or blocked. */
export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);
/** Need a plan with background work. */
export const BACKGROUND_TOOLS = new Set(["bulk_import_orders", "start_sales_report", "generate_sales_report"]);
/** How many calls a whole report counts as: it reads every order in its range. */
export const REPORT_UNITS = 150;
const COSTS: Record<string, number> = { start_sales_report: REPORT_UNITS, generate_sales_report: REPORT_UNITS };
/** Confirm first when one call uses at least this share of the monthly limit. */
export const CONFIRM_SHARE = 0.02;

/** Whether this deployment may show upgrade links (off for a ChatGPT directory listing; see DISTRIBUTION.md). */
export const upsellOn = () => String((env as unknown as { BILLING_UPSELL?: unknown }).BILLING_UPSELL ?? "on") !== "off";

type GateResult = { content: { type: "text"; text: string }[]; isError?: boolean } | Record<string, unknown>;

/** Returns null when the call may go ahead (and has been counted), or the result to send instead. */
export async function billingGate(tenant: TenantContext, tool: string, callbackArgs: unknown[]): Promise<GateResult | null> {
  if (FREE_TOOLS.has(tool)) return null;
  const { plan } = await getCompanyPlan(tenant);

  if (BACKGROUND_TOOLS.has(tool) && !plan.backgroundWork) {
    return refusal(
      `Not on your plan: ${tool} runs background work, which the ${plan.name} plan doesn't include. Nothing was started. ` +
        (await upgradeHint(tenant, plan)),
    );
  }

  const units = COSTS[tool] ?? 1;
  if (units > 1 && units / plan.monthlyCalls >= CONFIRM_SHARE) {
    // The SDK passes (args, ctx) to a tool with an input schema.
    const ctx = callbackArgs.at(-1) as ServerContext;
    const input = (callbackArgs.length > 1 ? callbackArgs[0] : {}) as Record<string, unknown>;
    const share = Math.round((units / plan.monthlyCalls) * 100);
    const confirm = await confirmDestructive(ctx, {
      tool,
      args: input,
      summary: `This uses ${units} of your company's ${plan.monthlyCalls.toLocaleString("en-US")} monthly tool calls on the ${plan.name} plan (${share}% of the month's limit).`,
      word: "USE",
      irreversible: false,
    });
    if (!confirm.confirmed) return confirm.result as GateResult;
  }

  const check = await companyUsage(tenant).consume(currentMonth(), units, plan.monthlyCalls);
  if (!check.ok) return limitReached(tenant, plan, check, units);
  return null;
}

async function limitReached(tenant: TenantContext, plan: Plan, check: UsageCheck, units: number): Promise<GateResult> {
  return refusal(
    `Monthly limit reached: your company has used ${check.used.toLocaleString("en-US")} of ${check.limit.toLocaleString("en-US")} tool calls ` +
      `on the ${plan.name} plan this month${units > 1 ? `, and this action needs ${units}` : ""}. Nothing was done. ` +
      `The count starts again on ${resetsOn()} (UTC). ` +
      (await upgradeHint(tenant, plan)),
  );
}

/** What to tell the user about upgrading: a sealed link for an admin, a pointer to an admin for a member, or nothing (upsell off). */
async function upgradeHint(tenant: TenantContext, plan: Plan): Promise<string> {
  const next = nextPlan(plan.planId);
  if (!upsellOn() || !next) return "Ask your company admin about the plan.";
  if (tenant.role !== "admin") return `Ask a company admin to upgrade to the ${capital(next)} plan.`;
  const url = await upgradeUrl(tenant, next);
  if (!url) return `An admin can upgrade with the upgrade_plan tool.`;
  return `To upgrade to the ${capital(next)} plan, open this link in your browser (Stripe Checkout, outside the chat; it works for 15 minutes): ${url}`;
}

/** The sealed upgrade link for this admin and company, or null if links aren't set up. */
export async function upgradeUrl(tenant: Pick<TenantContext, "orgId" | "userId">, plan: "team" | "business"): Promise<string | null> {
  const token = await sealUpgradeLink({ orgId: tenant.orgId, userId: tenant.userId, plan });
  return token ? `${env.BETTER_AUTH_URL}/billing/checkout?t=${encodeURIComponent(token)}` : null;
}

const capital = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const refusal = (text: string): GateResult => ({ content: [{ type: "text", text }], isError: true });

export type { CompanyPlan };
