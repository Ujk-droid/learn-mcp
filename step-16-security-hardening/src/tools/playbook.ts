import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { playbookSchema, savePlaybook } from "../skills/playbook";
import type { TenantContext } from "../tenant/context";
import { limitWrites } from "../state/limits";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { confirmationFields, confirmDestructive, withConfirmation } from "../security/confirm";

/**
 * Step 10: update_company_playbook, how a company admin changes the data
 * behind the company's own company-playbook skill. Like every step 07 admin
 * tool, it acts on the company from the verified token and checks the role
 * read from D1 for THIS request. It never takes a company id.
 */
const outputSchema = playbookSchema.extend({
  version: z.number().int().describe("Goes up by one on every save; the skill shows it."),
  updatedAt: z.string(),
});

export function registerPlaybookTool(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update the company playbook",
      description:
        "Admins only. Changes the signed-in user's company playbook: its monthly revenue target, its product terms and its sign-off steps. " +
        "Each list you pass REPLACES the saved list (pass the full list, or [] to clear it); parts you leave out stay as they are. " +
        "The playbook is served to the company's users as the company-playbook skill, and every save makes a new version of it. " +
        "The user must confirm by typing REPLACE: the first call asks (a form, or a confirmation_token to send back with what the user typed).",
      inputSchema: plainSchema(
        playbookSchema
          .partial()
          .extend(confirmationFields)
          .strict()
          .refine(
            (changes) => Object.keys(changes).some((k) => k !== "confirmation_token" && k !== "confirm_text"),
            "Give at least one part of the playbook to change.",
          ),
      ),
      outputSchema: plainSchema(withConfirmation(outputSchema)),
      // It overwrites what admins wrote before (the old lists are gone), so it is destructive.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { confirmation_token: _token, confirm_text: _text, ...changes } = args;
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolError(
          `Forbidden: only company admins can change the company playbook, and your role is "${tenant.role}". Ask an admin of your company.`,
        );
      }
      // Step 16: the USER confirms by typing REPLACE (each list given replaces the saved one).
      const check = await confirmDestructive(ctx, {
        tool: "update_company_playbook",
        args,
        summary: `The company playbook will be overwritten: ${Object.keys(changes).join(", ")} will replace what is saved now, for every user.`,
        word: "REPLACE",
      });
      if (!check.confirmed) return check.result;
      try {
        const saved = await savePlaybook(tenant, changes);
        const text =
          `Saved version ${saved.version} of the company playbook: target ${saved.monthlyRevenueTarget ?? "none"}, ` +
          `${saved.productTerms.length} product term(s), ${saved.signOffSteps.length} sign-off step(s). ` +
          "The company-playbook skill now serves this version; chat apps may ask users to approve it again.";
        return { content: [{ type: "text", text }], structuredContent: saved };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );
}
