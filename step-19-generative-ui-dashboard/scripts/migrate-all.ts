/**
 * Runs the SAME numbered migrations on EVERY tenant database: the shared
 * database first, then each dedicated (enterprise) database. Each database
 * keeps its own schema_migrations table, so each one is brought up to date
 * independently, and a file that already ran there is skipped.
 *
 *   npm run db:migrate:all            development: .env.step-11-dev, then every .env.tenant-<name>-dev
 *   npm run db:migrate:all -- --status
 *   npm run db:migrate:all:prod       production:  .env.step-11,     then every .env.tenant-<name>
 *   npm run db:migrate:all:staging    staging:     .env.staging,     then every .env.staging-tenant-<name>
 *                                     (step 18: the borrowed step-10 branch and step 09's dedicated database)
 *
 * Each env file holds one OWNER string as DATABASE_URL, exactly like
 * .env.step-11-dev. They are all git-ignored (.env*), and this script never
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
const staging = process.argv.includes("--staging");
if (production && staging) {
  console.error("Choose --prod or --staging, not both.");
  process.exit(1);
}
const passThrough = process.argv.slice(2).filter((arg) => arg !== "--prod" && arg !== "--staging");

const shared = staging ? ".env.staging" : production ? ".env.step-11" : ".env.step-11-dev";
// .env.tenant-acme-dev (development), .env.tenant-acme (production) or
// .env.staging-tenant-acme (staging). The patterns never overlap.
const dedicatedPattern = staging
  ? /^\.env\.staging-tenant-[a-z0-9-]+$/
  : production
    ? /^\.env\.tenant-[a-z0-9-]+(?<!-dev)$/
    : /^\.env\.tenant-[a-z0-9-]+-dev$/;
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
