/**
 * Runs the SAME numbered migrations on EVERY tenant database: the shared
 * database first, then each dedicated (enterprise) database. Each database
 * keeps its own schema_migrations table, so each one is brought up to date
 * independently, and a file that already ran there is skipped.
 *
 *   npm run db:migrate:all            development: .env.step-08-dev, then every .env.tenant-<name>-dev
 *   npm run db:migrate:all -- --status
 *   npm run db:migrate:all:prod       production:  .env.step-08,     then every .env.tenant-<name>
 *
 * Each env file holds one OWNER string as DATABASE_URL, exactly like
 * .env.step-08-dev. They are all git-ignored (.env*), and this script never
 * reads or prints them: it hands each file to `node --env-file`, which runs
 * scripts/migrate.ts once per database.
 *
 * It stops at the first database that fails, so the databases never drift
 * further apart than one run: fix it, then run again.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const production = process.argv.includes("--prod");
const passThrough = process.argv.slice(2).filter((arg) => arg !== "--prod");

const shared = production ? ".env.step-08" : ".env.step-08-dev";
// .env.tenant-acme-dev (development) or .env.tenant-acme (production).
const dedicatedPattern = production ? /^\.env\.tenant-[a-z0-9-]+(?<!-dev)$/ : /^\.env\.tenant-[a-z0-9-]+-dev$/;
const dedicated = readdirSync(root).filter((name) => dedicatedPattern.test(name)).sort();

if (!existsSync(join(root, shared))) {
  console.error(`${shared} is missing. The shared database always comes first; see PLAN.md.`);
  process.exit(1);
}

for (const file of [shared, ...dedicated]) {
  console.log(`\n== ${file}`);
  try {
    execFileSync(process.execPath, [`--env-file=${file}`, "scripts/migrate.ts", ...passThrough], { cwd: root, stdio: "inherit" });
  } catch {
    console.error(`\nStopped: migrations failed for ${file}. The databases after it were not touched.`);
    process.exit(1);
  }
}
console.log(`\nAll ${1 + dedicated.length} tenant database(s) are up to date.`);
