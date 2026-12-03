/**
 * Applies the numbered SQL files in db/migrations/ to Neon, once each, in order.
 *
 *   npm run db:migrate              step-09-dev branch (DATABASE_URL from .env.step-09-dev)
 *   npm run db:migrate:status       what has run there, and what is pending
 *   npm run db:migrate:prod         step-09 branch (DATABASE_URL from .env.step-09)
 *   npm run db:migrate:prod:status
 *
 * DATABASE_URL here is always the OWNER role (neondb_owner): only the owner
 * may change the schema. The Worker's connector role can't, by design.
 *
 * Runs on Node 24 directly (Node strips the TypeScript types), so there is no
 * build step. Node's --env-file loads DATABASE_URL; this script never prints it.
 *
 * Rules it enforces (book lesson 19.6):
 * - Each file runs inside its own transaction, together with the row that
 *   records it, so a file either fully applies or leaves no trace.
 * - A file that already ran is never run again.
 * - A file that already ran must not change. Its SHA-256 is stored, and an
 *   edit stops the run: write a new numbered migration instead.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
// The .ts extension is how Node finds the file; src/ code imports without it.
import { withVerifiedTls } from "../src/db/connection-string.ts";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");
// 0001_some_name.sql: four digits, so files sort in the order they must run.
const FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;
// Any fixed number works; it just has to be the same for every run of this script.
const LOCK_ID = 5_050_505;

interface AppliedRow {
  version: string;
  checksum: string;
  applied_at: Date;
}

async function main(): Promise<void> {
  const statusOnly = process.argv.includes("--status");
  const url = process.env.DATABASE_URL;
  if (!url) {
    fail("DATABASE_URL is not set. Put the OWNER role's Neon connection string in .env.step-09-dev (or .env.step-09).");
  }

  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => FILE_PATTERN.test(f)).sort();
  const db = new pg.Client({ connectionString: withVerifiedTls(url) });
  try {
    await db.connect();
  } catch (error) {
    // Print only the error code: a connection message can include the host.
    fail(`Could not connect to Neon (${(error as { code?: string }).code ?? "unknown error"}). Check DATABASE_URL.`);
  }

  try {
    // Only one migration run at a time per database. A second run waits
    // here until the first finishes, then sees its files as already applied.
    await db.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);

    // The runner's own bookkeeping table: one row per file that has run.
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version    text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await db.query<AppliedRow>(
      "SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version",
    );
    const applied = new Map(rows.map((r) => [r.version, r]));

    // Refuse to continue if a file that already ran has been edited.
    for (const file of files) {
      const done = applied.get(file);
      if (done && done.checksum !== checksum(await readFile(join(MIGRATIONS_DIR, file), "utf8"))) {
        fail(`${file} has changed since it was applied. Don't edit applied migrations: add a new numbered file instead.`);
      }
    }

    if (statusOnly) {
      for (const file of files) {
        const done = applied.get(file);
        console.log(`${done ? "applied" : "pending"}  ${file}${done ? `  (${done.applied_at.toISOString()})` : ""}`);
      }
      for (const version of applied.keys()) {
        if (!files.includes(version)) console.log(`missing  ${version}  (recorded as applied, but the file is gone)`);
      }
      return;
    }

    const pending = files.filter((f) => !applied.has(f));
    if (pending.length === 0) {
      console.log("Nothing to apply: the database is up to date.");
      return;
    }

    for (const file of pending) {
      const sql = await readFile(join(MIGRATIONS_DIR, file), "utf8");
      try {
        await db.query("BEGIN");
        await db.query(sql); // the whole file, statement by statement
        await db.query("INSERT INTO public.schema_migrations (version, checksum) VALUES ($1, $2)", [file, checksum(sql)]);
        await db.query("COMMIT");
        console.log(`applied  ${file}`);
      } catch (error) {
        await db.query("ROLLBACK");
        const e = error as { message?: string; detail?: string; hint?: string };
        fail(`${file} failed and was rolled back: ${e.message}` + (e.detail ? `\n  detail: ${e.detail}` : "") + (e.hint ? `\n  hint: ${e.hint}` : ""));
      }
    }
  } finally {
    await db.end().catch(() => {}); // closing the connection also releases the lock
  }
}

function checksum(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

await main();
