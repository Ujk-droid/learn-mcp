import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { replaceDocument, splitRules, titleOf } from "../src/search/policies.ts";
import { asConnector } from "./lib/as-connector.ts";
import { embedTexts, parseEmbedder } from "./lib/embedder.ts";

const root = join(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const orgIndex = argv.indexOf("--org");
const orgId = orgIndex === -1 ? undefined : argv[orgIndex + 1];
const termsIndex = argv.indexOf("--terms");
const terms = termsIndex === -1 ? undefined : argv[termsIndex + 1];
const embedder = parseEmbedder(argv, "bge-m3");
if (!orgId || !terms || !/^[a-z0-9-]+$/.test(terms)) {
  console.error("Usage: node --env-file=.env.step-21-dev --env-file=.env.workers-ai scripts/embed.ts --org <orgId> --terms <apex-steel|corner-cart> [--embedder test|bge-m3]");
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set (owner role).");
  process.exit(1);
}
const db = new pg.Client({ connectionString: withVerifiedTls(url) });
await db.connect();
try {
  const folder = join(root, "db", "policies", terms);
  await asConnector(db, orgId, async (query) => {
    for (const file of readdirSync(folder).filter((name) => name.endsWith(".md")).sort()) {
      const text = readFileSync(join(folder, file), "utf8");
      const split = splitRules(text);
      if ("error" in split) throw new Error(`${file}: ${split.error}`);
      const vectors = await embedTexts(split.rules.map((rule) => rule.content), embedder);
      const saved = await replaceDocument(
        query,
        { slug: basename(file, ".md"), title: titleOf(text) ?? basename(file, ".md"), updatedBy: "npm run embed", model: embedder.model },
        split.rules,
        vectors,
      );
      console.log(`  ${basename(file, ".md").padEnd(14)} ${saved.passages} passage(s), ${embedder.model}`);
    }
  });
  console.log(`Embedded supplier terms for company ${orgId}.`);
} catch (error) {
  console.error(`Embedding failed and was rolled back: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
