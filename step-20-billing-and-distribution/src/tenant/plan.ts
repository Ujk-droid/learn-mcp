import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "./context";
import { tenantKey } from "./keys";

/**
 * Step 20: the company's PLAN, read on every tool call (src/security/guard.ts).
 *
 * The CATALOGUE (the three plans, their limits and prices) is here, in code,
 * so a price or limit change is a reviewed commit, and the connector reads no
 * table shared between companies (npm run check:roles). Each company's plan,
 * WITH its limits, is stored in Neon (company_plans), changed only by the
 * Stripe webhook, which copies the limits from this catalogue; a custom deal
 * is a change to that company's row. A company with no row is on
 * DEFAULT_PLAN (wrangler.jsonc: "free"; the tests use "business").
 * Cached in KV for up to 60 seconds under the company's own key, like the
 * settings; the webhook drops the cached copy as soon as it changes a plan.
 */

export const PLAN_IDS = ["free", "team", "business"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export const planSchema = z.object({
  planId: z.enum(PLAN_IDS),
  name: z.string(),
  monthlyCalls: z.number().int().positive(),
  backgroundWork: z.boolean(),
  priceMonthly: z.number(),
});
export type Plan = z.infer<typeof planSchema>;

/** The catalogue. Limits sized to cover Cloudflare and Neon costs per company (DISTRIBUTION.md). */
export const PLANS: Record<PlanId, Plan> = {
  free: { planId: "free", name: "Free", monthlyCalls: 300, backgroundWork: false, priceMonthly: 0 },
  team: { planId: "team", name: "Team", monthlyCalls: 3000, backgroundWork: true, priceMonthly: 29 },
  business: { planId: "business", name: "Business", monthlyCalls: 20000, backgroundWork: true, priceMonthly: 99 },
};

const companyPlanSchema = z.object({ plan: planSchema, status: z.enum(["active", "canceled", "default"]) });
export type CompanyPlan = z.infer<typeof companyPlanSchema>;

const CACHE_TTL_SECONDS = 60;
const cacheKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "plan");

type PlanRow = { plan_id: string; monthly_calls: number; background_work: boolean; status: string };
const SELECT_COMPANY_PLAN = `SELECT plan_id, monthly_calls, background_work, status FROM company_plans WHERE org_id = $1`;

/** The plan a company with no row is on. Fails closed to "free" if the setting is missing or odd. */
export const defaultPlanId = (): PlanId => {
  const configured = String((env as unknown as { DEFAULT_PLAN?: unknown }).DEFAULT_PLAN ?? "free");
  return (PLAN_IDS as readonly string[]).includes(configured) ? (configured as PlanId) : "free";
};

/** The company's current plan: from the cache if it has a valid copy, else from Neon (then cached). */
export async function getCompanyPlan(ctx: Pick<TenantContext, "orgId" | "tier" | "database">): Promise<CompanyPlan> {
  const cached = companyPlanSchema.safeParse(await env.TENANT_CACHE.get(cacheKey(ctx), "json"));
  if (cached.success) return cached.data;

  const [row] = await forTenant(ctx, (tx) => tx.query<PlanRow>(SELECT_COMPANY_PLAN), { readOnly: true });
  const result: CompanyPlan = row
    ? {
        // The name and price from the catalogue; the LIMITS from the company's own row.
        plan: planSchema.parse({ ...PLANS[row.plan_id as PlanId], monthlyCalls: Number(row.monthly_calls), backgroundWork: row.background_work }),
        status: row.status === "canceled" ? "canceled" : "active",
      }
    : { plan: PLANS[defaultPlanId()], status: "default" };
  await env.TENANT_CACHE.put(cacheKey(ctx), JSON.stringify(result), { expirationTtl: CACHE_TTL_SECONDS });
  return result;
}

/** Every plan, cheapest first, for get_my_plan. */
export const listPlans = (): Plan[] => PLAN_IDS.map((id) => PLANS[id]);

/** Drops the cached plan, after the webhook changed it (AFTER the commit, as with settings). */
export async function forgetPlan(ctx: Pick<TenantContext, "orgId">): Promise<void> {
  await env.TENANT_CACHE.delete(cacheKey(ctx));
}

/** The next plan up, for an upgrade link; null on the top plan. */
export function nextPlan(planId: PlanId): Exclude<PlanId, "free"> | null {
  if (planId === "free") return "team";
  if (planId === "team") return "business";
  return null;
}

/**
 * Step 20: AUTHORITY AT RUN TIME, for the plan. Background work (an import's
 * next batch, a report's next step) checks the company's CURRENT plan right
 * before it acts, as it re-checks the user's role: if the subscription was
 * cancelled while the work waited in a queue, it stops there, with a clear
 * reason, instead of finishing on a plan the company no longer has.
 */
export async function planAllowsBackgroundWork(ctx: Pick<TenantContext, "orgId" | "tier" | "database">): Promise<boolean> {
  return (await getCompanyPlan(ctx)).plan.backgroundWork;
}

export const PLAN_STOPPED_REASON =
  "The company's plan no longer includes background imports and reports (the subscription was cancelled or downgraded), so the work stopped here.";
