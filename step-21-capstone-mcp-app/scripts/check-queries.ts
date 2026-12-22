/**
 * The query check, with no database: reads src/ and the business tables in
 * db/migrations/0001_inventory_schema.sql and db/migrations/0002_billing.sql, and
 * fails if any tenant-isolation rule is broken (see scripts/lib/query-check.ts).
 *
 *   npm run check:queries
 *
 * Run it before every commit. The data matrix test runs the same check.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { checkMigrations, checkSources, type Problem } from "./lib/query-check.ts";

const root = join(import.meta.dirname, "..");

function readTree(dir: string, extension: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith(extension)) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(root, path).replaceAll("\\", "/")] = readFileSync(path, "utf8");
  }
  return files;
}

const sources = readTree("src", ".ts");
const migrations = readTree("db/migrations", ".sql");
const problems: Problem[] = [...checkSources(sources), ...checkMigrations(migrations)];

if (problems.length === 0) {
  console.log(`Query check passed: ${Object.keys(sources).length} source files and ${Object.keys(migrations).length} migrations.`);
} else {
  for (const p of problems) console.error(`${p.file}  [${p.rule}]  ${p.detail}`);
  console.error(`\nQuery check FAILED: ${problems.length} problem(s).`);
  process.exit(1);
}
