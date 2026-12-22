import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ROLES, toAppRole } from "../auth/options";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";
import { plainSchema } from "./plain-schema";

// A company page is small; 100 keeps the reply well inside a model's context.
const MEMBERS_LIMIT = 100;

const memberSchema = z.object({
  name: z.string().describe("The member's display name."),
  email: z.string().describe("The member's sign-in email address."),
  role: z.enum(ROLES).describe("Stockroom Inventory role: manager (can manage the company) or staff. Stored as admin/member by Better Auth."),
  joinedAt: z.string().describe("When they joined the company, ISO 8601 in UTC."),
});

const outputSchema = z.object({
  members: z.array(memberSchema).describe("Members of the caller's company, earliest joiner first."),
  truncated: z.boolean().describe(`True if the company has more than ${MEMBERS_LIMIT} members and only the first ${MEMBERS_LIMIT} are shown.`),
});

export function registerListCompanyMembers(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company with their name, email, role (manager or staff) and join date. " +
        "Managers only (Better Auth admins): for staff it returns an error saying so. " +
        "Use it when a manager asks who is in their company or who has which role.",
      // No inputs at all: the company comes from the verified sign-in, so
      // there's no company id for the model to pass (or get wrong).
      inputSchema: plainSchema(z.strictObject({})),
      outputSchema: plainSchema(outputSchema),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      // A 403-style refusal, as a tool error the model can explain to the
      // user. The role is the one read from D1 for THIS request.
      if (tenant.role !== "manager") {
        return toolError(
          `Forbidden: only company managers can list members, and your role is "${tenant.role}". ` +
            "Ask a manager of your company if you need this.",
        );
      }

      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN "user" u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt ASC
          LIMIT ?`,
      )
        .bind(tenant.orgId, MEMBERS_LIMIT + 1)
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();

      const truncated = results.length > MEMBERS_LIMIT;
      const members = results.slice(0, MEMBERS_LIMIT).map((row) => ({
        name: row.name,
        email: row.email,
        // Fail closed on a role we don't know: show it as staff.
        role: toAppRole(row.role),
        joinedAt: new Date(row.joinedAt).toISOString(),
      }));

      const lines = members.map((m) => `- ${m.name} <${m.email}> (${m.role})`);
      const text =
        `${members.length} member(s) in your company:\n${lines.join("\n")}` +
        (truncated ? `\nOnly the first ${MEMBERS_LIMIT} are shown.` : "");
      return { content: [{ type: "text", text }], structuredContent: { members, truncated } };
    },
  );
}
