import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { currentEmbedder, embed, EmbeddingUnavailableError } from "../search/embed";
import { limitWrites } from "../state/limits";
import { documentVersion, LIMITS, replaceDocument, searchPolicies, searchProducts, splitRules } from "../search/policies";
import type { TenantContext } from "../tenant/context";
import { databaseToolError, toolError } from "./errors";
import { plainSchema } from "./plain-schema";
import { confirmationFields, confirmDestructive, withConfirmation } from "../security/confirm";

/**
 * Step 08: search by meaning, over the company's sales policies and its
 * product descriptions, plus the admin tool that loads a policy.
 *
 * Every search:
 *   1. embeds the question FIRST, outside the transaction, so no database
 *      connection is held while Workers AI answers;
 *   2. then, inside forTenant (one READ ONLY transaction, the company from
 *      the verified token set with set_config, row-level security forced),
 *      finds the nearest rows of THIS company only;
 *   3. returns the ones at or above the threshold, each with what to cite,
 *      or ABSTAINS: no passages, abstained: true, and a message telling the
 *      model to say the policies don't cover it, instead of guessing.
 *
 * No tool here takes a company id. The dedicated tier works unchanged:
 * forTenant routes the query to the company's own database.
 */

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** Rounded for the model: three decimals say enough. */
const round = (n: number) => Math.round(n * 1000) / 1000;

function searchError(error: unknown) {
  if (error instanceof EmbeddingUnavailableError) return toolError(error.message);
  return databaseToolError(error);
}

const passageSchema = z.object({
  document: z.string().describe("The document's short name, e.g. 'discounts'. Cite it."),
  title: z.string(),
  line: z.number().int().describe("The rule number within the document. Cite it."),
  text: z.string().describe("The rule, word for word."),
  similarity: z.number().describe("How close in meaning to the question, 0 to 1."),
});

const productSchema = z.object({
  product: z.string(),
  category: z.string(),
  description: z.string(),
  list_price: z.number(),
  similarity: z.number().describe("How close in meaning to the request, 0 to 1."),
  matched_code: z.boolean().describe("True when the product's name contains a size or pack code from the request, such as 750ml."),
});

export function registerSearchTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policy",
      description:
        "Searches the signed-in user's company sales policies (discounts, returns, credit terms, and any the company added) by MEANING, " +
        "so the question can be in the user's own words. Returns up to three rules, each with its document and rule number. " +
        "Answer ONLY from the returned rules, and cite each one you use as (document, rule N). " +
        "If abstained is true, the policies don't cover the question: tell the user that plainly, and don't answer from general knowledge. " +
        "Policies differ between companies, so never reuse an answer given for another company.",
      inputSchema: plainSchema(
        z.strictObject({
          question: z.string().trim().min(3).max(500).describe("The user's question about a sales policy, in their own words."),
        }),
      ),
      outputSchema: plainSchema(
        z.object({
          passages: z.array(passageSchema).describe("The matching rules, closest first. Empty when the search abstained."),
          abstained: z.boolean().describe("True when no rule is close enough to the question to answer it."),
          message: z.string(),
        }),
      ),
      annotations: READ,
    },
    async ({ question }) => {
      const embedder = currentEmbedder();
      try {
        const [vector] = await embed([question]);
        const result = await forTenant(tenant, (tx) => searchPolicies(tx.query, vector!, embedder), { readOnly: true });
        const passages = result.hits.map((hit) => ({ ...hit, similarity: round(hit.similarity) }));
        if (result.abstained) {
          const message =
            "Abstained: your company's sales policies don't cover this question. Tell the user the policies don't say, " +
            "and suggest they ask their manager. Don't answer from general knowledge.";
          return { content: [{ type: "text", text: message }], structuredContent: { passages: [], abstained: true, message } };
        }
        const message = "Answer only from these rules, and cite each one you use as (document, rule N).";
        const text =
          `${passages.length} matching rule(s) from your company's policies:\n` +
          passages.map((p) => `- (${p.document}, rule ${p.line}) ${p.text}  [similarity ${p.similarity}]`).join("\n") +
          `\n${message}`;
        return { content: [{ type: "text", text }], structuredContent: { passages, abstained: false, message } };
      } catch (error) {
        return searchError(error);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description:
        "Finds products in the signed-in user's company catalog by MEANING, from their descriptions: " +
        "use it when the user describes what a product is for ('something for washing dishes', 'a salty snack') rather than naming it. " +
        "It also matches a size or pack code in the product's name ('the 750ml', '1kg'): pass the user's words unchanged. " +
        "Returns up to `limit` products with their description and list price. Mention only the products returned. " +
        "If abstained is true, nothing in the catalog matches: say so instead of suggesting products the company doesn't sell.",
      inputSchema: plainSchema(
        z.strictObject({
          description: z.string().trim().min(3).max(300).describe("What the user is looking for, in their own words."),
          limit: z.number().int().min(1).max(10).optional().describe("How many products at most, 1 to 10 (default 3)."),
        }),
      ),
      outputSchema: plainSchema(
        z.object({
          products: z.array(productSchema).describe("Matching products, closest first. Empty when the search abstained."),
          abstained: z.boolean(),
          message: z.string(),
        }),
      ),
      annotations: READ,
    },
    async ({ description, limit }) => {
      const embedder = currentEmbedder();
      try {
        const [vector] = await embed([description]);
        const result = await forTenant(tenant, (tx) => searchProducts(tx.query, vector!, embedder, limit ?? 3, description), { readOnly: true });
        const products = result.hits.map((hit) => ({ ...hit, similarity: round(hit.similarity) }));
        if (result.abstained) {
          const message = "Abstained: no product in your company's catalog matches that description. Tell the user so; don't suggest other products.";
          return { content: [{ type: "text", text: message }], structuredContent: { products: [], abstained: true, message } };
        }
        const message = "Mention only these products.";
        const text =
          `${products.length} matching product(s):\n` +
          products.map((p) => `- ${p.product} (${p.category}, ${p.list_price}): ${p.description}  [similarity ${p.similarity}${p.matched_code ? ", matched a code in the name" : ""}]`).join("\n") +
          `\n${message}`;
        return { content: [{ type: "text", text }], structuredContent: { products, abstained: false, message } };
      } catch (error) {
        return searchError(error);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Admins only. Adds a sales policy document to the company, or REPLACES the existing document with the same slug " +
        "(all its old rules are removed). Write the text as numbered rules, one per line: '1. ...', '2. ...'. " +
        `At most ${LIMITS.rules} rules, ${LIMITS.ruleCharacters} characters per rule and ${LIMITS.characters} characters in all. ` +
        "Replacing an existing document needs the user to confirm by typing its slug: the first call asks (a form, or a " +
        "confirmation_token to send back with what the user typed). A new slug is saved at once.",
      inputSchema: plainSchema(
        z.strictObject({
          slug: z
            .string()
            .trim()
            .toLowerCase()
            .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, digits and single hyphens, e.g. 'credit-terms'.")
            .max(60)
            .describe("A short name for the document, e.g. 'discounts'. The same slug replaces that document."),
          title: z.string().trim().min(1).max(LIMITS.titleCharacters).describe("The document's title, e.g. 'Discounts'."),
          text: z.string().min(1).max(LIMITS.characters).describe("The policy as numbered rules, one per line."),
          ...confirmationFields,
        }),
      ),
      outputSchema: plainSchema(
        withConfirmation(z.object({ slug: z.string(), version: z.number().int(), rules: z.number().int().describe("How many rules were stored.") })),
      ),
      // destructiveHint: replacing a document deletes its previous rules.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { slug, title, text } = args;
      const limited = await limitWrites(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return toolError(
          `Forbidden: only company admins can add or replace policy documents, and your role is "${tenant.role}". ` +
            "Ask an admin of your company if you need this.",
        );
      }
      const split = splitRules(text);
      if ("error" in split) return toolError(split.error);

      // Step 16: REPLACING deletes the old rules, so the user confirms by typing the slug. A new document needs no confirmation.
      let existing: number | null;
      try {
        existing = await forTenant(tenant, (tx) => documentVersion(tx.query, slug), { readOnly: true });
      } catch (error) {
        return searchError(error);
      }
      if (existing !== null) {
        const check = await confirmDestructive(ctx, {
          tool: "add_policy_document",
          args,
          summary: `Version ${existing} of the policy document "${slug}" will be replaced: all its current rules are removed and the ${split.rules.length} new rule(s) take their place.`,
          word: slug,
        });
        if (!check.confirmed) return check.result;
      }

      const embedder = currentEmbedder();
      try {
        // Embed every rule BEFORE the transaction: a failed embedding changes nothing.
        const vectors = await embed(split.rules.map((rule) => rule.content));
        const saved = await forTenant(tenant, (tx) =>
          replaceDocument(tx.query, { slug, title, updatedBy: tenant.userId, model: embedder.model }, split.rules, vectors),
        );
        const summary = `Stored "${title}" (${slug}) as version ${saved.version} with ${saved.passages} rule(s). It is searchable now.`;
        return { content: [{ type: "text", text: summary }], structuredContent: { slug, version: saved.version, rules: saved.passages } };
      } catch (error) {
        return searchError(error);
      }
    },
  );
}
