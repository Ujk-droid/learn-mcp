import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ROLES } from "../auth/options";
import type { TenantContext } from "../tenant/context";
import { inviteMember, listMyCompanies, removeMember } from "../tenant/members";
import { getSettings, settingsSchema, updateSettings } from "../tenant/settings";
import { limitWrites } from "../state/limits";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { confirmationFields, confirmDestructive, withConfirmation } from "../security/confirm";

/**
 * Step 07's company tools. None takes a company or user id: every one acts
 * on the company this connection speaks for (from the verified token), and
 * the admin-only ones check the role read from D1 for THIS request.
 */

const adminOnly = (tenant: TenantContext, what: string) =>
  toolError(
    `Forbidden: only company admins can ${what}, and your role is "${tenant.role}". Ask an admin of your company if you need this.`,
  );

const email = z.string().trim().toLowerCase().email().max(254).describe("The person's email address, e.g. sam@example.com.");

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function registerCompanyTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists every company the signed-in user belongs to, with their role in each, and marks the one this connection works in. " +
        "A connection always works in ONE company. To work in another, the user disconnects and reconnects this app, " +
        "choosing that company when they sign in. No tool switches company.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(
        z.object({ companies: z.array(z.object({ name: z.string(), role: z.enum(ROLES), current: z.boolean() })) }),
      ),
      annotations: READ,
    },
    async () => {
      const companies = await listMyCompanies(tenant);
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? ", this connection" : ""}`);
      const text =
        `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}` +
        (companies.length > 1 ? "\nTo work in another one, disconnect and reconnect this app and choose it when you sign in." : "");
      return { content: [{ type: "text", text }], structuredContent: { companies } };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Returns the signed-in user's company settings: its currency, the month its financial year starts, " +
        "and the order total at or above which an order counts as large. Use it before quoting amounts, fiscal periods or 'large orders'.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(settingsSchema),
      annotations: READ,
    },
    async () => {
      try {
        const { settings, source } = await getSettings(tenant);
        const text =
          `Currency ${settings.currency}, financial year starts in month ${settings.fiscalYearStartMonth}, ` +
          `large orders from ${settings.salesThreshold}, monthly sales alert at ${settings.monthlySalesThreshold}${source === "defaults" ? " (the defaults: nobody has changed them yet)" : ""}.`;
        return { content: [{ type: "text", text }], structuredContent: settings };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Admins only. Changes one or more of the company's settings (currency, financial year start month, large-order threshold, monthly sales alert threshold) " +
        "and keeps the others. Confirm the new values with the user before calling it.",
      inputSchema: plainSchema(
        settingsSchema.partial().strict().refine((changes) => Object.keys(changes).length > 0, "Give at least one setting to change."),
      ),
      outputSchema: plainSchema(settingsSchema),
      // Not destructive: it overwrites a setting, which the admin can set back.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (changes) => {
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") return adminOnly(tenant, "change company settings");
      try {
        const settings = await updateSettings(tenant, changes);
        const text = `Saved. Currency ${settings.currency}, financial year starts in month ${settings.fiscalYearStartMonth}, large orders from ${settings.salesThreshold}, monthly sales alert at ${settings.monthlySalesThreshold}.`;
        return { content: [{ type: "text", text }], structuredContent: settings };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Admins only. Invites a person, by email, into the signed-in user's company as a member or an admin, and returns a link " +
        "the admin shares with them (no email is sent). They open it while signed in with that email address to join. " +
        "The link works for 7 days. Inviting someone already invited returns their existing link.",
      inputSchema: plainSchema(
        z.strictObject({ email, role: z.enum(ROLES).default("member").describe("member (the default) or admin.") }),
      ),
      outputSchema: plainSchema(
        z.object({ email: z.string(), role: z.enum(ROLES), expiresAt: z.string(), acceptUrl: z.string(), alreadyInvited: z.boolean() }),
      ),
      // Not idempotent in effect (it can create an invitation), but repeating it is harmless.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") return adminOnly(tenant, "invite people");
      const result = await inviteMember(tenant, email, role);
      if (!result.ok) return toolError(result.message);
      const { ok: _ok, ...invitation } = result;
      const text =
        `${invitation.alreadyInvited ? "Already invited" : "Invited"} ${invitation.email} as ${invitation.role}. ` +
        `Share this link with them; it works until ${invitation.expiresAt}: ${invitation.acceptUrl}`;
      return { content: [{ type: "text", text }], structuredContent: invitation };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description:
        "Admins only. Removes a person, by email, from the signed-in user's company. They lose access to the company's data " +
        "on their very next request. This can't be undone except by inviting them again, so the user must confirm by typing the person's email: " +
        "the first call asks (a form, or a confirmation_token to send back with what the user typed). " +
        "An admin can't remove themselves.",
      inputSchema: plainSchema(z.strictObject({ email, ...confirmationFields })),
      outputSchema: plainSchema(withConfirmation(z.object({ removed: z.string() }))),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { email } = args;
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") return adminOnly(tenant, "remove people");
      // Step 16: the USER confirms by typing the email of the person to remove.
      const check = await confirmDestructive(ctx, {
        tool: "remove_member",
        args,
        summary: `${email} will be removed from your company and lose access to its data on their next request.`,
        word: email,
      });
      if (!check.confirmed) return check.result;
      const result = await removeMember(tenant, email);
      if (!result.ok) return toolError(result.message);
      const text = `Removed ${result.email} from your company. Their next request will be refused.`;
      return { content: [{ type: "text", text }], structuredContent: { removed: result.email } };
    },
  );
}
