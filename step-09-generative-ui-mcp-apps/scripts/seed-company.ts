/**
 * Gives a company the demo sales data, so a signed-in account sees it:
 *
 *   npm run db:seed -- --org <orgId>          step-09-dev branch (.env.step-09-dev)
 *   npm run db:seed:prod -- --org <orgId>     step-09 branch (.env.step-09)
 *
 * Runs as the OWNER role, which skips row-level security on Neon: copying
 * from 'demo' to your company touches two companies in one statement, which
 * the connector role (one company per transaction) can never do.
 *
 * Find your company id in the auth database (D1), after signing in once:
 *   local:      npx wrangler d1 execute learn-mcp-step-09-auth --local  --command "SELECT id, name FROM organization"
 *   production: npx wrangler d1 execute learn-mcp-step-09-auth --remote --command "SELECT id, name FROM organization"
 *
 * Copies from the 'demo' company (migration 0001-0004) in one transaction.
 * If the company already has sales data, it copies nothing.
 * DATABASE_URL comes from Node's --env-file and is never printed.
 */
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { copyCompanySales } from "../src/db/seed.ts";

const SOURCE_ORG = "demo";

const flag = process.argv.indexOf("--org");
const targetOrg = flag === -1 ? undefined : process.argv[flag + 1];
if (!targetOrg) fail("Usage: npm run db:seed -- --org <your-company-id>");
const url = process.env.DATABASE_URL;
if (!url) fail("DATABASE_URL is not set. Put the OWNER role's Neon connection string in .env.step-09-dev (or .env.step-09).");

const db = new pg.Client({ connectionString: withVerifiedTls(url) });
try {
  await db.connect();
} catch (error) {
  fail(`Could not connect to Neon (${(error as { code?: string }).code ?? "unknown error"}). Check DATABASE_URL.`);
}

try {
  const result = await copyCompanySales(db, SOURCE_ORG, targetOrg);
  if (!result.copied) {
    console.log(`Company ${targetOrg} already has sales data. Nothing copied.`);
  } else {
    console.log(`Copied the demo sales data into company ${targetOrg}:`);
    for (const [table, rows] of Object.entries(result.counts)) console.log(`  ${table.padEnd(12)} ${rows} rows`);
  }
} catch (error) {
  fail(`Seeding failed and was rolled back: ${(error as Error).message}`);
} finally {
  await db.end().catch(() => {});
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
