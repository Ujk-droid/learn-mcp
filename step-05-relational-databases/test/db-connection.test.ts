import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { queryForOrg, withDb } from "../src/db/client";

/**
 * The Worker can reach Neon (the step-05-dev branch) from inside the Workers
 * runtime, with the same driver and helper the tools will use. Skipped, with
 * a reason, when DATABASE_URL isn't set in .dev.vars.
 */
const hasDb = env.DATABASE_URL.length > 0;
if (!hasDb) console.warn("Skipping Neon tests: put the step-05-dev DATABASE_URL in .dev.vars to run them.");

describe.skipIf(!hasDb)("Neon connection", () => {
  it("runs a query from the Worker", async () => {
    const version = await withDb(async (db) => (await db.query<{ v: string }>("SELECT version() AS v")).rows[0]?.v);
    expect(version).toMatch(/^PostgreSQL/);
  });

  it("binds the caller's company as $1, so a query can't leave it out", async () => {
    const rows = await queryForOrg<{ org: string; extra: string }>(
      { orgId: "org-under-test" },
      "SELECT $1::text AS org, $2::text AS extra",
      ["second"],
    );
    expect(rows).toEqual([{ org: "org-under-test", extra: "second" }]);
  });

  it("can read the flat spreadsheet once migration 0001 has run", async () => {
    const rows = await queryForOrg<{ n: number }>(
      { orgId: "demo" },
      "SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1",
    );
    expect(rows[0]?.n).toBe(298);
  });
});
