import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { replaceDocument, searchPolicies, splitRules, titleOf, type PolicyHit } from "../src/search/policies.ts";
import { actAs } from "./lib/as-connector.ts";
import { embedTexts, parseEmbedder } from "./lib/embedder.ts";

interface Item {
  company: string;
  question: string;
  expect: { document: string; line: number } | "abstain";
}
interface QuestionSet {
  about: string;
  companies: Record<string, string>;
  items: Item[];
}
interface Scores {
  foundInTop3: number;
  answerable: number;
  correctAbstentions: number;
  offTopic: number;
}

const root = join(import.meta.dirname, "..");
const set = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")) as QuestionSet;
const embedder = parseEmbedder(process.argv.slice(2), "test");
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Use --env-file=.env.step-21-dev or a throwaway database.");
  process.exit(1);
}
const db = new pg.Client({ connectionString: withVerifiedTls(url) });
await db.connect();

const questionVectors = await embedTexts(set.items.map((item) => item.question), embedder);
const results: { item: Item; top: PolicyHit[] }[] = [];
try {
  await db.query("BEGIN");
  const orgs: Record<string, string> = {};
  for (const [company, folder] of Object.entries(set.companies)) {
    orgs[company] = `eval-${company}-${crypto.randomUUID().slice(0, 8)}`;
    const query = await actAs(db, orgs[company]!);
    for (const file of readdirSync(join(root, folder)).filter((name) => name.endsWith(".md")).sort()) {
      const text = readFileSync(join(folder, file), "utf8");
      const split = splitRules(text);
      if ("error" in split) throw new Error(`${file}: ${split.error}`);
      const vectors = await embedTexts(split.rules.map((rule) => rule.content), embedder);
      await replaceDocument(
        query,
        { slug: basename(file, ".md"), title: titleOf(text) ?? basename(file, ".md"), updatedBy: "eval:retrieval", model: embedder.model },
        split.rules,
        vectors,
      );
    }
  }
  for (const [index, item] of set.items.entries()) {
    const query = await actAs(db, orgs[item.company]!);
    const { hits } = await searchPolicies(query, questionVectors[index]!, embedder, 3, -2);
    results.push({ item, top: hits });
  }
} catch (error) {
  console.error(`The retrieval eval failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await db.query("ROLLBACK").catch(() => {});
  await db.end();
}

const scores: Scores = { foundInTop3: 0, answerable: 0, correctAbstentions: 0, offTopic: 0 };
for (const { item, top } of results) {
  const kept = top.filter((hit) => hit.similarity >= embedder.threshold);
  const expected = item.expect;
  const ok = expected === "abstain"
    ? kept.length === 0
    : kept.some((hit) => hit.document === expected.document && hit.line === expected.line);
  if (expected === "abstain") {
    scores.offTopic++;
    if (ok) scores.correctAbstentions++;
  } else {
    scores.answerable++;
    if (ok) scores.foundInTop3++;
  }
  const best = top[0] ? `${top[0].document} ${top[0].line} (${top[0].similarity.toFixed(3)})` : "none";
  const label = expected === "abstain" ? "abstain" : `${expected.document} ${expected.line}`;
  console.log(`${ok ? "PASS" : "MISS"}  [${item.company}] ${item.question}\n      expected ${label}; best ${best}${kept.length === 0 ? "; abstained" : ""}`);
}
console.log(`\nfound in top 3: ${scores.foundInTop3}/${scores.answerable}   correct abstentions: ${scores.correctAbstentions}/${scores.offTopic}`);
if (scores.foundInTop3 < 10 || scores.correctAbstentions < 2) process.exitCode = 1;
