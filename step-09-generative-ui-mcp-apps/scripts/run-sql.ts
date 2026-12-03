/**
 * Runs one .sql file against the step-09-dev branch (as the owner) and prints each
 * statement's result, so you can read SQL and check your prediction:
 *
 *   npm run db:query -- db/queries/flat-sales-anomalies.sql
 *
 * A development tool only: the Worker never runs SQL from a file or from the
 * model. DATABASE_URL comes from .env.step-09-dev (Node's --env-file) and is never
 * printed. The query files that change data wrap the change in BEGIN ...
 * ROLLBACK, so nothing they do is kept.
 */
import { readFile } from "node:fs/promises";
import pg from "pg";
// The .ts extension is how Node finds the file; src/ code imports without it.
import { withVerifiedTls } from "../src/db/connection-string.ts";

const file = process.argv[2];
if (!file) fail("Usage: npm run db:query -- <file.sql>");
const url = process.env.DATABASE_URL;
if (!url) fail("DATABASE_URL is not set. Put the step-09-dev OWNER connection string in .env.step-09-dev.");

// Print a DATE column as stored ('2026-01-16'). By default pg turns it into a
// JavaScript Date at local midnight, which shows as the previous day in UTC.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

const sql = await readFile(file, "utf8");
const db = new pg.Client({ connectionString: withVerifiedTls(url) });
try {
  await db.connect();
} catch (error) {
  fail(`Could not connect to Neon (${(error as { code?: string }).code ?? "unknown error"}). Check DATABASE_URL.`);
}

// Print each SELECT under the comment that comes right before it in the file,
// so the output reads like the file. Statements are split on semicolons at
// line ends, which is enough for these teaching files (no functions in them).
const statements = sql
  .split(/;\s*$/m)
  .map((s) => s.trim())
  .filter((s) => s.replace(/--.*$/gm, "").trim().length > 0);

try {
  for (const statement of statements) {
    const comments = statement.match(/^--.*$/gm)?.map((c) => c.replace(/^--\s?/, "")) ?? [];
    const result = await db.query(statement);
    if (comments.length) console.log(`\n${comments.join("\n")}`);
    if (result.command === "SELECT" || result.rows.length > 0) {
      console.table(result.rows);
    } else {
      console.log(`→ ${result.command}${result.rowCount === null ? "" : ` ${result.rowCount}`}`);
    }
  }
} catch (error) {
  await db.query("ROLLBACK").catch(() => {});
  fail(`Query failed: ${(error as Error).message}`);
} finally {
  await db.end().catch(() => {});
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
