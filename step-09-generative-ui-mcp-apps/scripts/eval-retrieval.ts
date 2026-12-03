/**
 * Measures retrieval: does search_sales_policy find the right rule, and does
 * it abstain when the policies don't cover a question?
 *
 *   npm run eval:retrieval                               test embedder, offline (what CI runs)
 *   npm run eval:retrieval -- --embedder=bge-m3          the real model (the measured run; .env.workers-ai)
 *   npm run eval:retrieval -- --embedder=bge-m3 --sweep  the scores at every threshold from 0.20 to 0.85, to choose one
 *   npm run eval:retrieval -- --threshold=0.6            score at another threshold than the embedder's
 *   npm run eval:retrieval -- --baseline evals/baseline-test-embedder.json        fail if a score drops (CI)
 *   npm run eval:retrieval -- --write-baseline evals/baseline-test-embedder.json  record today's scores
 *
 * How it works, in ONE transaction that is always ROLLED BACK (nothing is
 * left in the database):
 *   1. each company in evals/retrieval.json gets a fresh, random company id;
 *   2. its policies are split, embedded and stored AS THE CONNECTOR for that
 *      company, exactly as npm run embed and add_policy_document do;
 *   3. each question is embedded and asked through searchPolicies, the SAME
 *      function the tool uses, as the connector for the question's company.
 *
 * Two scores:
 *   - found in top 3: answerable questions whose expected rule is among
 *     the returned passages (at or above the threshold);
 *   - correct abstentions: off-topic questions that abstained. It also
 *     counts answerable questions that WRONGLY abstained.
 *
 * DATABASE_URL (an OWNER string) comes from --env-file and is never printed:
 * step-09-dev locally, a throwaway pgvector container in CI.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { EMBEDDERS } from "../src/search/embedders.ts";
import { replaceDocument, searchPolicies, splitRules, titleOf, type PolicyHit } from "../src/search/policies.ts";
import { actAs } from "./lib/as-connector.ts";
import { embedderArg, embedderFor } from "./lib/workers-ai.ts";

interface Item {
  company: string;
  question: string;
  expect: { document: string; line: number } | "abstain";
}
interface QuestionSet {
  companies: Record<string, string>;
  items: Item[];
}
interface Scores {
  foundInTop3: number;
  answerable: number;
  correctAbstentions: number;
  offTopic: number;
  wrongAbstentions: number;
}

const root = join(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const value = (flag: string) => {
  const inline = argv.find((a) => a.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
};

const name = embedderArg(argv, "test");
const embedder = EMBEDDERS[name];
const embed = embedderFor(name);
const threshold = value("--threshold") === undefined ? embedder.threshold : Number(value("--threshold"));
if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) fail("--threshold must be a number between -1 and 1");

const set = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")) as QuestionSet;
const url = process.env.DATABASE_URL;
if (!url) fail("DATABASE_URL is not set. Run it with npm run eval:retrieval (step-09-dev), or set DATABASE_URL to a throwaway database.");

const db = new pg.Client({ connectionString: withVerifiedTls(url) });
try {
  await db.connect();
} catch (error) {
  fail(`Could not connect to the database (${(error as { code?: string }).code ?? "unknown error"}). Check DATABASE_URL.`);
}

// Every question's top three, with NO threshold applied yet, so the sweep
// can score every threshold from the same search results.
const results: { item: Item; top: PolicyHit[] }[] = [];
try {
  await db.query("BEGIN");
  const orgs: Record<string, string> = {};
  for (const [company, folder] of Object.entries(set.companies)) {
    orgs[company] = `eval-${company}-${crypto.randomUUID().slice(0, 8)}`;
    const query = await actAs(db, orgs[company]!);
    for (const file of readdirSync(join(root, folder)).filter((f) => f.endsWith(".md")).sort()) {
      const text = readFileSync(join(root, folder, file), "utf8");
      const split = splitRules(text);
      if ("error" in split) fail(`${folder}/${file}: ${split.error}`);
      const slug = basename(file, ".md");
      await replaceDocument(query, { slug, title: titleOf(text) ?? slug, updatedBy: "eval", model: embedder.model }, split.rules, await embed(split.rules.map((r) => r.content)));
    }
  }

  const questions = await embed(set.items.map((item) => item.question));
  for (const [i, item] of set.items.entries()) {
    const query = await actAs(db, orgs[item.company]!);
    // threshold -2: keep all three (similarity is never below -1), score them below.
    const { hits } = await searchPolicies(query, questions[i]!, { ...embedder, threshold: -2 });
    results.push({ item, top: hits });
  }
} catch (error) {
  fail(`The eval failed: ${(error as Error).message}`);
} finally {
  // Always: the eval leaves nothing behind.
  await db.query("ROLLBACK").catch(() => {});
  await db.end().catch(() => {});
}

function score(at: number): Scores {
  const s: Scores = { foundInTop3: 0, answerable: 0, correctAbstentions: 0, offTopic: 0, wrongAbstentions: 0 };
  for (const { item, top } of results) {
    const kept = top.filter((hit) => hit.similarity >= at);
    if (item.expect === "abstain") {
      s.offTopic++;
      if (kept.length === 0) s.correctAbstentions++;
    } else {
      const want = item.expect;
      s.answerable++;
      if (kept.length === 0) s.wrongAbstentions++;
      else if (kept.some((hit) => hit.document === want.document && hit.line === want.line)) s.foundInTop3++;
    }
  }
  return s;
}

const summary = (s: Scores) =>
  `found in top 3: ${s.foundInTop3}/${s.answerable}   correct abstentions: ${s.correctAbstentions}/${s.offTopic}   wrongly abstained: ${s.wrongAbstentions}`;

console.log(`Retrieval eval: ${results.length} questions, embedder ${embedder.model}, threshold ${threshold}\n`);
for (const { item, top } of results) {
  const kept = top.filter((hit) => hit.similarity >= threshold);
  const expected = item.expect === "abstain" ? "abstain" : `${item.expect.document} ${item.expect.line}`;
  const ok =
    item.expect === "abstain"
      ? kept.length === 0
      : kept.some((hit) => item.expect !== "abstain" && hit.document === item.expect.document && hit.line === item.expect.line);
  const best = top[0] ? `${top[0].document} ${top[0].line} (${top[0].similarity.toFixed(3)})` : "none";
  console.log(`${ok ? "PASS" : "MISS"}  [${item.company}] ${item.question}\n      expected ${expected}; best ${best}${kept.length === 0 ? "; abstained" : ""}`);
}
const scores = score(threshold);
console.log(`\n${summary(scores)}`);

if (argv.includes("--sweep")) {
  console.log("\nthreshold  found  abstained-correctly  wrongly-abstained");
  for (let t = 0.2; t <= 0.851; t += 0.05) {
    const s = score(t);
    console.log(`${t.toFixed(2).padStart(9)}  ${`${s.foundInTop3}/${s.answerable}`.padStart(5)}  ${`${s.correctAbstentions}/${s.offTopic}`.padStart(19)}  ${String(s.wrongAbstentions).padStart(17)}`);
  }
}

const write = value("--write-baseline");
if (write) {
  writeFileSync(join(root, write), `${JSON.stringify({ embedder: embedder.model, threshold, ...scores }, null, 2)}\n`);
  console.log(`\nBaseline written to ${write}.`);
}

const baselineFile = value("--baseline");
if (baselineFile) {
  if (!existsSync(join(root, baselineFile))) {
    fail(`\n${baselineFile} doesn't exist yet. Run once: npm run eval:retrieval -- --write-baseline ${baselineFile}, then commit it.`);
  }
  const baseline = JSON.parse(readFileSync(join(root, baselineFile), "utf8")) as Scores & { embedder: string; threshold: number };
  if (baseline.embedder !== embedder.model) fail(`The baseline is for ${baseline.embedder}, not ${embedder.model}.`);
  const drops: string[] = [];
  if (scores.foundInTop3 < baseline.foundInTop3) drops.push(`found in top 3 dropped from ${baseline.foundInTop3} to ${scores.foundInTop3}`);
  if (scores.correctAbstentions < baseline.correctAbstentions) {
    drops.push(`correct abstentions dropped from ${baseline.correctAbstentions} to ${scores.correctAbstentions}`);
  }
  if (drops.length > 0) fail(`\nRetrieval got worse than the baseline: ${drops.join("; ")}.`);
  console.log(`\nNo drop against ${baselineFile}.`);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
