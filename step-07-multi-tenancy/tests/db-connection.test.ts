import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db/client";

/** A shared-tier company, as the tenant context would describe it. */
const shared = (orgId: string) => ({ orgId, tier: "shared" as const, database: null });
import { hasDb, withConnectorDb } from "./sales-helpers";

/**
 * forTenant, the Worker's only door into Neon: through Hyperdrive, as the
 * connector role, one transaction per call with the company set inside it.
 */

describe("forTenant refuses a missing or odd company before touching the database", () => {
  it.each(["", " ", "a b", "x' OR 'a'='a", "org;DROP", "a".repeat(65)])("refuses %j", async (orgId) => {
    await expect(forTenant(shared(orgId), async () => "ran")).rejects.toThrow(/verified company id/);
  });
});

describe.skipIf(!hasDb)("forTenant against step-07-dev", () => {
  it("connects as the connector role, not the owner", async () => {
    const [me] = await forTenant(shared("org-under-test"), (tx) =>
      tx.query<{ role: string; bypass: boolean }>(
        "SELECT current_user::text AS role, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user AND $1::text IS NOT NULL",
      ),
    );
    expect(me).toEqual({ role: "stockroom_app", bypass: false });
  });

  it("binds the caller's company as $1, so a query can't leave it out", async () => {
    const rows = await forTenant(shared("org-under-test"), (tx) =>
      tx.query<{ org: string; extra: string }>("SELECT $1::text AS org, $2::text AS extra", ["second"]),
    );
    expect(rows).toEqual([{ org: "org-under-test", extra: "second" }]);
  });

  it("sets app.tenant_id for the transaction only", async () => {
    const [inside] = await forTenant(shared("org-under-test"), (tx) =>
      tx.query<{ tenant: string }>("SELECT current_setting('app.tenant_id', true) AS tenant WHERE $1::text IS NOT NULL"),
    );
    expect(inside?.tenant).toBe("org-under-test");
  });

  it("a read-only call can't write, even its own company's rows", async () => {
    await expect(
      forTenant(
        shared("org-under-test"),
        (tx) => tx.query("INSERT INTO categories (org_id, name) VALUES ($1, 'never saved')"),
        { readOnly: true },
      ),
    ).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });

  it("rolls back everything when the tool's work fails half-way", async () => {
    const orgId = `rollback-${crypto.randomUUID().slice(0, 8)}`;
    await expect(
      forTenant(shared(orgId), async (tx) => {
        await tx.query("INSERT INTO categories (org_id, name) VALUES ($1, 'half-way')");
        throw new Error("something failed after the first write");
      }),
    ).rejects.toThrow(/half-way|first write/);
    const [left] = await forTenant(shared(orgId), (tx) => tx.query<{ n: number }>("SELECT count(*)::int AS n FROM categories WHERE org_id = $1"));
    expect(left?.n).toBe(0);
  });

  it("a connection outside forTenant sees no company rows at all (fails closed)", async () => {
    const counts = await withConnectorDb(async (db) =>
      (await db.query<{ n: number }>("SELECT (SELECT count(*) FROM orders) + (SELECT count(*) FROM staging.flat_sales) AS n")).rows[0]?.n,
    );
    expect(Number(counts)).toBe(0);
  });
});
