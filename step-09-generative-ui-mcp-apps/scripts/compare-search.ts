/**
 * Search by words versus search by meaning, on the product questions in
 * evals/products.json, and whether HYBRID search (both, merged) would help.
 *
 *   npm run compare:search                          bge-m3 (the real model; .env.workers-ai), company "demo"
 *   npm run compare:search -- --org <orgId>         another company on step-09-dev
 *   npm run compare:search -- --embedder=test       offline, to check the plumbing
 *
 * Four ways to search the same catalog, each scored on found-in-top-3 and
 * correct abstentions:
 *   - words (full text): to_tsvector over the product's name and description,
 *     any word of the question may match, ranked by ts_rank_cd;
 *   - words (ILIKE): the question's code-like words (those with a digit, such
 *     as "750ml") matched inside the product name;
 *   - meaning: searchProducts, the SAME function find_products uses;
 *   - hybrid: reciprocal rank fusion (RRF) of full text and meaning. Each
 *     product scores 1/(60 + its rank) in each list, summed. It abstains only
 *     when meaning is below the threshold AND no word matched;
 *   - hybrid + codes: RRF of the ILIKE code matches, full text and meaning.
 *     It abstains only when no code matched, no word matched and meaning is
 *     below the threshold;
 *   - meaning + codes: searchProducts WITH the request text, which is what
 *     find_products now runs: RRF of meaning and the products whose name
 *     contains a code from the request, with no full text. It abstains only
 *     when no code matched and meaning is below the threshold, so a stray
 *     common word can't stop an abstention.
 *
 * Runs in ONE transaction that is always ROLLED BACK, as the CONNECTOR for
 * the company (row-level security applies): the product descriptions and
 * their embeddings are written, searched, then thrown away.
 *
 * DATABASE_URL (an OWNER string, step-09-dev) comes from --env-file and is
 * never printed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { EMBEDDERS } from "../src/search/embedders.ts";
import { searchProducts, setProductDescription, type TenantQuery } from "../src/search/policies.ts";
import { actAs } from "./lib/as-connector.ts";
import { embedderArg, embedderFor } from "./lib/workers-ai.ts";

interface Item {
  kind: "code" | "meaning" | "off-topic";
  question: string;
  expect: string[] | "abstain";
}
type Method = "words (full text)" | "words (ILIKE)" | "meaning" | "hybrid (RRF)" | "hybrid + codes" | "meaning + codes";
interface Ranked {
  /** Best first, at most TOP. Empty means the method abstained. */
  names: string[];
}

const TOP = 3;
const DEPTH = 10; // how deep each list goes before fusion
const RRF_K = 60; // the usual RRF constant: damps the gap between rank 1 and rank 2

const root = join(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const orgArg = argv.find((a) => a.startsWith("--org="))?.split("=")[1] ?? (argv.includes("--org") ? argv[argv.indexOf("--org") + 1] : undefined);
const orgId = orgArg ?? "demo";
const name = embedderArg(argv, "bge-m3");
const embedder = EMBEDDERS[name];
const embed = embedderFor(name);

const items = (JSON.parse(readFileSync(join(root, "evals", "products.json"), "utf8")) as { items: Item[] }).items;
const descriptions = JSON.parse(readFileSync(join(root, "db", "policies", "product-descriptions.json"), "utf8")) as Record<string, string>;

const url = process.env.DATABASE_URL;
if (!url) fail("DATABASE_URL is not set. Run it with npm run compare:search (step-09-dev).");
const db = new pg.Client({ connectionString: withVerifiedTls(url) });
try {
  await db.connect();
} catch (error) {
  fail(`Could not connect to the database (${(error as { code?: string }).code ?? "unknown error"}). Check DATABASE_URL.`);
}

/**
 * Full text. plainto_tsquery joins the question's words with AND, so a
 * natural question ("How much is the 750ml?") would need every word in the
 * product. Swapping & for | lets ANY word match; ts_rank_cd ranks by how
 * many and how close.
 */
const FULL_TEXT_SQL = `
  SELECT p.name
    FROM products p,
         (SELECT replace(plainto_tsquery('english', $2)::text, ' & ', ' | ')::tsquery AS q) AS t
   WHERE p.org_id = $1
     AND to_tsvector('english', p.name || ' ' || coalesce(p.description, '')) @@ t.q
   ORDER BY ts_rank_cd(to_tsvector('english', p.name || ' ' || coalesce(p.description, '')), t.q) DESC, p.name
   LIMIT $3`;

/** ILIKE on the name, for the question's code-like words only (a word with a digit). */
const ILIKE_SQL = `
  SELECT p.name
    FROM products p
   WHERE p.org_id = $1 AND p.name ILIKE ANY ($2::text[])
   ORDER BY p.name
   LIMIT $3`;

const codeWords = (question: string) =>
  (question.match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => /\d/.test(w)).map((w) => `%${w.replace(/[%_\\]/g, "\\$&")}%`);

/** Reciprocal rank fusion: each list gives 1/(RRF_K + rank); the sums decide. */
function fuse(lists: string[][]): string[] {
  const score = new Map<string, number>();
  for (const list of lists) list.forEach((n, i) => score.set(n, (score.get(n) ?? 0) + 1 / (RRF_K + i + 1)));
  return [...score.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([n]) => n);
}

const results: { item: Item; by: Record<Method, Ranked>; bestMeaning: number | null }[] = [];
try {
  await db.query("BEGIN");
  const query: TenantQuery = await actAs(db, orgId);

  // Describe and embed this company's products, inside the rolled-back transaction.
  const names = Object.keys(descriptions);
  const vectors = await embed(names.map((n) => descriptions[n]!));
  let described = 0;
  for (const [i, product] of names.entries()) {
    if (await setProductDescription(query, product, descriptions[product]!, vectors[i]!, embedder.model)) described++;
  }
  if (described === 0) fail(`Company ${orgId} has none of the demo products on this branch. Pass --org with a seeded company.`);

  const questions = await embed(items.map((item) => item.question));
  for (const [i, item] of items.entries()) {
    const fullText = (await query<{ name: string }>(FULL_TEXT_SQL, [item.question, DEPTH])).map((r) => r.name);
    const words = codeWords(item.question);
    const ilike = words.length === 0 ? [] : (await query<{ name: string }>(ILIKE_SQL, [words, DEPTH])).map((r) => r.name);
    // threshold -2: keep the whole list, so fusion sees the ranks; the threshold is applied below.
    const all = await searchProducts(query, questions[i]!, { ...embedder, threshold: -2 }, DEPTH);
    const meaningKept = all.hits.filter((h) => h.similarity >= embedder.threshold).map((h) => h.product);
    const meaningAll = all.hits.map((h) => h.product);
    const tool = await searchProducts(query, questions[i]!, embedder, TOP, item.question);
    const abstainHybrid = meaningKept.length === 0 && fullText.length === 0;
    results.push({
      item,
      bestMeaning: all.best,
      by: {
        "words (full text)": { names: fullText.slice(0, TOP) },
        "words (ILIKE)": { names: ilike.slice(0, TOP) },
        meaning: { names: meaningKept.slice(0, TOP) },
        // Fuse the full meaning list (not only what cleared the threshold): a
        // product that is rank 4 by meaning and rank 1 by words should still win.
        "hybrid (RRF)": { names: abstainHybrid ? [] : fuse([fullText, meaningKept.length > 0 ? meaningAll : []]).slice(0, TOP) },
        "hybrid + codes": {
          names: abstainHybrid && ilike.length === 0 ? [] : fuse([ilike, fullText, meaningKept.length > 0 ? meaningAll : []]).slice(0, TOP),
        },
        "meaning + codes": { names: tool.hits.map((h) => h.product) },
      },
    });
  }
} catch (error) {
  fail(`The comparison failed: ${(error as Error).message}`);
} finally {
  // Always: nothing is kept.
  await db.query("ROLLBACK").catch(() => {});
  await db.end().catch(() => {});
}

const methods: Method[] = ["words (full text)", "words (ILIKE)", "meaning", "hybrid (RRF)", "hybrid + codes", "meaning + codes"];
const right = (item: Item, r: Ranked) => (item.expect === "abstain" ? r.names.length === 0 : r.names.some((n) => item.expect.includes(n)));

console.log(`Search by words vs by meaning: ${items.length} product questions, company ${orgId}, ${embedder.model}, threshold ${embedder.threshold}\n`);
for (const { item, by, bestMeaning } of results) {
  console.log(`[${item.kind}] ${item.question}   expected: ${item.expect === "abstain" ? "abstain" : item.expect.join(" or ")}`);
  for (const m of methods) {
    console.log(`   ${right(item, by[m]) ? "PASS" : "MISS"}  ${m.padEnd(18)} ${by[m].names.length ? by[m].names.join(" | ") : "(nothing)"}`);
  }
  console.log(`         best meaning similarity ${bestMeaning?.toFixed(3) ?? "none"}\n`);
}

console.log(`${"method".padEnd(18)}  code   meaning  off-topic  total`);
for (const m of methods) {
  const count = (kind: Item["kind"]) => {
    const of = results.filter((r) => r.item.kind === kind);
    return `${of.filter((r) => right(r.item, r.by[m])).length}/${of.length}`;
  };
  const total = results.filter((r) => right(r.item, r.by[m])).length;
  console.log(`${m.padEnd(18)}  ${count("code").padEnd(5)}  ${count("meaning").padEnd(7)}  ${count("off-topic").padEnd(9)}  ${total}/${results.length}`);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
