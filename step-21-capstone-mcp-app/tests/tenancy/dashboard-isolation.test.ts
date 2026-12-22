import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const sources = (env as unknown as { TEST_SOURCES: Record<string, string> }).TEST_SOURCES ?? {};
const dashboard = sources["src/tools/dashboard.ts"] ?? "";
const widget = sources["src/widgets/resources.ts"] ?? "";

describe("dashboard tenant isolation", () => {
  it("takes only a display limit, never a company or user id", () => {
    expect(dashboard).toContain("low_stock_limit: z.number().int().min(1).max(20)");
    expect(dashboard).not.toMatch(/\b(orgId|organizationId|companyId|tenantId|userId)\s*:/);
  });

  it("reads every number inside the caller's tenant transaction", () => {
    expect(dashboard).toContain("forTenant(tenant");
    expect(dashboard).toContain("{ readOnly: true }");
    const sql = dashboard.match(/`([\s\S]*?)`/g)?.join("\n") ?? "";
    expect(sql).toContain("p.org_id=$1");
    expect(sql).toContain("purchase_orders WHERE org_id=$1");
    expect(sql).not.toMatch(/org_id\s*=\s*\$2/);
  });

  it("renders the shared dashboard widget, not a client-specific API", () => {
    expect(dashboard).toContain("WIDGETS.dashboard.uri");
    expect(widget).toContain("ui://");
    expect(dashboard).not.toMatch(/window\.openai/);
  });
});
