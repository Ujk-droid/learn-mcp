import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { toAppRole } from "../../src/auth/options";
import { resolveTenant } from "../../src/tenant/context";

const db = (env as unknown as { DB: D1Database }).DB;
const sources = (env as unknown as { TEST_SOURCES: Record<string, string> }).TEST_SOURCES ?? {};

async function seedMember(storedRole: string, tier: "shared" | "dedicated" = "shared", database: string | null = null) {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const orgId = `org${suffix}`;
  const userId = `usr${suffix}`;
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt") VALUES (?,?,?,?,?,?)`)
    .bind(userId, "Test", `${userId}@example.com`, 1, now, now).run();
  await db.prepare(`INSERT INTO "organization" ("id","name","slug","createdAt") VALUES (?,?,?,?)`)
    .bind(orgId, `Org ${suffix}`, `org-${suffix}`, now).run();
  await db.prepare(`INSERT INTO "member" ("id","organizationId","userId","role","createdAt") VALUES (?,?,?,?,?)`)
    .bind(`mem${suffix}`, orgId, userId, storedRole, now).run();
  if (tier === "dedicated") {
    await db.prepare(`INSERT INTO "tenant" ("orgId","tier","database") VALUES (?,?,?)`)
      .bind(orgId, tier, database).run();
  }
  return { orgId, userId };
}

const claimsFor = (orgId: string, userId: string) => ({ sub: userId, org_id: orgId, azp: "client.example" });

describe("company roles", () => {
  it("maps Better Auth's stored roles onto the app's two roles", () => {
    expect(toAppRole("admin")).toBe("manager");
    expect(toAppRole("owner")).toBe("manager");
    expect(toAppRole("member")).toBe("staff");
    expect(toAppRole("something-else")).toBe("staff");
  });

  it("reads the current role from D1, not from the token", async () => {
    const { orgId, userId } = await seedMember("admin");
    const first = await resolveTenant(claimsFor(orgId, userId), "r1");
    expect(first.ok && first.tenant.role).toBe("manager");

    await db.prepare(`UPDATE "member" SET role = ? WHERE "organizationId" = ? AND "userId" = ?`)
      .bind("member", orgId, userId).run();
    const second = await resolveTenant(claimsFor(orgId, userId), "r2");
    expect(second.ok && second.tenant.role).toBe("staff");
  });

  it("refuses a user who was removed from the company", async () => {
    const { orgId, userId } = await seedMember("admin");
    await db.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`).bind(orgId, userId).run();
    const result = await resolveTenant(claimsFor(orgId, userId), "r3");
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a token without a company, and an unknown role", async () => {
    expect(await resolveTenant({ sub: "u", azp: "c" }, "r4")).toMatchObject({ ok: false, status: 401 });
    const { orgId, userId } = await seedMember("superuser");
    expect(await resolveTenant(claimsFor(orgId, userId), "r5")).toMatchObject({ ok: false, status: 403 });
  });

  it("never falls back to the shared database for a dedicated company", async () => {
    const { orgId, userId } = await seedMember("admin", "dedicated", "NOT_A_BINDING");
    const result = await resolveTenant(claimsFor(orgId, userId), "r6");
    expect(result).toMatchObject({ ok: false, status: 503 });
  });

  it("keeps manager-only tools behind a role check", () => {
    const company = sources["src/tools/company.ts"] ?? "";
    expect(company).toContain('tenant.role !== "manager"');
    expect(company.match(/tenant\.role !== "manager"/g)).toHaveLength(3);
  });

  it("gates purchase-order approval, purchase-order sending and plan upgrades on the manager role", () => {
    const po = sources["src/tools/purchase-orders.ts"] ?? "";
    expect(po).toContain('"approve_purchase_order"');
    expect(po).toContain('"send_purchase_order"');
    expect(po.match(/tenant\.role !== "manager"/g)).toHaveLength(2);

    const billing = sources["src/tools/billing.ts"] ?? "";
    expect(billing).toContain('"upgrade_plan"');
    expect(billing.match(/tenant\.role !== "manager"/g)).toHaveLength(1);
    expect(billing).toContain('tenant.role === "manager"');
  });
});
