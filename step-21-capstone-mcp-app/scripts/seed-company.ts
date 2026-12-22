/**
 * Seeds a demo company into the Neon database (OWNER role, DATABASE_URL).
 *   node --env-file=.env.step-21-dev scripts/seed-company.ts apex-steel <orgId>
 *   node --env-file=.env.step-21-dev scripts/seed-company.ts corner-cart <orgId>
 */
import pg from "pg";
import { withVerifiedTls } from "../src/db/connection-string.ts";
import { seedCompany, type SeedCompany } from "../src/db/seed.ts";

const [company, orgId] = process.argv.slice(2);
if (!company || !orgId || !["apex-steel", "corner-cart"].includes(company)) {
  console.error("Usage: node scripts/seed-company.ts <apex-steel|corner-cart> <orgId>");
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL is not set (owner role)."); process.exit(1); }
const db = new pg.Client({ connectionString: withVerifiedTls(url) });
await db.connect();
try {
  await seedCompany(db, orgId, company as SeedCompany);
  console.log(`Seeded ${company} for org ${orgId}`);
} finally {
  await db.end();
}
