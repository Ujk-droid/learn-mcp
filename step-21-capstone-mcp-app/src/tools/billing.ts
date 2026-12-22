import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { companyUsage, currentMonth, resetsOn } from "../billing/usage";
import { upgradeUrl, upsellOn } from "../billing/gate";
import { BillingNotConfiguredError, priceFor } from "../billing/stripe";
import { getCompanyPlan, listPlans, PLAN_IDS, type Plan } from "../tenant/plan";
import type { TenantContext } from "../tenant/context";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { WIDGETS } from "../widgets/resources";

const planOut = z.object({
  plan_id: z.enum(PLAN_IDS),
  name: z.string(),
  monthly_calls: z.number().int().positive(),
  background_work: z.boolean(),
  price_monthly: z.number(),
});
const toOut = (plan: Plan) => ({
  plan_id: plan.planId,
  name: plan.name,
  monthly_calls: plan.monthlyCalls,
  background_work: plan.backgroundWork,
  price_monthly: plan.priceMonthly,
});

const upgradeInput = z.strictObject({ plan: z.enum(["team", "business"]).describe("The paid plan to upgrade to.") });
const upgradeOutput = z.object({
  checkout_url: z.string().describe("Stripe Checkout link, valid for 15 minutes; open it in a browser."),
  plan: z.string(),
});

export function registerBillingTools(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get my company's plan",
      description: "Shows the signed-in user's company plan, monthly tool-call limit and usage this month. Read-only and never counted against the limit.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(z.object({
        plan: planOut,
        status: z.string(),
        month: z.string(),
        used: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
        resets_on: z.string(),
        plans: z.array(planOut),
        can_upgrade: z.boolean(),
      })),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.myPlan.uri } },
    },
    async () => {
      let current;
      try {
        current = await getCompanyPlan(tenant);
      } catch (error) {
        return databaseToolError(error);
      }
      const month = currentMonth();
      const used = await companyUsage(tenant).peek(month);
      const limit = current.plan.monthlyCalls;
      const canUpgrade = upsellOn() && tenant.role === "manager" && current.plan.planId !== "business";
      const out = {
        plan: toOut(current.plan),
        status: current.status,
        month,
        used,
        remaining: Math.max(limit - used, 0),
        resets_on: resetsOn(),
        plans: listPlans().map(toOut),
        can_upgrade: canUpgrade,
      };
      const text =
        `Plan: ${current.plan.name}${current.status === "canceled" ? " (subscription cancelled)" : ""}. ` +
        `Used ${used} of ${limit} tool calls in ${month}; the count starts again on ${out.resets_on}.` +
        (canUpgrade ? " A manager can upgrade with upgrade_plan." : "");
      return { content: [{ type: "text" as const, text }], structuredContent: out };
    },
  );

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description: "Starts an upgrade of the signed-in user's company to Team or Business. Company managers only. Returns a Stripe test-mode Checkout link to open in a browser; card details are never entered in chat and the plan changes only after Stripe confirms payment.",
      inputSchema: plainSchema(upgradeInput),
      outputSchema: plainSchema(upgradeOutput),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }) => {
      if (tenant.role !== "manager") return toolError("Forbidden: only a company manager can change the plan. Ask a manager of your company.");
      if (!upsellOn()) return toolError("Forbidden: plan changes aren't offered in this app. Your company manager can manage the plan from Stockroom's website.");
      let current;
      try {
        current = await getCompanyPlan(tenant);
      } catch (error) {
        return databaseToolError(error);
      }
      const order = PLAN_IDS.indexOf(plan) - PLAN_IDS.indexOf(current.plan.planId);
      if (order <= 0) return toolError(`Your company is already on the ${current.plan.name} plan${order < 0 ? ", which is above that" : ""}. Nothing to do.`);
      try {
        priceFor(plan);
      } catch (error) {
        if (error instanceof BillingNotConfiguredError) return toolError("Upgrades aren't set up on this server yet (no Stripe price). Nothing was charged. Tell your administrator.");
        throw error;
      }
      const checkoutUrl = await upgradeUrl(tenant, plan);
      if (!checkoutUrl) return toolError("An upgrade link couldn't be created right now. Nothing was charged. Try again in a few minutes.");
      return {
        content: [{ type: "text" as const, text: `Open this Stripe test-mode Checkout link in a browser to upgrade to ${plan}: ${checkoutUrl}` }],
        structuredContent: { checkout_url: checkoutUrl, plan },
      };
    },
  );
}
