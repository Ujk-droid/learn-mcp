import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, type TenantTx } from "../db/client";
import { checkVectors, EMBEDDERS, testEmbedding, type Embedder } from "../search/embedders.ts";
import { searchPolicies } from "../search/policies";
import type { TenantContext } from "../tenant/context";
import { databaseToolError } from "./errors";
import { plainSchema } from "./plain-schema";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

interface Match {
  supplier: string;
  line: number;
  source: string;
  quote: string;
}

function matchText(matches: Match[], question: string): string {
  if (matches.length === 0) {
    return `I couldn't find a relevant supplier term for "${question}" in your company's records. I can abstain rather than guess — try rephrasing or ask to list suppliers.`;
  }
  return `Matches (cited):\n` + matches.map((match) => `- ${match.supplier} (line ${match.line}, source: ${match.source}): "${match.quote}"`).join("\n");
}

async function embedQuestion(question: string): Promise<{ vector: number[]; embedder: Embedder }> {
  if (String(env.EMBEDDER) === "test") {
    return { vector: testEmbedding(question), embedder: EMBEDDERS.test };
  }
  const embedder: Embedder = EMBEDDERS["bge-m3"];
  const response = (await env.AI.run(embedder.model, { text: [question] })) as unknown;
  let vector: unknown;
  if (Array.isArray(response)) vector = response[0] as unknown;
  else if (response !== null && typeof response === "object") vector = (response as { data?: unknown[] }).data?.[0];
  if (!Array.isArray(vector) || vector.some((value) => typeof value !== "number")) {
    throw new Error("AI embedding unavailable");
  }
  const numbers = vector as number[];
  checkVectors([numbers], embedder.model);
  return { vector: numbers, embedder };
}

async function keywordMatches(tx: TenantTx, question: string, limit: number): Promise<Match[]> {
  const passages = await tx.query<{ supplier_name: string; line_no: number; content: string; source: string }>(
    `SELECT pp.supplier_name, pp.line_no, pp.content, pd.title AS source
       FROM policy_passages pp JOIN policy_documents pd ON pd.id = pp.document_id AND pd.org_id = $1
      WHERE pp.org_id = $1 AND (pp.content ILIKE '%' || $2 || '%' OR pp.supplier_name ILIKE '%' || $2 || '%')
      ORDER BY pp.line_no ASC LIMIT $3`,
    [question, limit],
  );
  if (passages.length > 0) {
    return passages.map((row) => ({ supplier: row.supplier_name, line: row.line_no, source: row.source, quote: row.content.slice(0, 300) }));
  }
  const suppliers = await tx.query<{ name: string; terms: string }>(
    `SELECT name, terms FROM suppliers
      WHERE org_id = $1 AND (terms ILIKE '%' || $2 || '%' OR name ILIKE '%' || $2 || '%')
      ORDER BY name ASC LIMIT $3`,
    [question, limit],
  );
  return suppliers.map((row) => ({ supplier: row.name, line: 1, source: row.name, quote: row.terms.slice(0, 300) }));
}

export function registerSupplierTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description: "Lists suppliers for the signed-in user's company, including lead time and terms summary. Read-only; tenant-scoped.",
      inputSchema: plainSchema(z.strictObject({ query: z.string().trim().max(80).optional().describe("Optional name filter."), limit: z.number().int().min(1).max(100).default(25) })),
      annotations: READ,
    },
    async ({ query, limit }) => {
      try {
        const rows = await forTenant(tenant, (tx) =>
          tx.query<{ id: number | string; name: string; email: string | null; lead_time_days: number; terms: string; active: boolean }>(
            `SELECT id, name, email, lead_time_days, terms, active FROM suppliers
              WHERE org_id = $1 AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%')
              ORDER BY name ASC LIMIT $3`,
            [query ?? null, limit],
          ), { readOnly: true });
        const suppliers = rows.map((supplier) => ({ ...supplier, id: Number(supplier.id) }));
        const text = suppliers.length
          ? `Suppliers (${suppliers.length}):\n` + suppliers.map((supplier) => `- [${supplier.id}] ${supplier.name} (lead ${supplier.lead_time_days}d) — ${supplier.terms.slice(0, 120)}${supplier.terms.length > 120 ? "…" : ""}`).join("\n")
          : "No suppliers matched.";
        return { content: [{ type: "text", text }], structuredContent: { suppliers } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );

  server.registerTool(
    "search_supplier_terms",
    {
      title: "Search supplier terms",
      description: "Searches supplier terms, return rules and catalog notes by meaning using pgvector and Workers AI bge-m3, citing supplier and line or abstaining when nothing relevant is found. Falls back to keyword search when embeddings are unavailable. Read-only; tenant-scoped.",
      inputSchema: plainSchema(z.strictObject({ question: z.string().trim().min(3).max(300).describe("Natural-language question about supplier terms, returns, or lead times."), limit: z.number().int().min(1).max(10).default(5) })),
      annotations: READ,
    },
    async ({ question, limit }) => {
      try {
        const { vector, embedder } = await embedQuestion(question).catch(() => ({ vector: undefined, embedder: undefined }));
        const matches = await forTenant(tenant, async (tx) => {
          if (vector && embedder) {
            const { hits } = await searchPolicies(tx.query, vector, embedder, limit);
            if (hits.length > 0) {
              return hits.map((hit) => ({ supplier: hit.supplier, line: hit.line, source: hit.document, quote: hit.content.slice(0, 300) }));
            }
          }
          return keywordMatches(tx, question, limit);
        }, { readOnly: true });
        const abstained = matches.length === 0;
        return { content: [{ type: "text", text: matchText(matches, question) }], structuredContent: { matches, abstained } };
      } catch (error) {
        return databaseToolError(error);
      }
    },
  );
}
