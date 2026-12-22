import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { inputRequired, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { upgradeUrl, upsellOn } from "../billing/gate";
import { companyUsage, currentMonth, resetsOn } from "../billing/usage";
import { BillingNotConfiguredError, priceFor } from "../billing/stripe";
import { argsHash, confirmCodec, type ConfirmPayload, supportsUrlElicitation, UPGRADE_LINK_TTL_SECONDS } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { getCompanyPlan, listPlans, PLAN_IDS } from "../tenant/plan";
import { WIDGETS } from "../widgets/resources";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";

/**
 * Step 20: the company's plan, from the chat.
 *
 * get_my_plan    read-only: the plan, this month's usage and the limit,
 *                drawn by the my-plan widget. No checkout inside it.
 * upgrade_plan   admins only. Opens Stripe Checkout OUTSIDE the chat: a
 *                URL-mode elicitation where the client supports it, else a
 *                link the user opens. It never changes the plan itself: only
 *                Stripe's webhook does, after payment. Never asks for card
 *                details. Neither tool is charged or blocked by the limit.
 */

const planOut = z.object({ plan_id: z.enum(PLAN_IDS), name: z.string(), monthly_calls: z.number().int(), background_work: z.boolean(), price_monthly: z.number() });
const myPlanOutput = z.object({
  plan: planOut,
  status: z.enum(["active", "canceled", "default"]).describe("default = the company has never bought a plan."),
  month: z.string(),
  used: z.number().int(),
  remaining: z.number().int(),
  resets_on: z.string(),
  plans: z.array(planOut).describe("Every plan, cheapest first."),
  can_upgrade: z.boolean().describe("Whether this user can upgrade here (an admin, below the top plan, in an app that offers upgrades)."),
});
const toOut = (p: { planId: (typeof PLAN_IDS)[number]; name: string; monthlyCalls: number; backgroundWork: boolean; priceMonthly: number }) => ({
  plan_id: p.planId,
  name: p.name,
  monthly_calls: p.monthlyCalls,
  background_work: p.backgroundWork,
  price_monthly: p.priceMonthly,
});

const upgradeInput = z.strictObject({ plan: z.enum(["team", "business"]).describe("The plan to move to.") });
const upgradeOutput = z.object({
  plan: z.enum(["team", "business"]),
  checkout_url: z.string().optional().describe("Opens Stripe Checkout in the browser. Give it to the user as a link; never open or fill it yourself."),
  expires_at: z.string().optional(),
  state: z.enum(["link", "opened"]),
});

export function registerBillingTools(server: McpServer, tenant: TenantContext): void {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Show my plan and usage",
      description:
        "Shows the signed-in user's company plan (Free, Team or Business), how many tool calls it has used this month, its monthly limit and when " +
        "the count starts again, plus the other plans. Use it for 'what's my plan?', 'how much have we used?', or after a 'Monthly limit reached' message. " +
        "In chat apps that show MCP Apps it opens a small plan screen. Read-only; never counts against the limit.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(myPlanOutput),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.myPlan.uri } },
    },
    async () => {
      let current, plans;
      try {
        current = await getCompanyPlan(tenant);
        plans = listPlans();
      } catch (error) {
        return databaseToolError(error);
      }
      const month = currentMonth();
      const used = await companyUsage(tenant).peek(month);
      const limit = current.plan.monthlyCalls;
      const canUpgrade = upsellOn() && tenant.role === "admin" && current.plan.planId !== "business";
      const out = {
        plan: toOut(current.plan),
        status: current.status,
        month,
        used,
        remaining: Math.max(limit - used, 0),
        resets_on: resetsOn(),
        plans: plans.map(toOut),
        can_upgrade: canUpgrade,
      };
      const text =
        `Plan: ${current.plan.name}${current.status === "canceled" ? " (subscription cancelled)" : ""}. ` +
        `Used ${used.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} tool calls in ${month}; the count starts again on ${out.resets_on}. ` +
        (current.plan.backgroundWork ? "Includes background imports and reports." : "Background imports and reports need a paid plan.") +
        (canUpgrade ? " An upgrade is available with upgrade_plan." : "");
      return { content: [{ type: "text", text }], structuredContent: out };
    },
  );

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Starts an upgrade of the signed-in user's company to the Team or Business plan. Company ADMINS only. It opens Stripe Checkout in the browser, " +
        "outside the chat, where the admin pays; never ask for card details in the chat. The plan changes only after Stripe confirms the payment: " +
        "check with get_my_plan afterwards. Use it when an admin asks to upgrade, or after a 'Monthly limit reached' message if they want more.",
      inputSchema: plainSchema(upgradeInput),
      outputSchema: plainSchema(upgradeOutput),
      // Starts a purchase (the user still decides on Stripe's page); changes nothing here by itself.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, ctx: ServerContext) => {
      if (tenant.role !== "admin") return toolError("Forbidden: only a company admin can change the plan. Ask an admin of your company.");
      if (!upsellOn()) return toolError("Forbidden: plan changes aren't offered in this app. Your company admin can manage the plan from Stockroom's website.");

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

      const url = await upgradeUrl(tenant, plan);
      if (!url) return toolError("Upgrades aren't set up on this server yet. Nothing was charged. Tell your administrator.");
      const name = plan === "team" ? "Team" : "Business";
      const message = `Open Stripe Checkout to upgrade your company to the ${name} plan. You'll pay on Stripe's page, not in this chat. The plan changes once Stripe confirms the payment.`;

      // URL-mode elicitation: the client asks the user, then opens Stripe in the browser.
      const codec = confirmCodec();
      if (codec && supportsUrlElicitation(ctx)) {
        const payload: ConfirmPayload = { tool: "upgrade_plan", args: await argsHash({ plan }) };
        const echoed = ctx.mcpReq.requestState<ConfirmPayload>();
        if (echoed !== undefined) {
          if (typeof echoed !== "object" || echoed.tool !== payload.tool || echoed.args !== payload.args) {
            return toolError("That checkout request was for a different plan. Nothing was changed. Ask to upgrade again.");
          }
          // The user has been through the Checkout page (or declined it). Either way the plan only changes on Stripe's word.
          return {
            content: [{ type: "text", text: `Checkout for the ${name} plan was offered. If the payment went through, the plan changes within seconds: check with get_my_plan.` }],
            structuredContent: { plan, state: "opened" as const },
          };
        }
        return inputRequired({
          inputRequests: { checkout: inputRequired.elicitUrl({ message, url }) },
          requestState: await codec.mint(payload, ctx),
        });
      }

      // The plain link: the user opens it themselves.
      const expiresAt = new Date(Date.now() + UPGRADE_LINK_TTL_SECONDS * 1000).toISOString();
      return {
        content: [{ type: "text", text: `${message} Give the user this link to open in their browser (it works for 15 minutes): ${url}` }],
        structuredContent: { plan, checkout_url: url, expires_at: expiresAt, state: "link" as const },
      };
    },
  );
}
