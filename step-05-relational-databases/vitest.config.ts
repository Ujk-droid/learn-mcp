import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Neon tests run against the step-05-dev branch: DATABASE_URL from the
// environment, or else from .dev.vars. It is passed into the test runtime and
// never printed. Without it, the database tests skip and say why.
const DATABASE_URL =
  process.env.DATABASE_URL ??
  (existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8")).DATABASE_URL : undefined) ??
  "";

// Runs the tests inside the real Workers runtime (workerd via Miniflare),
// using the same wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Test-only values, so tests never depend on a developer's .dev.vars.
          // This "secret" protects nothing: it only exists inside the test run.
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          BETTER_AUTH_URL: "http://localhost:8787",
          // Handed to test/apply-migrations.ts, which creates the auth tables
          // in the test's local D1 before any test runs.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // The dev branch, never production (see the top of this file).
          DATABASE_URL,
        },
      },
    })),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    // Sales tests make real round trips to Neon over the internet (from your
    // machine, not from Cloudflare next to the database), so allow more than
    // Vitest's default 5 seconds per test.
    testTimeout: 30_000,
  },
});
