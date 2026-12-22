import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import { confirmDestructive, sealUpgradeLink } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { type CompanyPlan, getCompanyPlan, nextPlan, type Plan } from "../tenant/plan";
import { companyUsage, currentMonth, resetsOn, type UsageCheck } from "./usage";

/**
 * Plan/usage gate (reused from Step 20). Runs at the start of EVERY tool call
 * (guard.ts) before the tool does anything:
 *  1. Plan includes this tool? (background-work tools require paid plan) — none in v1.
 *  2. Costly call? confirm first (elicitation / two-call fallback).
 *  3. Count against per-company monthly limit (Durable Object). Over limit => clear refusal + upgrade hint.
 * get_my_plan / upgrade_plan are never charged or blocked.
 */

export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);
/** v1 has no background-work tools; kept for future extras. */
export const BACKGROUND_TOOLS = new Set<string>([]);
export const REPORT_UNITS = 150;
const COSTS: Record<string, number> = {};
export const CONFIRM_SHARE = 0.02;

export const upsellOn = () => String((env as unknown as { BILLING_UPSELL?: unknown }).BILLING_UPSELL ?? "on") !== "off";

type GateResult = { content: { type: "text"; text: string }[]; isError?: boolean } | Record<string, unknown>;

export async function billingGate(tenant: TenantContext, tool: string, callbackArgs: unknown[]): Promise<GateResult | null> {
  if (FREE_TOOLS.has(tool)) return null;
  const { plan } = await getCompanyPlan(tenant);

  if (BACKGROUND_TOOLS.has(tool) && !plan.backgroundWork) {
    return refusal(`Not on your plan: ${tool} needs background work, which the ${plan.name} plan doesn't include. ` + (await upgradeHint(tenant, plan)));
  }

  const units = COSTS[tool] ?? 1;
  if (units > 1 && units / plan.monthlyCalls >= CONFIRM_SHARE) {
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
    `Monthly limit reached: your company has used ${check.used.toLocaleString("en-US")} of ${check.limit.toLocaleString("en-US")} tool calls on the ${plan.name} plan this month${units > 1 ? `, and this action needs ${units}` : ""}. Nothing was done. The count starts again on ${resetsOn()} (UTC). ` +
      (await upgradeHint(tenant, plan)),
  );
}

async function upgradeHint(tenant: TenantContext, plan: Plan): Promise<string> {
  const next = nextPlan(plan.planId);
  if (!upsellOn() || !next) return "Ask your company manager about the plan.";
  if (tenant.role !== "manager") return `Ask a company manager to upgrade to the ${capital(next)} plan.`;
  const url = await upgradeUrl(tenant, next);
  if (!url) return `A manager can upgrade with the upgrade_plan tool.`;
  return `To upgrade to the ${capital(next)} plan, open this link in your browser (Stripe Checkout, outside the chat; it works for 15 minutes): ${url}`;
}

export async function upgradeUrl(tenant: Pick<TenantContext, "orgId" | "userId">, plan: "team" | "business"): Promise<string | null> {
  const token = await sealUpgradeLink({ orgId: tenant.orgId, userId: tenant.userId, plan });
  return token ? `${env.BETTER_AUTH_URL}/billing/checkout?t=${encodeURIComponent(token)}` : null;
}

const capital = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const refusal = (text: string): GateResult => ({ content: [{ type: "text", text }], isError: true });

export type { CompanyPlan };
