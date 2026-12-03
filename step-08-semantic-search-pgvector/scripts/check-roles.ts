/**
 * The role check against a live Neon branch, as the OWNER (it reads the
 * catalog and asks Postgres what the connector role may do):
 *
 *   npm run check:roles          step-08-dev (DATABASE_URL from .env.step-08-dev)
 *   npm run check:roles:prod     step-08     (DATABASE_URL from .env.step-08)
 *
 * Read-only: it changes nothing. Fails (exit 1) on any problem. See
 * scripts/lib/role-check.ts for the checks. The connection string is never printed.
 */
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { checkRoles } from "./lib/role-check.ts";

const url = process.env.DATABASE_URL;
if (!url) fail("DATABASE_URL is not set. Put the OWNER role's connection string in .env.step-08-dev (or .env.step-08).");

const db = new pg.Client({ connectionString: withVerifiedTls(url) });
try {
  await db.connect();
} catch (error) {
  fail(`Could not connect to Neon (${(error as { code?: string }).code ?? "unknown error"}). Check DATABASE_URL.`);
}

try {
  // Read-only, and rolled back regardless: a check must never change the database.
  await db.query("BEGIN READ ONLY");
  const { problems, owner } = await checkRoles(db);
  await db.query("ROLLBACK");

  console.log(
    owner.bypassesRls
      ? `Owner role ${owner.name} skips row-level security (expected on Neon). It runs migrations and seeds only, never the Worker.`
      : `Warning: owner role ${owner.name} does NOT skip row-level security, so with RLS forced it sees no company rows: ` +
          "seeding and test cleanup will find nothing. Check `SELECT rolname, rolbypassrls FROM pg_roles` and tell your instructor.",
  );
  if (problems.length === 0) {
    console.log("Role check passed: the connector can't skip row-level security, and every gap from lesson 19.10 is closed.");
  } else {
    for (const p of problems) console.error(`[${p.rule}]  ${p.detail}`);
    fail(`\nRole check FAILED: ${problems.length} problem(s).`);
  }
} finally {
  await db.end().catch(() => {});
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
