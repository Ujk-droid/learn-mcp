/**
 * Does search_sales_policy use a vector index, and when does one start to
 * matter? EXPLAIN ANALYZE before and after an HNSW index, on step-09-dev.
 *
 *   npm run explain:hnsw
 *
 * In ONE transaction that is always ROLLED BACK (nothing is kept, not even
 * the index):
 *   1. loads synthetic passages AS THE CONNECTOR, one company at a time
 *      (row-level security checks every row): one BIG company with 8,000
 *      passages and 20 small ones with 100 each, 10,000 in all, with random
 *      1,024-number embeddings;
 *   2. EXPLAIN ANALYZE of the search query (the same shape as
 *      SEARCH_POLICIES_SQL) for the big company and a small one, no index;
 *   3. CREATE INDEX ... USING hnsw, then the same two EXPLAINs, and again
 *      with hnsw.iterative_scan = strict_order and with a larger hnsw.ef_search;
 *   4. the sizes of the table and the index.
 *
 * DATABASE_URL (an OWNER string, step-09-dev) comes from --env-file and is
 * never printed. The random vectors aren't meaningful, so this measures
 * plans and timings, not retrieval quality (that's npm run eval:retrieval).
 */
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { DIMENSIONS, toVectorLiteral } from "../src/search/embedders.ts";
import { actAs } from "./lib/as-connector.ts";

const MODEL = "explain-hnsw-synthetic";
const run = crypto.randomUUID().slice(0, 8);
const BIG = `hnsw-big-${run}`;
const SMALL = Array.from({ length: 20 }, (_, i) => `hnsw-small-${i + 1}-${run}`);

const url = process.env.DATABASE_URL;
if (!url) fail("DATABASE_URL is not set. Run it with npm run explain:hnsw (step-09-dev).");
const db = new pg.Client({ connectionString: withVerifiedTls(url) });
try {
  await db.connect();
} catch (error) {
  fail(`Could not connect to the database (${(error as { code?: string }).code ?? "unknown error"}). Check DATABASE_URL.`);
}

/**
 * The search query, the same shape as SEARCH_POLICIES_SQL in
 * src/search/policies.ts, with the question's vector as $2.
 */
const SEARCH_SQL = `
  SELECT d.slug AS document, p.line,
         (1 - (p.embedding OPERATOR(extensions.<=>) $2::extensions.vector))::float8 AS similarity
    FROM policy_passages p
    JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
   WHERE p.org_id = $1 AND d.embedding_model = '${MODEL}'
   ORDER BY p.embedding OPERATOR(extensions.<=>) $2::extensions.vector
   LIMIT 3`;

/** Loads `documents` documents of `lines` rules each for one company, as the connector. */
async function load(orgId: string, documents: number, lines: number) {
  const query = await actAs(db, orgId);
  await query(
    `INSERT INTO policy_documents (org_id, slug, title, embedding_model, updated_by)
     SELECT $1, 'doc-' || n, 'Synthetic ' || n, $2, 'explain-hnsw' FROM generate_series(1, $3::int) AS n`,
    [MODEL, documents],
  );
  // A fresh random vector per row: the subquery mentions l, so it runs once per row.
  await query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
     SELECT $1, d.document_id, l, 'Synthetic rule ' || l,
            (SELECT array_agg(random()::real - 0.5) FROM generate_series(1, ${DIMENSIONS}) WHERE l > 0)::extensions.vector
       FROM policy_documents d, generate_series(1, $2::int) AS l
      WHERE d.org_id = $1`,
    [lines],
  );
}

function randomVector(): string {
  const v = Array.from({ length: DIMENSIONS }, () => Math.random() - 0.5);
  const norm = Math.hypot(...v);
  return toVectorLiteral(v.map((x) => Number((x / norm).toFixed(6))));
}

/** EXPLAIN ANALYZE as the connector for one company, plus how many rows the search really returns. */
async function explain(label: string, orgId: string, vector: string, settings: string[] = []) {
  // A savepoint, so the role and every SET LOCAL below end with this EXPLAIN.
  await db.query("SAVEPOINT one_explain");
  await actAs(db, orgId);
  for (const s of settings) await db.query(s);
  const plan = (await db.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY ON) ${SEARCH_SQL}`, [orgId, vector])).rows.map((r) => r["QUERY PLAN"] as string);
  const rows = (await db.query(SEARCH_SQL, [orgId, vector])).rowCount;
  console.log(`\n--- ${label}  (returned ${rows} of 3 rows)`);
  for (const line of plan) console.log(`    ${line}`);
  await db.query("ROLLBACK TO SAVEPOINT one_explain");
}

try {
  await db.query("BEGIN");
  const started = Date.now();
  await load(BIG, 200, 40);
  for (const org of SMALL) await load(org, 5, 20);
  await db.query("RESET ROLE");
  console.log(`Loaded 10,000 synthetic passages (1 company with 8,000, 20 with 100) in ${((Date.now() - started) / 1000).toFixed(1)} s, as the connector.`);
  // Statistics, so the planner knows how many rows each company has. ANALYZE
  // needs the owner; inside this transaction it is rolled back too.
  await db.query("ANALYZE policy_passages");
  await db.query("ANALYZE policy_documents");

  const vector = randomVector();
  console.log("\n================ BEFORE: no vector index ================");
  await explain("big company (8,000 passages)", BIG, vector);
  await explain("small company (100 passages)", SMALL[6]!, vector);

  const built = Date.now();
  await db.query("CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding extensions.vector_cosine_ops)");
  await db.query("ANALYZE policy_passages");
  console.log(`\n================ AFTER: HNSW index (built in ${((Date.now() - built) / 1000).toFixed(1)} s) ================`);
  await explain("big company, defaults (ef_search 40, iterative scan off)", BIG, vector);
  await explain("small company, defaults", SMALL[6]!, vector);
  // Force the index for the small company, to show what a tenant filter does to it.
  const forceIndex = ["SET LOCAL enable_seqscan = off", "SET LOCAL enable_indexscan = on", "SET LOCAL enable_bitmapscan = off", "SET LOCAL enable_sort = off"];
  await explain("small company, index forced, iterative scan OFF", SMALL[6]!, vector, forceIndex);
  await explain("small company, index forced, hnsw.ef_search = 400", SMALL[6]!, vector, [...forceIndex, "SET LOCAL hnsw.ef_search = 400"]);
  await explain("small company, index forced, hnsw.iterative_scan = strict_order", SMALL[6]!, vector, [...forceIndex, "SET LOCAL hnsw.iterative_scan = strict_order"]);
  await explain("big company, hnsw.iterative_scan = strict_order", BIG, vector, ["SET LOCAL hnsw.iterative_scan = strict_order"]);

  const sizes = (
    await db.query(`
      SELECT pg_size_pretty(pg_table_size('policy_passages'))                   AS table_with_toast,
             pg_size_pretty(pg_relation_size('policy_passages_embedding_hnsw')) AS hnsw_index,
             pg_size_pretty(pg_relation_size('policy_passages_pkey'))           AS primary_key_index`)
  ).rows[0];
  // Per-row sizes as the connector for the big company (row-level security
  // may hide every row from the owner).
  const perRow = await (await actAs(db, BIG))<{ bytes_per_embedding: string; bytes_per_row: string }>(
    `SELECT round(avg(pg_column_size(embedding))) AS bytes_per_embedding, round(avg(pg_column_size(p.*))) AS bytes_per_row
       FROM policy_passages p WHERE p.org_id = $1`,
  );
  await db.query("RESET ROLE");
  console.log("\n================ SIZES (10,000 synthetic passages, plus any already on the branch) ================");
  console.table({ ...sizes, ...perRow[0] });
} catch (error) {
  fail(`The experiment failed and was rolled back: ${(error as Error).message}`);
} finally {
  // Always: the passages, the statistics and the index are thrown away.
  await db.query("ROLLBACK").catch(() => {});
  await db.end().catch(() => {});
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
