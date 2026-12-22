import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Creates Better Auth's tables in the test's local D1, from the same
// migrations/ files `wrangler d1 migrations apply` uses. Already-applied
// migrations are skipped, so running this before every test file is cheap.
const { DB, TEST_MIGRATIONS } = env as unknown as { DB: D1Database; TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(DB, TEST_MIGRATIONS);
