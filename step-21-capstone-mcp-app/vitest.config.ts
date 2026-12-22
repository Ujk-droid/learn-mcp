import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseEnv } from "node:util";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const fromFile = (files: string[], key: string): string | undefined => {
  for (const file of files) {
    if (!existsSync(file)) continue;
    const value = parseEnv(readFileSync(file, "utf8"))[key];
    if (value) return value;
  }
  return undefined;
};

const HYPERDRIVE_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const CONNECTOR_URL = process.env[HYPERDRIVE_VAR] ?? fromFile([".env", ".env.step-21-dev"], HYPERDRIVE_VAR) ?? "";
const OWNER_URL = process.env.OWNER_DATABASE_URL ?? fromFile([".env.step-21-dev", ".env.step-11-dev", ".env"], "DATABASE_URL") ?? "";

const UNREACHABLE = "postgresql://nobody:nothing@127.0.0.1:9/none";
const ENTERPRISE_VAR = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE";
process.env[HYPERDRIVE_VAR] = CONNECTOR_URL || UNREACHABLE;
process.env[ENTERPRISE_VAR] = UNREACHABLE;

const WRANGLER_CONFIG = ["./wrangler.config.ts", "./cloudflare.config.ts", "./wrangler.jsonc"].find((path) => existsSync(path)) ?? "./wrangler.jsonc";

function readTree(dir: string, extension: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.endsWith(extension)) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(".", path).replaceAll("\\", "/")] = readFileSync(path, "utf8");
  }
  return files;
}

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: WRANGLER_CONFIG },
      remoteBindings: false,
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
          REQUEST_STATE_SECRET: "test-only-request-state-key-0123456789abcdef",
          BETTER_AUTH_URL: "http://localhost:8787",
          DB_CONNECT_ATTEMPTS: "5",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          TEST_HAS_CONNECTOR: CONNECTOR_URL.length > 0,
          OWNER_DATABASE_URL: OWNER_URL,
          TEST_SOURCES: readTree("src", ".ts"),
          TEST_SQL_MIGRATIONS: readTree("db/migrations", ".sql"),
          TEST_POLICIES: readTree("db/policies", ".md"),
          EMBEDDER: "test",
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
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
