import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * The tests use the step-11-dev branch, through TWO roles, never production:
 *
 * - The CONNECTOR (stockroom_app), exactly as the Worker connects: the
 *   HYPERDRIVE binding points at the string in .env
 *   (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE, the same
 *   variable `wrangler dev` reads).
 * - The OWNER (neondb_owner), for test setup only: seeding companies,
 *   cleaning up, and the data matrix's planted bugs (made inside a
 *   transaction that is always rolled back). DATABASE_URL from .env.step-11-dev.
 *
 * Both are passed into the test runtime and never printed. Without them, the
 * Neon tests skip and say why; the static checks still run.
 */
const fromFile = (file: string, key: string): string | undefined =>
  existsSync(file) ? parseEnv(readFileSync(file, "utf8"))[key] : undefined;

const HYPERDRIVE_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const CONNECTOR_URL = process.env[HYPERDRIVE_VAR] ?? fromFile(".env", HYPERDRIVE_VAR) ?? "";
// Step 07: the dedicated (enterprise) tenant database, also as the connector.
const ENTERPRISE_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE";
const ENTERPRISE_URL = process.env[ENTERPRISE_VAR] ?? fromFile(".env", ENTERPRISE_VAR) ?? "";
// Its owner string, for test setup on that database (seeding the enterprise company).
const ENTERPRISE_OWNER_URL = process.env.ENTERPRISE_OWNER_DATABASE_URL ?? fromFile(".env.tenant-enterprise-dev", "DATABASE_URL") ?? "";
const OWNER_URL = process.env.OWNER_DATABASE_URL ?? fromFile(".env.step-11-dev", "DATABASE_URL") ?? "";

// With no connector string, the binding still needs SOME address. Nothing
// listens on port 9 (discard), so a test that forgot to skip fails fast.
const UNREACHABLE = "postgresql://nobody:nothing@127.0.0.1:9/none";

// The plugin reads the binding's local string from this variable, as
// `wrangler dev` does, so set it here (inside this test process only).
process.env[HYPERDRIVE_VAR] = CONNECTOR_URL || UNREACHABLE;
process.env[ENTERPRISE_VAR] = ENTERPRISE_URL || UNREACHABLE;

/** The files the static checks read (src/**\/*.ts and db/migrations/*.sql), as path -> text. */
function readTree(dir: string, extension: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith(extension)) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(".", path).replaceAll("\\", "/")] = readFileSync(path, "utf8");
  }
  return files;
}

// Runs the tests inside the real Workers runtime (workerd via Miniflare),
// using the same wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The AI binding is always remote, which would make every test run log
      // in to Cloudflare. The tests never call it (EMBEDDER=test below), so
      // keep them offline: no Cloudflare account or login needed for npm test.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Test-only values, so tests never depend on a developer's .dev.vars.
          // This "secret" protects nothing: it only exists inside the test run.
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          // Step 16: seals confirmations in the tests only (at least 32 bytes).
          REQUEST_STATE_SECRET: "test-only-request-state-key-0123456789abcdef",
          BETTER_AUTH_URL: "http://localhost:8787",
          // Your machine connects to Neon across the internet, and a connect
          // sometimes fails. Try it up to 5 times (production tries 2; see
          // wrangler.jsonc), for the shared and enterprise databases alike.
          // Only the connect is retried, never a query.
          DB_CONNECT_ATTEMPTS: "5",
          // Handed to tests/apply-migrations.ts, which creates the auth tables
          // in the test's local D1 before any test runs.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // Whether the HYPERDRIVE binding above points at a real database.
          TEST_HAS_CONNECTOR: CONNECTOR_URL.length > 0,
          // Whether the dedicated tenant database is reachable too (both strings set).
          TEST_HAS_ENTERPRISE: ENTERPRISE_URL.length > 0 && ENTERPRISE_OWNER_URL.length > 0,
          ENTERPRISE_OWNER_DATABASE_URL: ENTERPRISE_OWNER_URL,
          // The owner's string for test setup (see the top of this file).
          OWNER_DATABASE_URL: OWNER_URL,
          // The source and SQL the static checks read (workerd can't read files).
          TEST_SOURCES: readTree("src", ".ts"),
          TEST_SQL_MIGRATIONS: readTree("db/migrations", ".sql"),
          // Step 08: the policies and product descriptions the search tests load.
          TEST_POLICIES: readTree("db/policies", ".md"),
          TEST_PRODUCT_DESCRIPTIONS: readFileSync("db/policies/product-descriptions.json", "utf8"),
          // The deterministic, offline embedder: tests never call Workers AI.
          EMBEDDER: "test",
          // Step 15: polls see events at once (production waits 10 s; see wrangler.jsonc).
          EVENTS_SETTLE_SECONDS: "0",
          // Step 20: billing. Companies without a plan row are on Business here, so
          // the earlier steps' tests run as before; tests/billing.test.ts sets plans
          // itself. Fake TEST-mode Stripe values: no test ever reaches Stripe (its
          // calls are replaced with vi.spyOn), and these protect nothing.
          DEFAULT_PLAN: "business",
          BILLING_UPSELL: "on",
          STRIPE_SECRET_KEY: "sk_test_only_for_the_test_run",
          STRIPE_WEBHOOK_SECRET: "whsec_test_only_for_the_test_run_0123456789",
          STRIPE_PRICE_TEAM: "price_test_team",
          STRIPE_PRICE_BUSINESS: "price_test_business",
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./tests/apply-migrations.ts"],
    // Database tests make real round trips to Neon over the internet (from
    // your machine, not from Cloudflare next to the database), so allow more
    // than Vitest's default 5 seconds per test.
    testTimeout: 30_000,
    // The same for setup and cleanup hooks: cleanup deletes the test companies'
    // rows from every business table, one round trip each (16 tables by step 13),
    // which can pass Vitest's default 10 seconds from your machine.
    hookTimeout: 60_000,
  },
});
