import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { databaseFor, forTenant } from "../src/db/client";

const sources = (env as unknown as { TEST_SOURCES: Record<string, string> }).TEST_SOURCES ?? {};
const client = sources["src/db/client.ts"] ?? "";

describe("database connection boundary", () => {
  it("keeps pg and the connection strings in one file", () => {
    expect(client).toContain('from "pg"');
    for (const [path, source] of Object.entries(sources)) {
      if (!path.startsWith("src/tools/") && !path.startsWith("src/search/")) continue;
      expect(source, `${path} imports pg`).not.toMatch(/from ["']pg["']/);
      expect(source, `${path} reads a connection string`).not.toContain(".connectionString");
    }
  });

  it("sets the tenant for one transaction, and rolls back on error", () => {
    expect(client).toContain("BEGIN READ ONLY");
    expect(client).toContain("SELECT set_config('app.tenant_id', $1, true)");
    expect(client).toContain("[orgId, ...params]");
    expect(client).toContain("ROLLBACK");
    expect(client).toContain("COMMIT");
  });

  it("routes by tier and refuses a dedicated company with no known database", () => {
    expect(databaseFor({ tier: "shared", database: null })).toBe("HYPERDRIVE");
    expect(databaseFor({ tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" })).toBe("HYPERDRIVE_ENTERPRISE");
    expect(() => databaseFor({ tier: "dedicated", database: null })).toThrow();
  });

  it("does not log the connection string on failure", () => {
    expect(client).not.toMatch(/console\.(log|error)\([^\n]*connectionString/);
    expect(client).toContain("codeOf(error)");
  });

  it("fails closed before opening a connection for a malformed company id", async () => {
    await expect(forTenant({ orgId: "", tier: "shared", database: null }, async () => null)).rejects.toThrow(/verified company id/);
  });
});
