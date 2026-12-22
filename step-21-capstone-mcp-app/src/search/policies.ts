import type { TenantQuery } from "../db/client";
import { checkVectors, toVectorLiteral, type Embedder } from "./embedders.ts";

export type { TenantQuery };

export interface DocumentRule {
  line: number;
  supplier?: string;
  content: string;
}

export interface PolicyDocumentInput {
  slug: string;
  title: string;
  updatedBy: string;
  model: string;
}

export interface PolicyHit {
  document: string;
  line: number;
  supplier: string;
  content: string;
  similarity: number;
}

export function titleOf(text: string): string | undefined {
  return text.split("\n").map((line) => line.trim()).find((line) => line.startsWith("# "))?.slice(2).trim();
}

export function splitRules(text: string): { rules: DocumentRule[] } | { error: string } {
  const rules: DocumentRule[] = [];
  let supplier: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("## ")) {
      supplier = line.slice(3).trim() || undefined;
      continue;
    }
    const match = /^(\d+)\.\s+(.+)$/.exec(line);
    if (!match) continue;
    const content = match[2]!.trim();
    if (!content) return { error: "numbered rule is empty" };
    rules.push({ line: Number(match[1]), supplier, content });
  }
  return rules.length ? { rules } : { error: "no numbered rules found" };
}

export async function replaceDocument(
  query: TenantQuery,
  input: PolicyDocumentInput,
  rules: readonly DocumentRule[],
  vectors: readonly (readonly number[])[],
): Promise<{ version: number; passages: number }> {
  if (rules.length !== vectors.length) throw new Error("rules and embeddings have different lengths");
  checkVectors(vectors, "document");
  const rows = await query<{ id: number }>(
    `INSERT INTO policy_documents (org_id, slug, title, source, embedding_model, updated_by)
     VALUES ($1, $2, $3, 'supplier_terms', $4, $5)
     ON CONFLICT (org_id, slug) DO UPDATE
       SET title = EXCLUDED.title, source = EXCLUDED.source, embedding_model = EXCLUDED.embedding_model,
           updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING id`,
    [input.slug, input.title, input.model, input.updatedBy],
  );
  const documentId = rows[0]!.id;
  await query(`DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`, [documentId]);
  for (const [index, rule] of rules.entries()) {
    await query(
      `INSERT INTO policy_passages (org_id, document_id, supplier_name, line_no, content, embedding)
       VALUES ($1, $2, $3, $4, $5, $6::vector)`,
      [documentId, rule.supplier ?? "", rule.line, rule.content, toVectorLiteral(vectors[index]!)],
    );
  }
  return { version: 1, passages: rules.length };
}

export async function searchPolicies(
  query: TenantQuery,
  vector: readonly number[],
  embedder: Embedder,
  limit = 3,
  threshold = embedder.threshold,
): Promise<{ hits: PolicyHit[]; best: number | null }> {
  checkVectors([vector], "question");
  const rows = await query<{
    document: string;
    line: number;
    supplier: string;
    content: string;
    similarity: number;
  }>(
    `SELECT d.slug AS document, p.line_no AS line, p.supplier_name AS supplier, p.content,
            (1 - (p.embedding <=> $2::vector))::float8 AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.id = p.document_id AND d.org_id = $1
      WHERE p.org_id = $1 AND d.embedding_model = $3 AND p.embedding IS NOT NULL
      ORDER BY p.embedding <=> $2::vector
      LIMIT $4`,
    [toVectorLiteral(vector), embedder.model, limit],
  );
  const hits = rows.filter((row) => row.similarity >= threshold);
  return { hits, best: rows[0]?.similarity ?? null };
}
