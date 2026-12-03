/**
 * Loads a company's sales policies and product descriptions, with their
 * embeddings, into ONE database:
 *
 *   npm run embed -- --org <orgId> --policies fern-valley      policies from db/policies/fern-valley/*.md
 *   npm run embed -- --org <orgId> --products                  descriptions from db/policies/product-descriptions.json
 *   npm run embed -- --org <orgId> --policies riverside --products
 *
 *   npm run embed            step-09-dev branch (.env.step-09-dev)
 *   npm run embed:prod       step-09 branch     (.env.step-09)
 *   dedicated company:       node --env-file=.env.tenant-enterprise-dev --env-file-if-exists=.env.workers-ai scripts/embed.ts --org <orgId> ...
 *
 * Embeds with bge-m3 through the Workers AI REST API (.env.workers-ai, see
 * scripts/lib/workers-ai.ts), or with --embedder=test offline. The Worker
 * searches with bge-m3, so load production data with bge-m3: rows made by
 * another model are never compared with its questions.
 *
 * Each document is split into one passage per numbered rule and REPLACES
 * the company's document with the same name (its file name), exactly as the
 * add_policy_document tool does. Everything is written as the CONNECTOR
 * role for that company only (scripts/lib/as-connector.ts), so row-level
 * security checks every row. Embeds first, then writes in one transaction.
 *
 * DATABASE_URL (the owner string) comes from --env-file and is never printed.
 */
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { EMBEDDERS } from "../src/search/embedders.ts";
import { replaceDocument, setProductDescription, splitRules, titleOf } from "../src/search/policies.ts";
import { asConnector } from "./lib/as-connector.ts";
import { embedderArg, embedderFor } from "./lib/workers-ai.ts";

const root = join(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const value = (flag: string) => {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
};

const orgId = value("--org");
const policies = value("--policies");
const products = argv.includes("--products");
if (!orgId || (!policies && !products)) {
  fail("Usage: npm run embed -- --org <orgId> [--policies <folder in db/policies>] [--products] [--embedder=test|bge-m3]");
}
if (policies && !/^[a-z0-9-]+$/.test(policies)) fail("--policies takes a folder name in db/policies, e.g. fern-valley");

const name = embedderArg(argv, "bge-m3");
const embedder = EMBEDDERS[name];
const embed = embedderFor(name);
const url = process.env.DATABASE_URL;
if (!url) fail("DATABASE_URL is not set. Put the OWNER role's Neon connection string in .env.step-09-dev (or .env.step-09).");

const db = new pg.Client({ connectionString: withVerifiedTls(url) });
try {
  await db.connect();
} catch (error) {
  fail(`Could not connect to Neon (${(error as { code?: string }).code ?? "unknown error"}). Check DATABASE_URL.`);
}

try {
  if (policies) {
    const folder = join(root, "db", "policies", policies);
    for (const file of readdirSync(folder).filter((f) => f.endsWith(".md")).sort()) {
      const text = readFileSync(join(folder, file), "utf8");
      const slug = basename(file, ".md");
      const split = splitRules(text);
      if ("error" in split) fail(`${policies}/${file}: ${split.error}`);
      const vectors = await embed(split.rules.map((rule) => rule.content));
      const saved = await asConnector(db, orgId, (query) =>
        replaceDocument(query, { slug, title: titleOf(text) ?? slug, updatedBy: "npm run embed", model: embedder.model }, split.rules, vectors),
      );
      console.log(`  ${slug.padEnd(14)} version ${saved.version}, ${saved.passages} passage(s)`);
    }
  }

  if (products) {
    const descriptions = JSON.parse(readFileSync(join(root, "db", "policies", "product-descriptions.json"), "utf8")) as Record<string, string>;
    const names = Object.keys(descriptions);
    const vectors = await embed(names.map((n) => descriptions[n]!));
    const updated = await asConnector(db, orgId, async (query) => {
      let count = 0;
      for (const [i, product] of names.entries()) {
        if (await setProductDescription(query, product, descriptions[product]!, vectors[i]!, embedder.model)) count++;
      }
      return count;
    });
    console.log(`  products       ${updated} of ${names.length} described and embedded (the others aren't in this company's catalog)`);
  }
  console.log(`Done for company ${orgId}, with ${embedder.model}.`);
} catch (error) {
  fail(`Embedding failed and was rolled back: ${(error as Error).message}`);
} finally {
  await db.end().catch(() => {});
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
