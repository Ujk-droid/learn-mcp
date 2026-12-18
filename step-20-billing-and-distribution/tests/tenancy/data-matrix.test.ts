import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkMigrations, checkSources, type Problem } from "../../scripts/lib/query-check";
import { checkRoles } from "../../scripts/lib/role-check";
import { QUESTION_NAMES } from "../../src/sales/questions";
import { callOk, callTool, claimsOf, connect, newUser, ORIGIN, rpcOk } from "../helpers";
import { checkPooledConnection, checkReads, checkWrites, connectorProbe, visibleCounts, withPlantedBug } from "../matrix";
import { deleteCompanySales, hasDb, seedDemoInto, seedTinyCompany, TINY, withConnectorDb, withOwnerDb } from "../sales-helpers";

/**
 * The data matrix (book lesson 19.12) and the three planted bugs it must catch.
 *
 * Four groups, all required:
 *   1. the QUERY CHECK, on the real source and migrations (no database);
 *   2. the ROLE CHECK, on the live step-11-dev branch;
 *   3. the DATA MATRIX: reads, writes and one pooled connection, acting as
 *      each company (and as none) against every table;
 *   4. THROUGH THE TOOLS: every tool, called as one company, returns nothing
 *      of the other's, and "not found" reads the same for their rows and for
 *      rows that exist nowhere.
 *
 * Then each planted bug is put in, the matrix is run, and the test asserts
 * that it FAILED, so we know each check can fail. The bugs are planted in a
 * copy of the source text (groups 1) or inside a database transaction that
 * is always rolled back (groups 2 and 3). Nothing planted is ever saved.
 */

const testEnv = env as unknown as { TEST_SOURCES: Record<string, string>; TEST_SQL_MIGRATIONS: Record<string, string> };
const sources = testEnv.TEST_SOURCES;
const migrations = testEnv.TEST_SQL_MIGRATIONS;
const rules = (problems: Problem[]) => problems.map((p) => p.rule);

/** Replaces exactly one occurrence, so a planted bug can't silently miss its target. */
function plant(text: string, find: string, replace: string): string {
  expect(text.split(find).length - 1, `planting needs exactly one "${find.slice(0, 60)}"`).toBe(1);
  return text.replace(find, replace);
}

// ---------------------------------------------------------------------------
// 1. The query check (no database needed)

describe("query check", () => {
  it("reads the real source and migrations", () => {
    expect(Object.keys(sources)).toContain("src/db/client.ts");
    expect(Object.keys(migrations)).toContain("db/migrations/0006_row_level_security.sql");
  });

  it("passes on the Worker's source", () => {
    expect(checkSources(sources)).toEqual([]);
  });

  it("passes on the migrations", () => {
    expect(checkMigrations(migrations)).toEqual([]);
  });

  describe("catches the planted bugs", () => {
    it("bug 1: a tool query with no company filter (no WHERE clause)", () => {
      const file = "src/tools/get-sales-summary.ts";
      const buggy = plant(
        sources[file]!,
        "WHERE o.org_id = $1 AND ${IN_RANGE}\n           GROUP BY p.product_id",
        "WHERE ${IN_RANGE}\n           GROUP BY p.product_id",
      );
      expect(rules(checkSources({ ...sources, [file]: buggy }))).toContain("query-without-company");
    });

    it("bug 2: a policy without WITH CHECK", () => {
      const file = "db/migrations/0006_row_level_security.sql";
      const buggy = plant(
        migrations[file]!,
        "CREATE POLICY tenant_isolation ON orders FOR ALL TO stockroom_app\n  USING      (org_id = current_setting('app.tenant_id', true))\n  WITH CHECK (org_id = current_setting('app.tenant_id', true));",
        "CREATE POLICY tenant_isolation ON orders FOR ALL TO stockroom_app\n  USING      (org_id = current_setting('app.tenant_id', true));",
      );
      expect(rules(checkMigrations({ ...migrations, [file]: buggy }))).toContain("policy-without-with-check");
    });

    it("bug 3: a query outside forTenant", () => {
      const file = "src/tools/list-orders.ts";
      const buggy = plant(
        sources[file]!,
        'import { forTenant } from "../db/client";',
        'import { forTenant } from "../db/client";\nimport { env } from "cloudflare:workers";\nimport { Client } from "pg";\n' +
          "async function quickCount() {\n  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });\n" +
          '  await db.connect();\n  return db.query("SELECT count(*) FROM orders WHERE org_id = $1", ["x"]);\n}',
      );
      expect(rules(checkSources({ ...sources, [file]: buggy }))).toContain("db-outside-forTenant");
    });

    it("also: a connection-wide company setting, a table left without RLS, data in logs", () => {
      const client = "src/db/client.ts";
      expect(rules(checkSources({ ...sources, [client]: plant(sources[client]!, `set_config('app.tenant_id', $1, true)", [orgId]`, `set_config('app.tenant_id', $1, false)", [orgId]`) })))
        .toContain("company-set-connection-wide");

      const rls = "db/migrations/0006_row_level_security.sql";
      expect(rules(checkMigrations({ ...migrations, [rls]: plant(migrations[rls]!, "ALTER TABLE orders      FORCE  ROW LEVEL SECURITY;", "") })))
        .toContain("rls-not-forced");

      const errors = "src/tools/errors.ts";
      expect(rules(checkSources({ ...sources, [errors]: plant(sources[errors]!, 'console.error("Sales query failed", { code });', 'console.error("Sales query failed", error);') })))
        .toContain("data-in-logs");
    });
  });
});

// ---------------------------------------------------------------------------
// 2 to 4. Against the step-11-dev branch

// Every probe here is several round trips to Neon (about a quarter second
// each from far away), and the planted-bug tests run hundreds of them, so
// allow two minutes per test. A test that times out leaves its transaction
// running, holding locks, and the next planted bug then hits "lock timeout".
describe.skipIf(!hasDb)("data matrix on step-11-dev", { timeout: 120_000 }, () => {
  // Amna's company has the demo data; Bilal's has one tiny order.
  let amnaToken: string, bilalToken: string;
  let amnaOrg: string, bilalOrg: string;
  let bilalCustomerId: string;
  /** Things only Amna's company has. None may ever appear in Bilal's answers. */
  const AMNA_MARKERS = ["Harbor Lane", "harborlane", "Sunrise Convenience", "Green Tea", "SO-1"];

  beforeAll(async () => {
    await exports.default.fetch(`${ORIGIN}/`);
    amnaToken = await connect(newUser("Amna"));
    bilalToken = await connect(newUser("Bilal"));
    amnaOrg = claimsOf(amnaToken).org_id as string;
    bilalOrg = claimsOf(bilalToken).org_id as string;
    await seedDemoInto(amnaOrg);
    await seedTinyCompany(bilalOrg);
    bilalCustomerId = await withOwnerDb(
      async (db) => (await db.query<{ id: string }>("SELECT customer_id::text AS id FROM customers WHERE org_id = $1", [bilalOrg])).rows[0]!.id,
    );
  }, 120_000);

  afterAll(async () => {
    if (amnaOrg && bilalOrg) await deleteCompanySales([amnaOrg, bilalOrg]);
  });

  describe("2. role check", () => {
    it("the connector can't skip row-level security, and every gap from lesson 19.10 is closed", async () => {
      const { problems } = await withOwnerDb((db) => checkRoles(db));
      expect(problems).toEqual([]);
    });
  });

  describe("3. data matrix (as the connector, through the HYPERDRIVE binding)", () => {
    it("the test companies really have data (so 'saw nothing' means something)", async () => {
      const amna = await withConnectorDb((db) => visibleCounts(connectorProbe(db), amnaOrg));
      expect(amna).toMatchObject({ orders: 118, "staging.flat_sales": 298 });
      const bilal = await withConnectorDb((db) => visibleCounts(connectorProbe(db), bilalOrg));
      expect(bilal).toMatchObject({ orders: TINY.orders, customers: 1, "staging.flat_sales": 0 });
    });

    it("reads: no company sees nothing; each company sees only its own rows, in every table", async () => {
      expect(await withConnectorDb((db) => checkReads(connectorProbe(db), [amnaOrg, bilalOrg, "demo"]))).toEqual([]);
    });

    it("writes: one company can't insert, move, change, delete or point at another's rows, or TRUNCATE", async () => {
      expect(await withConnectorDb((db) => checkWrites(connectorProbe(db), amnaOrg, bilalOrg, bilalCustomerId))).toEqual([]);
    });

    it("one pooled connection, 50 rounds of A then B: no company is ever carried over", async () => {
      expect(await withConnectorDb((db) => checkPooledConnection(db, [amnaOrg, bilalOrg], 50))).toEqual([]);
    }, 300_000); // about 500 round trips to Neon, one after another
  });

  describe("4. through the tools", () => {
    it("every tool, called as Bilal's company, returns nothing of Amna's", async () => {
      const calls: [string, Record<string, unknown>][] = [
        ["describe_schema", {}],
        ...QUESTION_NAMES.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 50 }]),
        ...["total_revenue", "best_customers", "revenue_by_city", "revenue_by_category"].map(
          (comparison): [string, Record<string, unknown>] => ["compare_designs", { comparison }],
        ),
        ["list_orders", { limit: 50 }],
        ["list_orders", { customer: "harbor" }],
        ["list_orders", { product: "green tea" }],
        ...["month", "product", "category", "customer"].map((by): [string, Record<string, unknown>] => ["get_sales_summary", { by, limit: 50 }]),
      ];
      for (const [name, args] of calls) {
        const reply = JSON.stringify(await callTool(bilalToken, name, args));
        for (const marker of AMNA_MARKERS) expect(reply, `${name} ${JSON.stringify(args)} leaked "${marker}"`).not.toContain(marker);
      }
      // Sanity: the markers are real, Amna's own answers contain them.
      expect(JSON.stringify(await callOk(amnaToken, "list_orders", { customer: "harbor" }))).toContain("Harbor Lane");
    });

    it("'not found' is identical for another company's row and for a row that exists nowhere", async () => {
      const refusal = async (token: string, args: Record<string, unknown>) => {
        const reply = await callTool(token, "create_order", args);
        expect(reply.result?.isError).toBe(true);
        return reply.result!.content[0]!.text;
      };

      // A customer that exists in Amna's company, asked for by Bilal...
      const theirs = await refusal(bilalToken, { customer_email: "orders@harborlane.example.com", items: [{ product: "Sourdough Flour 16kg", quantity: 1 }] });
      // ...reads exactly like one that exists nowhere.
      const nowhere = await refusal(bilalToken, { customer_email: "nobody@nowhere.example.com", items: [{ product: "Sourdough Flour 16kg", quantity: 1 }] });
      expect(theirs.replace("orders@harborlane.example.com", "<email>")).toBe(nowhere.replace("nobody@nowhere.example.com", "<email>"));

      // The same for products: Amna's catalog item vs a made-up one.
      const item = async (product: string) =>
        (await refusal(bilalToken, { customer_email: "orders@kestrel.example.com", items: [{ product, quantity: 1 }] })).replace(product, "<product>");
      expect(await item("Green Tea 100 bags")).toBe(await item("Imaginary Widget 9000"));
    });

    it("50 pairs of concurrent calls each get their own company's answer", async () => {
      const refsOf = async (token: string) =>
        ((await callOk(token, "list_orders", { limit: 5 })).structuredContent as { orders: { order_ref: string }[] }).orders.map((o) => o.order_ref);
      // 50 pairs in 5 waves of 10 (20 calls at once). Still concurrent, which is
      // the point; 100 handshakes at once over a long internet link to Neon
      // just lose some, which tests the network, not the isolation.
      const pairs: [string[], string[]][] = [];
      for (let wave = 0; wave < 5; wave++) {
        pairs.push(...(await Promise.all(Array.from({ length: 10 }, () => Promise.all([refsOf(amnaToken), refsOf(bilalToken)])))));
      }
      expect(pairs).toHaveLength(50);
      for (const [amna, bilal] of pairs) {
        expect(amna.length).toBeGreaterThan(0);
        expect(amna.some((ref) => ref.startsWith("KB-"))).toBe(false);
        expect(bilal.every((ref) => !ref.startsWith("SO-"))).toBe(true);
      }
    }, 120_000);

    it("the tool list matches what this step ships", async () => {
      const { tools } = await rpcOk<{ tools: { name: string }[] }>(bilalToken, "tools/list");
      expect(tools.map((t) => t.name).sort()).toEqual(
        [
          "add_policy_document",
          "add_to_draft",
          "answer_business_question",
          // Step 13: year-end reports (a Workflow).
          "approve_report",
          // Step 12: background order imports.
          "bulk_import_orders",
          // Step 14: the report as a task, and its cancel fallback.
          "cancel_sales_report",
          "clear_draft",
          "compare_designs",
          "create_order",
          "describe_schema",
          "find_products",
          "generate_sales_report",
          "get_company_settings",
          "get_import_status",
          "get_my_plan",
          "get_report_status",
          "get_sales_summary",
          "invite_member",
          "list_company_members",
          "list_my_companies",
          "list_orders",
          // Step 15: the fallback for clients without the Events extension.
          "list_recent_events",
          "open_order_form",
          "remove_member",
          "search_sales_policy",
          "show_sales_dashboard",
          "start_sales_report",
          "submit_draft",
          "update_company_playbook",
          "update_company_settings",
          "upgrade_plan",
          "view_draft",
        ].sort(),
      );
    });
  });

  // -------------------------------------------------------------------------
  // The planted bugs, live. Each runs inside ONE owner transaction that is
  // always rolled back (withPlantedBug), so the branch never keeps them.

  describe("catches the planted bugs on the live database", () => {
    it("bug 1: a query with no WHERE clause is held by RLS; with RLS also off, the matrix catches the leak", async () => {
      await withOwnerDb(async (owner) => {
        // RLS on: an unfiltered SELECT still sees only the company's rows.
        // That is the second lock doing its job. The query check (group 1)
        // is what catches the missing WHERE in the code itself.
        const withRls = await withPlantedBug(owner, "SELECT 1", (probe) => checkReads(probe, [amnaOrg, bilalOrg]));
        expect(withRls).toEqual([]);

        // Both locks gone: the matrix sees other companies' rows, and the
        // role check sees the table without RLS.
        const both = await withPlantedBug(owner, "ALTER TABLE orders DISABLE ROW LEVEL SECURITY", async (probe) => ({
          reads: await checkReads(probe, [amnaOrg, bilalOrg]),
          roles: (await checkRoles(owner)).problems,
        }));
        expect(rules(both.reads)).toContain("reads-other-company");
        expect(rules(both.reads)).toContain("reads-without-company");
        expect(rules(both.roles)).toContain("rls-not-enabled");
      });
    });

    it("bug 2: a policy without WITH CHECK is caught by the role check", async () => {
      await withOwnerDb(async (owner) => {
        const planted = `
          DROP POLICY tenant_isolation ON categories;
          CREATE POLICY tenant_isolation ON categories FOR ALL TO stockroom_app
            USING (org_id = current_setting('app.tenant_id', true))`;
        const result = await withPlantedBug(owner, planted, async (probe) => ({
          roles: (await checkRoles(owner)).problems,
          writes: await checkWrites(probe, amnaOrg, bilalOrg, bilalCustomerId),
        }));
        expect(rules(result.roles)).toContain("policy-without-with-check");
        // Worth knowing: for a FOR ALL policy, Postgres reuses USING as the
        // check when WITH CHECK is missing, so these writes are STILL refused.
        // We require WITH CHECK anyway, so nobody has to rely on that rule.
        expect(result.writes).toEqual([]);
      });
    });

    it("bug 2, worse: WITH CHECK (true) lets one company write rows into another, and the matrix catches it", async () => {
      await withOwnerDb(async (owner) => {
        const planted = `
          DROP POLICY tenant_isolation ON categories;
          CREATE POLICY tenant_isolation ON categories FOR ALL TO stockroom_app
            USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (true)`;
        const result = await withPlantedBug(owner, planted, async (probe) => ({
          roles: (await checkRoles(owner)).problems,
          writes: await checkWrites(probe, amnaOrg, bilalOrg, bilalCustomerId),
        }));
        expect(rules(result.writes)).toContain("writes-other-company");
        expect(rules(result.roles)).toContain("policy-company");
      });
    });

    it("bug 3: a query outside forTenant on a connection that set the company connection-wide reads the last company's rows", async () => {
      // On a clean connection, a query outside forTenant sees nothing (it fails closed)...
      expect(await withConnectorDb((db) => checkPooledConnection(db, [amnaOrg, bilalOrg], 3))).toEqual([]);
      // ...but code outside forTenant that sets the company for the whole
      // connection leaks it to the next query on that pooled connection.
      const leaked = await withConnectorDb((db) => checkPooledConnection(db, [amnaOrg, bilalOrg], 3, { connectionWide: true }));
      expect(rules(leaked)).toContain("pooled-leftover-company");
    });
  });
});
