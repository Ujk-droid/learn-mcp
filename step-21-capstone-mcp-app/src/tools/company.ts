import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ROLES } from "../auth/options";
import type { TenantContext } from "../tenant/context";
import { inviteMember, listMyCompanies, removeMember } from "../tenant/members";
import { getSettings, settingsSchema, updateSettings } from "../tenant/settings";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { confirmationFields, confirmDestructive } from "../security/confirm";

/**
 * Company tools. None takes a company/user id: every action is scoped to the
 * verified tenant (org_id from token, role re-checked from D1 per request).
 */

const adminOnly = (tenant: TenantContext, what: string) =>
  toolError(`Forbidden: only a manager can ${what}, and your role is "${tenant.role}".`);

const email = z.string().trim().toLowerCase().email().max(254).describe("The person's email address.");
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function registerCompanyTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description: "Lists companies the signed-in user belongs to and the role in each. Marks the current company. No tool switches company; reconnect to switch.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(z.object({ companies: z.array(z.object({ name: z.string(), role: z.enum(ROLES), current: z.boolean() })) })),
      annotations: READ,
    },
    async () => {
      const companies = await listMyCompanies(tenant);
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? ", this connection" : ""}`);
      return { content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${lines.join("\n")}` }], structuredContent: { companies } };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description: "Returns the current company's settings (currency, fiscal year start month, reorder approval threshold). Read-only; tenant-scoped.",
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(settingsSchema),
      annotations: READ,
    },
    async () => {
      try {
        const { settings, source } = await getSettings(tenant);
        const text = `Currency ${settings.currency}, financial year starts month ${settings.fiscalYearStartMonth}, reorder approval threshold ${settings.reorderApprovalThreshold}${source === "defaults" ? " (defaults)" : ""}.`;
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
      description: "Manager-only. Updates company settings (currency, fiscal year start month, reorder approval threshold). Confirm values with the user before calling.",
      inputSchema: plainSchema(settingsSchema.partial().strict().refine((c) => Object.keys(c).length > 0, "Give at least one setting to change.")),
      outputSchema: plainSchema(settingsSchema),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (changes) => {
      if (tenant.role !== "manager") return adminOnly(tenant, "change company settings");
      try {
        const settings = await updateSettings(tenant, changes);
        return { content: [{ type: "text", text: `Saved. Currency ${settings.currency}, fiscal year starts month ${settings.fiscalYearStartMonth}, reorder approval threshold ${settings.reorderApprovalThreshold}.` }], structuredContent: settings };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description: "Manager-only. Invites a person by email into this company as staff or manager and returns a shareable link (no email sent). Link works 7 days.",
      inputSchema: plainSchema(z.strictObject({ email, role: z.enum(ROLES).default("staff").describe("staff (default) or manager.") })),
      outputSchema: plainSchema(z.object({ email: z.string(), role: z.enum(ROLES), expiresAt: z.string(), acceptUrl: z.string(), alreadyInvited: z.boolean() })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      if (tenant.role !== "manager") return adminOnly(tenant, "invite people");
      const result = await inviteMember(tenant, email, role);
      if (!result.ok) return toolError(result.message);
      const { ok: _ok, ...invitation } = result;
      const text = `${invitation.alreadyInvited ? "Already invited" : "Invited"} ${invitation.email} as ${invitation.role}. Share this link (until ${invitation.expiresAt}): ${invitation.acceptUrl}`;
      return { content: [{ type: "text", text }], structuredContent: invitation };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description: "Manager-only. Removes a person by email from this company. They lose access on their next request. Requires confirmation (type the person's email). Cannot remove yourself.",
      inputSchema: plainSchema(z.strictObject({ email, ...confirmationFields })),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { email } = args;
      if (tenant.role !== "manager") return adminOnly(tenant, "remove people");
      const check = await confirmDestructive(ctx, { tool: "remove_member", args, summary: `${email} will be removed from your company and lose access on their next request.`, word: email });
      if (!check.confirmed) return check.result;
      const result = await removeMember(tenant, email);
      if (!result.ok) return toolError(result.message);
      return { content: [{ type: "text", text: `Removed ${result.email} from your company.` }], structuredContent: { removed: result.email } };
    },
  );
}
