import { toVectorLiteral, type EmbedderInfo } from "./embedders.ts";

/**
 * Search by meaning over a company's sales policies and product descriptions.
 *
 * Every function here takes a TenantQuery: SQL with the caller's company
 * ALREADY bound as $1. In the Worker that is forTenant's `tx.query` (one
 * transaction, company set with set_config, row-level security forced). In
 * the Node scripts (embed, eval) it is the same thing built on a connection
 * that has become the connector role. Either way, every statement below
 * says `org_id = $1`, and the policies on the tables say it again.
 *
 * Shared by the Worker and the Node scripts, so it imports nothing
 * Workers-only or Node-only (and imports with .ts, for Node).
 */
export type TenantQuery = <R extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<R[]>;

// ---------------------------------------------------------------------------
// Documents: one passage per numbered rule

export const LIMITS = { rules: 50, characters: 20_000, ruleCharacters: 1_000, titleCharacters: 200 } as const;

export interface Rule {
  /** The rule's own number, used as the passage's `line`, so answers cite "discounts, rule 3". */
  line: number;
  content: string;
}

/**
 * Splits a policy into its numbered rules: "1. ...", "2. ...". A line that
 * doesn't start a new rule continues the one before. Text before the first
 * rule (a heading, an intro) isn't a rule and isn't stored.
 *
 * Returns the rules, or a message the caller can show the user.
 */
export function splitRules(text: string): { rules: Rule[] } | { error: string } {
  if (text.length > LIMITS.characters) {
    return { error: `The document is ${text.length} characters; the limit is ${LIMITS.characters}. Split it into smaller documents.` };
  }
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const start = /^(\d{1,3})[.)]\s+(.+)$/.exec(line);
    if (start) {
      rules.push({ line: Number(start[1]), content: start[2]! });
    } else if (line !== "" && rules.length > 0 && !line.startsWith("#")) {
      rules[rules.length - 1]!.content += ` ${line}`;
    }
  }
  if (rules.length === 0) return { error: 'The document has no numbered rules. Write each rule on its own line as "1. ...", "2. ...".' };
  if (rules.length > LIMITS.rules) return { error: `The document has ${rules.length} rules; the limit is ${LIMITS.rules}.` };
  const seen = new Set<number>();
  for (const rule of rules) {
    if (rule.line < 1 || rule.line > LIMITS.rules) return { error: `Rule ${rule.line} is out of range: number the rules from 1 to ${LIMITS.rules}.` };
    if (seen.has(rule.line)) return { error: `Rule ${rule.line} appears twice. Give every rule its own number.` };
    seen.add(rule.line);
    if (rule.content.length > LIMITS.ruleCharacters) {
      return { error: `Rule ${rule.line} is ${rule.content.length} characters; the limit is ${LIMITS.ruleCharacters} per rule.` };
    }
  }
  return { rules };
}

/** The document's title: its first "# Heading" line, if any. */
export const titleOf = (text: string): string | undefined => /^#\s+(.+)$/m.exec(text)?.[1]?.trim();

/**
 * Replaces one document for the company, in the caller's transaction:
 * upsert the document (version + 1), delete its old passages, insert the new
 * ones. Embed BEFORE calling this, so no connection is held during the
 * network call, and so a failed embedding changes nothing.
 */
/** Step 16: the current version of a document, or null if the slug is new (a replace needs the user's confirmation). */
export async function documentVersion(query: TenantQuery, slug: string): Promise<number | null> {
  const [row] = await query<{ version: number }>(`SELECT version FROM policy_documents WHERE org_id = $1 AND slug = $2`, [slug]);
  return row ? Number(row.version) : null;
}

export async function replaceDocument(
  query: TenantQuery,
  doc: { slug: string; title: string; updatedBy: string; model: string },
  rules: readonly Rule[],
  vectors: readonly number[][],
): Promise<{ documentId: string; version: number; passages: number }> {
  if (rules.length !== vectors.length) throw new Error("replaceDocument needs one vector per rule");
  const [saved] = await query<{ document_id: string; version: number }>(
    `INSERT INTO policy_documents (org_id, slug, title, embedding_model, updated_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, slug) DO UPDATE
       SET title = EXCLUDED.title,
           embedding_model = EXCLUDED.embedding_model,
           updated_by = EXCLUDED.updated_by,
           version = policy_documents.version + 1,
           updated_at = now()
     RETURNING document_id::text, version`,
    [doc.slug, doc.title, doc.model, doc.updatedBy],
  );
  const documentId = saved!.document_id;
  await query(`DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`, [documentId]);
  // One INSERT for all the rules: unnest turns the three arrays into rows.
  await query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, $2, r.line, r.content, r.embedding::extensions.vector
       FROM unnest($3::int[], $4::text[], $5::text[]) AS r(line, content, embedding)`,
    [documentId, rules.map((r) => r.line), rules.map((r) => r.content), vectors.map(toVectorLiteral)],
  );
  return { documentId, version: saved!.version, passages: rules.length };
}

// ---------------------------------------------------------------------------
// Search

/** How many passages or products a search returns at most. */
export const TOP_K = 3;

export interface PolicyHit {
  document: string;
  title: string;
  line: number;
  text: string;
  similarity: number;
}

/**
 * The nearest passages to the question, for the company in $1 only.
 * `OPERATOR(extensions.<=>)` is pgvector's cosine distance, named with its
 * schema so the query doesn't depend on search_path. $3 keeps to passages
 * made by the same model as the question.
 */
const SEARCH_POLICIES_SQL = `
  SELECT d.slug AS document, d.title, p.line, p.content AS text,
         (1 - (p.embedding OPERATOR(extensions.<=>) $2::extensions.vector))::float8 AS similarity
    FROM policy_passages p
    JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
   WHERE p.org_id = $1 AND d.embedding_model = $3
   ORDER BY p.embedding OPERATOR(extensions.<=>) $2::extensions.vector, d.slug, p.line
   LIMIT $4`;

export interface SearchResult<T> {
  /** Only results at or above the threshold. Empty when the search abstained. */
  hits: T[];
  abstained: boolean;
  /** The best similarity found, even when it was too low (for the eval and for tuning). */
  best: number | null;
}

/** Keeps the hits that clear the threshold; with none, the search abstains. */
function cite<T extends { similarity: number }>(rows: T[], threshold: number): SearchResult<T> {
  const hits = rows.filter((row) => row.similarity >= threshold);
  return { hits, abstained: hits.length === 0, best: rows[0]?.similarity ?? null };
}

export async function searchPolicies(query: TenantQuery, question: number[], embedder: EmbedderInfo, k = TOP_K): Promise<SearchResult<PolicyHit>> {
  const rows = await query<PolicyHit & Record<string, unknown>>(SEARCH_POLICIES_SQL, [toVectorLiteral(question), embedder.model, k]);
  return cite(rows, embedder.threshold);
}

export interface ProductHit {
  product: string;
  category: string;
  description: string;
  list_price: number;
  similarity: number;
  /** True when the product's NAME contains a size or pack code from the request ("750ml"). */
  matched_code: boolean;
}

/** The nearest products by description, for the company in $1 only. Products not yet embedded are skipped. */
const SEARCH_PRODUCTS_SQL = `
  SELECT p.name AS product, c.name AS category, p.description, p.list_price::float8 AS list_price,
         (1 - (p.description_embedding OPERATOR(extensions.<=>) $2::extensions.vector))::float8 AS similarity
    FROM products p
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
   WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL AND p.description_embedding_model = $3
   ORDER BY p.description_embedding OPERATOR(extensions.<=>) $2::extensions.vector, p.name
   LIMIT $4`;

/**
 * The products whose NAME contains one of the request's codes, for the
 * company in $1 only. Same columns as SEARCH_PRODUCTS_SQL, so a code match
 * still shows how close it is in meaning.
 */
const PRODUCTS_BY_CODE_SQL = `
  SELECT p.name AS product, c.name AS category, p.description, p.list_price::float8 AS list_price,
         (1 - (p.description_embedding OPERATOR(extensions.<=>) $2::extensions.vector))::float8 AS similarity
    FROM products p
    JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
   WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL AND p.description_embedding_model = $3
     AND p.name ILIKE ANY ($4::text[])
   ORDER BY p.name
   LIMIT $5`;

/**
 * The size and pack codes in a request: words with both a digit and a letter,
 * such as "750ml", "1kg", "1L" or "12x500ml". A plain number ("12" in
 * "12% off") isn't a code. At most 5, each at most 20 characters.
 *
 * Why: an embedding captures what a text MEANS, and "750ml" means little,
 * so search by meaning can't find a product by its code. Measured with
 * `npm run compare:search` (see NOTES.md).
 */
export function productCodes(request: string): string[] {
  const words = request.match(/[\p{L}\p{N}]+/gu) ?? [];
  const codes = words.filter((w) => w.length <= 20 && /\p{N}/u.test(w) && /\p{L}/u.test(w));
  return [...new Set(codes.map((w) => w.toLowerCase()))].slice(0, 5);
}

/** How deep each list goes before the two are merged. */
const FUSION_DEPTH = 10;
/** The usual reciprocal rank fusion constant: it damps the gap between rank 1 and rank 2. */
const RRF_K = 60;

/**
 * Products for a request, for the company in $1 only.
 *
 * Without `request` (or when it has no code), this is search by meaning alone.
 * With a code, it is HYBRID: search by meaning, plus the products whose name
 * contains the code, merged by reciprocal rank fusion (each list gives a
 * product 1/(60 + its rank); the sums decide the order). A product is kept
 * when it clears the threshold OR matched a code, so the search still
 * abstains when neither happens.
 *
 * Words alone (full text over descriptions) were tried and left out: a
 * common word like "office" matched a product and stopped an off-topic
 * question from abstaining. Codes don't have that problem.
 */
export async function searchProducts(
  query: TenantQuery,
  description: number[],
  embedder: EmbedderInfo,
  k = TOP_K,
  request?: string,
): Promise<SearchResult<ProductHit>> {
  const vector = toVectorLiteral(description);
  const codes = request === undefined ? [] : productCodes(request);
  if (codes.length === 0) {
    const rows = await query<Omit<ProductHit, "matched_code"> & Record<string, unknown>>(SEARCH_PRODUCTS_SQL, [vector, embedder.model, k]);
    return cite(rows.map((row) => ({ ...row, matched_code: false })), embedder.threshold);
  }

  type Row = Omit<ProductHit, "matched_code"> & Record<string, unknown>;
  const byMeaning = await query<Row>(SEARCH_PRODUCTS_SQL, [vector, embedder.model, FUSION_DEPTH]);
  // The codes are data in the ILIKE pattern, never SQL: % _ and \ are escaped.
  const patterns = codes.map((code) => `%${code.replace(/[%_\\]/g, "\\$&")}%`);
  const byCode = await query<Row>(PRODUCTS_BY_CODE_SQL, [vector, embedder.model, patterns, FUSION_DEPTH]);

  const fused = new Map<string, { hit: ProductHit; score: number }>();
  const add = (rows: Row[], fromCode: boolean) =>
    rows.forEach((row, rank) => {
      const entry = fused.get(row.product) ?? { hit: { ...row, matched_code: false }, score: 0 };
      entry.score += 1 / (RRF_K + rank + 1);
      if (fromCode) entry.hit.matched_code = true;
      fused.set(row.product, entry);
    });
  add(byMeaning, false);
  add(byCode, true);

  const hits = [...fused.values()]
    .filter(({ hit }) => hit.matched_code || hit.similarity >= embedder.threshold)
    .sort((a, b) => b.score - a.score || a.hit.product.localeCompare(b.hit.product))
    .slice(0, k)
    .map(({ hit }) => hit);
  return { hits, abstained: hits.length === 0, best: byMeaning[0]?.similarity ?? null };
}

// ---------------------------------------------------------------------------
// Product descriptions (npm run embed -- --products, and the tests)

/** The company's products that have a description, by name. */
export async function productsWithDescriptions(query: TenantQuery): Promise<{ name: string; description: string }[]> {
  return query<{ name: string; description: string }>(
    `SELECT name, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY name`,
  );
}

/** Sets one product's description and its embedding (by product name), for the company in $1. */
export async function setProductDescription(query: TenantQuery, name: string, description: string, vector: number[], model: string): Promise<boolean> {
  const rows = await query<{ name: string }>(
    `UPDATE products
        SET description = $3, description_embedding = $4::extensions.vector, description_embedding_model = $5
      WHERE org_id = $1 AND name = $2
      RETURNING name`,
    [name, description, toVectorLiteral(vector), model],
  );
  return rows.length === 1;
}
