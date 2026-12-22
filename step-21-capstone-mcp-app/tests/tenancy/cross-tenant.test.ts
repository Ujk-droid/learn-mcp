import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { databaseFor, forTenant } from "../../src/db/client";

const bindings = env as unknown as { TEST_SOURCES: Record<string, string> };
const sources = bindings.TEST_SOURCES ?? {};
const toolFiles = Object.entries(sources).filter(
  ([path]) => path.startsWith("src/tools/") && path.endsWith(".ts") && !path.endsWith("errors.ts") && !path.endsWith("plain-schema.ts"),
);
const businessToolFiles = ["src/tools/inventory.ts", "src/tools/purchase-orders.ts", "src/tools/suppliers.ts", "src/tools/dashboard.ts"] as const;

describe("cross-tenant isolation", () => {
  it("never takes a company or user id as tool input", () => {
    for (const [path, source] of toolFiles) {
      expect(source, `${path} accepts a tenant id`).not.toMatch(/\b(orgId|organizationId|companyId|tenantId|userId)\s*:\s*z\./);
    }
  });

  it("routes every business tool through forTenant", () => {
    for (const path of businessToolFiles) {
      const source = sources[path] ?? "";
      expect(source, `${path} bypasses forTenant`).toContain("forTenant(");
      expect(source, `${path} opens its own database connection`).not.toMatch(/new Client|env\.HYPERDRIVE/);
    }
  });

  it("binds the company as the first parameter of a tenant query", () => {
    const source = sources["src/db/client.ts"] ?? "";
    expect(source).toContain("SELECT set_config('app.tenant_id', $1, true)");
    expect(source).toContain("[orgId, ...params]");
    expect(source).not.toContain("set_config('app.tenant_id', $1, false)");
    expect(source).toContain("BEGIN READ ONLY");
  });

  it("fails closed before connecting when the company id cannot be trusted", async () => {
    await expect(
      forTenant({ orgId: "org:another", tier: "shared", database: null }, async () => null),
    ).rejects.toThrow(/verified company id/);
  });

  it("never sends a dedicated company to the shared database", () => {
    expect(() => databaseFor({ tier: "dedicated", database: null })).toThrow();
    expect(databaseFor({ tier: "shared", database: null })).toBe("HYPERDRIVE");
  });

  it("keeps tenant envelopes free of roles and permissions", () => {
    const source = sources["src/tenant/envelope.ts"] ?? "";
    expect(source).toContain("orgId");
    expect(source).toContain("userId");
    expect(source).toContain("requestId");
    expect(source).not.toMatch(/\brole\s*:/);
  });
});
