import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN } from "../helpers";
import { deliver, importRows, prepareImport, simpleOrders } from "../import-helpers";
import { deleteCompanySales, hasDb, hasEnterpriseDb, seedTinyCompany, withEnterpriseOwnerDb } from "../sales-helpers";

/**
 * Step 12: tenant isolation and AUTHORITY AT RUN TIME for background imports.
 *
 * An import's later batches run after the request that started it. If the
 * user is removed or demoted in between, the remaining batches must be
 * refused, not written, and the import must say why. A message can never
 * write into a company other than its envelope's, and the envelope is
 * re-checked against D1 before every batch.
 */

const orgs: string[] = [];

async function seededAdmin(name: string) {
  const token = await connect(newUser(name));
  const orgId = claimsOf(token).org_id as string;
  orgs.push(orgId);
  await seedTinyCompany(orgId);
  return { token, orgId, userId: claimsOf(token).sub as string };
}

/** A 60-row CSV: 60 one-line orders, so two queue messages (50 + 10 rows). */
const TWO_BATCHES = (tag: string) => simpleOrders(tag, 60);

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});

afterAll(async () => {
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

// 240 s: each test saves a 50-order batch, one transaction with several
// round trips per order. From a laptop to Neon that is over a minute (step 15
// added the events statement per order); in production it's milliseconds.
describe.skipIf(!hasDb)("authority at run time", { timeout: 240_000 }, () => {
  it("a user REMOVED mid-import: the remaining batches are refused and nothing more is written", async () => {
    const who = await seededAdmin("Sana");
    const { importId, messages } = await prepareImport(who, TWO_BATCHES("RM"));
    expect(messages).toHaveLength(2);

    await deliver([messages[0]]); // batch 1 runs while she is still an admin
    await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
    expect(await deliver([messages[1]])).toMatchObject({ acked: 1, retried: 0 }); // refused: acked, never retried

    const { orders, entry } = await importRows(who.orgId, importId);
    expect(orders).toHaveLength(50); // batch 1 only
    expect(entry).toMatchObject({ status: "refused", refused_reason: expect.stringContaining("no longer a member") });
  });

  it("a user DEMOTED to member mid-import: the remaining batches are refused", async () => {
    const who = await seededAdmin("Tariq");
    const { importId, messages } = await prepareImport(who, TWO_BATCHES("DEM"));
    await deliver([messages[0]]);
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
    await deliver([messages[1]]);

    const { orders, entry } = await importRows(who.orgId, importId);
    expect(orders).toHaveLength(50);
    expect(entry).toMatchObject({ status: "refused", refused_reason: expect.stringContaining("no longer a company admin") });

    // Once refused, even a restored admin's redelivered batch stays stopped.
    await env.DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
    await deliver([messages[1]]);
    expect((await importRows(who.orgId, importId)).orders).toHaveLength(50);
    const status = await callOk(who.token, "get_import_status", { import_id: importId });
    expect(status.structuredContent).toMatchObject({ state: "refused", rows_imported: 50, rows_pending: 10 });
  });
});

describe.skipIf(!hasDb)("one company's import never touches another's", { timeout: 120_000 }, () => {
  it("an envelope for company A naming company B's import writes nothing anywhere", async () => {
    const a = await seededAdmin("Uzair");
    const b = await seededAdmin("Varda");
    const { importId, messages } = await prepareImport(b, simpleOrders("CROSS", 2));
    // A's valid envelope (A is a real admin of A) with B's import id.
    const forged = { ...messages[0]!, envelope: { orgId: a.orgId, userId: a.userId, requestId: "forged" } };
    expect(await deliver([forged])).toMatchObject({ acked: 1, retried: 0 });
    expect((await importRows(b.orgId, importId)).results).toHaveLength(0);
    expect((await importRows(a.orgId, importId)).results).toHaveLength(0);
  });

  it("an envelope naming a user who isn't in that company is refused", async () => {
    const a = await seededAdmin("Wajiha");
    const b = await seededAdmin("Yasir");
    const { importId, messages } = await prepareImport(a, simpleOrders("STRANGER", 1));
    const forged = { ...messages[0]!, envelope: { orgId: a.orgId, userId: b.userId, requestId: "forged" } };
    await deliver([forged]);
    const { orders, entry } = await importRows(a.orgId, importId);
    expect(orders).toHaveLength(0);
    expect(entry?.status).toBe("refused");
  });

  it("a tampered envelope (an extra field) is dropped without writing", async () => {
    const a = await seededAdmin("Zara");
    const { importId, messages } = await prepareImport(a, simpleOrders("TAMPER", 1));
    const tampered = { ...messages[0]!, envelope: { ...messages[0]!.envelope, role: "admin" } };
    expect(await deliver([tampered])).toMatchObject({ acked: 1, retried: 0 });
    expect((await importRows(a.orgId, importId)).results).toHaveLength(0);
  });

  it("get_import_status: another company's import is 'not found', the same as a made-up id", async () => {
    const a = await seededAdmin("Adeel");
    const b = await seededAdmin("Bushra");
    const { importId } = await prepareImport(b, simpleOrders("PEEK", 1));
    const theirs = await callRefused(a.token, "get_import_status", { import_id: importId });
    const madeUp = await callRefused(a.token, "get_import_status", { import_id: crypto.randomUUID() });
    expect(theirs).toContain("No import");
    expect(theirs.replace(importId, "<id>")).toBe(madeUp.replace(/[0-9a-f-]{36}/, "<id>"));
  });
});

describe.skipIf(!hasEnterpriseDb)("a dedicated company's import", { timeout: 120_000 }, () => {
  it("is written to its own database, never the shared one", async () => {
    const who = await seededAdmin("Daniyal");
    await env.DB.prepare("INSERT INTO tenant (orgId, tier, database) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(who.orgId).run();
    try {
      // Its catalog lives in its own database too.
      await withEnterpriseOwnerDb(async (db) => {
        await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Bakery')", [who.orgId]);
        await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Kestrel Bakery Supplies', 'orders@kestrel.example.com', 'Glasgow')", [who.orgId]);
        await db.query("INSERT INTO products (org_id, category_id, name, list_price) SELECT $1, category_id, 'Sourdough Flour 16kg', 25.00 FROM categories WHERE org_id = $1", [who.orgId]);
      });
      const { importId, messages } = await prepareImport(who, simpleOrders("ENT", 2), { enterprise: true });
      await deliver(messages);
      expect((await importRows(who.orgId, importId, { enterprise: true })).orders).toHaveLength(2);
      expect((await importRows(who.orgId, importId)).orders).toHaveLength(0);
    } finally {
      await env.DB.prepare("DELETE FROM tenant WHERE orgId = ?").bind(who.orgId).run();
      await withEnterpriseOwnerDb(async (db) => {
        for (const table of ["import_row_results", "imports", "order_items", "orders", "products", "customers", "categories"]) {
          await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [who.orgId]);
        }
      });
    }
  });
});
