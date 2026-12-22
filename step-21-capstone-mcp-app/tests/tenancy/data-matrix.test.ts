import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const bindings = env as unknown as {
  TEST_SQL_MIGRATIONS: Record<string, string>;
  TEST_SOURCES: Record<string, string>;
};
const migrations = () => Object.values(bindings.TEST_SQL_MIGRATIONS ?? {}).join("\n");
const seed = () => bindings.TEST_SOURCES?.["src/db/seed.ts"] ?? "";

const INVENTORY_TABLES = [
  "company_settings", "suppliers", "inventory_products", "supplier_products", "stock_movements",
  "purchase_orders", "purchase_order_lines", "policy_documents", "policy_passages", "audit_log",
] as const;
const BILLING_TABLES = ["company_plans", "checkout_sessions", "stripe_events"] as const;
const ALL_TABLES = [...INVENTORY_TABLES, ...BILLING_TABLES];

describe("business data matrix", () => {
  it("gives every business table an org_id column", () => {
    const sql = migrations();
    for (const table of ALL_TABLES) {
      const create = new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s*\\(([\\s\\S]*?)\\n\\);`);
      expect(sql.match(create)?.[1], `${table} has no CREATE TABLE`).toMatch(/org_id\s+text/);
    }
  });

  it("enables and forces row-level security on every business table", () => {
    const sql = migrations();
    for (const table of ALL_TABLES) {
      expect(sql, `${table} RLS not enabled`).toMatch(new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`));
      expect(sql, `${table} RLS not forced`).toMatch(new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`));
    }
  });

  it("filters on the transaction's tenant for reads and writes", () => {
    const sql = migrations();
    expect(sql).toContain("org_id = current_setting('app.tenant_id', true)");
    expect(sql).toContain("WITH CHECK (org_id = current_setting('app.tenant_id', true))");
    for (const table of INVENTORY_TABLES) {
      expect(sql, `${table} is missing from the tenant policy loop`).toContain(`'${table}'`);
    }
  });

  it("keeps the webhook lookup narrower than a tenant scan", () => {
    const sql = migrations();
    expect(sql).toMatch(new RegExp("CREATE POLICY billing_lookup ON checkout_sessions FOR SELECT TO stockroom_app"));
    expect(sql).toMatch(new RegExp("CREATE POLICY billing_lookup ON company_plans FOR SELECT TO stockroom_app"));
    expect(sql).toContain("session_id = current_setting('app.billing_lookup', true)");
    expect(sql).toContain("stripe_subscription_id = current_setting('app.billing_lookup', true)");
  });

  it("never grants the connector a way around RLS", () => {
    expect(migrations()).not.toMatch(/(CREATE|ALTER)\s+ROLE[^;]*(BYPASSRLS|SUPERUSER)/i);
  });

  it("lets the connector replace policy passages without changing their tenant", () => {
    const sql = migrations();
    expect(sql).toContain("updated_by text");
    expect(sql).toContain("GRANT DELETE ON policy_passages TO stockroom_app;");
    expect(sql).toContain("WITH CHECK (org_id = current_setting('app.tenant_id', true))");
  });

  it("keeps Apex Steel and Corner Cart in distinct demo datasets under the same RLS schema", () => {
    const source = seed();
    const apexStart = source.indexOf("const APEX");
    const cornerStart = source.indexOf("const CORNER");
    const seedsStart = source.indexOf("const SEEDS");
    expect(apexStart).toBeGreaterThan(-1);
    expect(cornerStart).toBeGreaterThan(apexStart);
    expect(seedsStart).toBeGreaterThan(cornerStart);
    const apex = source.slice(apexStart, cornerStart);
    const corner = source.slice(cornerStart, seedsStart);
    expect(apex).toContain("Apex Steel & Fabrication Supplies");
    expect(apex).toContain("STL-RBAR-12");
    expect(apex).not.toContain("BVG-WATER-500");
    expect(corner).toContain("Corner Cart Retail");
    expect(corner).toContain("BVG-WATER-500");
    expect(corner).not.toContain("STL-RBAR-12");
    expect(source).toContain('export type SeedCompany = "apex-steel" | "corner-cart"');
    expect(source).toContain("Two demo tenants in the SAME Neon database (shared tables + RLS) to prove isolation");
  });

  it("binds every seed write and delete to the caller's org_id", () => {
    const source = seed();
    const inserts = source.match(/INSERT INTO [a-z_]+ \([\s\S]*?VALUES/g) ?? [];
    expect(inserts.length).toBeGreaterThan(5);
    for (const insert of inserts) expect(insert).toContain("org_id");
    expect(source).toContain("DELETE FROM ${table} WHERE org_id = $1");
    expect(migrations()).toContain("org_id = current_setting('app.tenant_id', true)");
  });
});
