import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_PLAYBOOK_YET } from "../../src/skills/playbook";
import { SKILL_URIS } from "../../src/skills/source";
import { callOk, claimsOf, connect, newUser, ORIGIN, rpc, rpcOk } from "../helpers";
import { COMPANY_TABLES, deleteCompanySales, hasDb, hasEnterpriseDb, withEnterpriseOwnerDb, withOwnerDb } from "../sales-helpers";

/**
 * Step 10: one company's playbook never reaches another company, through
 * any of the ways a client finds or reads skills: skills/list, resources/list,
 * skills/get and resources/read. Each test user is admin of their own company.
 *
 * company-playbook is listed for every signed-in user, even before an admin
 * writes one (then it says so), because clients load skills from the list.
 *
 * - Laila (Lotus Traders): writes a playbook.
 * - Musa (Marigold Foods): has none of his own at first, and tries to read Laila's.
 * - Noor: her company is on the dedicated tier, so her playbook lives in
 *   the enterprise database, never the shared one.
 */

interface SkillEntry {
  uri: string;
  frontmatter: { name: string; metadata?: Record<string, string> };
  resources: { uri: string; digest: string }[];
}
type ListResult = { skills: SkillEntry[]; cacheScope: string };

// Words that exist only in Laila's playbook, so a leak is easy to spot.
const LOTUS = {
  monthlyRevenueTarget: 42424.42,
  productTerms: ["Lotus tea tins ship only in cartons of 24"],
  signOffSteps: ["Lotus discounts above 7% need Laila's approval"],
};
const LOTUS_MARKERS = ["42424.42", "Lotus tea tins", "Laila's approval"];

let lailaToken: string, musaToken: string, noorToken: string;
let lailaOrg: string, musaOrg: string, noorOrg: string;
const orgOf = (token: string) => claimsOf(token).org_id as string;

const list = (token: string) => rpcOk<ListResult>(token, "skills/list");
const names = (result: ListResult) => result.skills.map((s) => s.frontmatter.name).sort();
const BOTH = ["company-playbook", "monthly-sales-review"];
const readPlaybook = async (token: string) =>
  (await rpcOk<{ contents: { text: string }[]; cacheScope: string }>(token, "resources/read", { uri: SKILL_URIS.companyPlaybook })).contents[0]!.text;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  lailaToken = await connect(newUser("Laila"));
  musaToken = await connect(newUser("Musa"));
  noorToken = await connect(newUser("Noor"));
  lailaOrg = orgOf(lailaToken);
  musaOrg = orgOf(musaToken);
  noorOrg = orgOf(noorToken);
}, 120_000);

afterAll(async () => {
  await deleteCompanySales([lailaOrg, musaOrg].filter(Boolean));
  if (hasEnterpriseDb && noorOrg) {
    await withEnterpriseOwnerDb(async (db) => {
      for (const table of COMPANY_TABLES) await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [noorOrg]);
    });
  }
  // Cleanup crosses the internet to two databases, a table at a time, so it
  // gets the same allowance as the setup (the 10 s default sometimes isn't enough).
}, 120_000);

describe.skipIf(!hasDb)("company playbooks (shared tier)", { timeout: 120_000 }, () => {
  it("a company with no playbook still lists company-playbook beside the shared skill, privately", async () => {
    const result = await list(musaToken);
    expect(names(result)).toEqual(BOTH);
    expect(result.cacheScope).toBe("private");

    // Its body says there is none yet and who can add one.
    const text = await readPlaybook(musaToken);
    expect(text).toContain(NO_PLAYBOOK_YET);
    const got = await rpcOk<{ skill: SkillEntry; cacheScope: string }>(musaToken, "skills/get", { uri: SKILL_URIS.companyPlaybook });
    expect(got.cacheScope).toBe("private");
    expect(got.skill.frontmatter.metadata?.version).toBe("0");
  });

  it("resources/list advertises both skills' SKILL.md for every signed-in user", async () => {
    for (const token of [musaToken, lailaToken]) {
      const { resources } = await rpcOk<{ resources: { uri: string; name: string; mimeType: string }[] }>(token, "resources/list");
      const skills = resources.filter((r) => r.uri.startsWith("skill://")).map((r) => r.uri).sort();
      expect(skills).toEqual([SKILL_URIS.companyPlaybook, SKILL_URIS.monthlySalesReview]);
    }
  });

  it("an admin's playbook becomes that company's own skill", async () => {
    const saved = (await callOk(lailaToken, "update_company_playbook", LOTUS)).structuredContent as { version: number };
    expect(saved.version).toBe(1);

    const result = await list(lailaToken);
    expect(names(result)).toEqual(BOTH);
    const read = await rpcOk<{ contents: { text: string }[]; cacheScope: string }>(lailaToken, "resources/read", { uri: SKILL_URIS.companyPlaybook });
    expect(read.cacheScope).toBe("private");
    for (const marker of LOTUS_MARKERS) expect(read.contents[0]!.text).toContain(marker);

    // The row is Laila's company's, written by the connector under RLS.
    const rows = await withOwnerDb(async (db) => (await db.query("SELECT org_id FROM company_playbooks WHERE org_id = ANY($1::text[])", [[lailaOrg, musaOrg]])).rows);
    expect(rows).toEqual([{ org_id: lailaOrg }]);
  });

  it("another company can't list, get or read it, even with the exact URI: it gets its own (empty) one", async () => {
    // The same URI serves each caller's own company, so Musa sees his, never Laila's.
    const listed = await list(musaToken);
    expect(names(listed)).toEqual(BOTH);
    for (const marker of LOTUS_MARKERS) expect(JSON.stringify(listed)).not.toContain(marker);

    const got = await rpcOk<{ skill: SkillEntry }>(musaToken, "skills/get", { uri: SKILL_URIS.companyPlaybook });
    const lailaGot = await rpcOk<{ skill: SkillEntry }>(lailaToken, "skills/get", { uri: SKILL_URIS.companyPlaybook });
    expect(got.skill.resources[0]!.digest).not.toBe(lailaGot.skill.resources[0]!.digest);

    const read = await rpc(musaToken, "resources/read", { uri: SKILL_URIS.companyPlaybook });
    for (const marker of LOTUS_MARKERS) expect(JSON.stringify(read)).not.toContain(marker);
    expect(JSON.stringify(read)).toContain("No playbook has been written yet");
  });

  it("when the other company writes its own, each still sees only its own", async () => {
    const emptyDigest = (await rpcOk<{ skill: SkillEntry }>(musaToken, "skills/get", { uri: SKILL_URIS.companyPlaybook })).skill.resources[0]!.digest;
    await callOk(musaToken, "update_company_playbook", { productTerms: ["Marigold spices are sold by the kilo"] });
    const musa = await readPlaybook(musaToken);
    const laila = await readPlaybook(lailaToken);
    expect(musa).toContain("Marigold spices");
    expect(musa).not.toContain(NO_PLAYBOOK_YET);
    for (const marker of LOTUS_MARKERS) expect(musa).not.toContain(marker);
    expect(laila).not.toContain("Marigold");
    expect(musa).not.toBe(laila);

    // The first save replaces the empty skill, so its digest changes too.
    const firstDigest = (await rpcOk<{ skill: SkillEntry }>(musaToken, "skills/get", { uri: SKILL_URIS.companyPlaybook })).skill.resources[0]!.digest;
    expect(firstDigest).not.toBe(emptyDigest);
    expect(names(await list(musaToken))).toEqual(BOTH);
  });

  it("an update bumps the version and changes the digest, so clients ask for approval again", async () => {
    const before = (await rpcOk<{ skill: SkillEntry }>(lailaToken, "skills/get", { uri: SKILL_URIS.companyPlaybook })).skill;
    // Only the target changes; the lists stay as they were.
    const saved = (await callOk(lailaToken, "update_company_playbook", { monthlyRevenueTarget: 50000 })).structuredContent as {
      version: number;
      productTerms: string[];
    };
    expect(saved.version).toBe(2);
    expect(saved.productTerms).toEqual(LOTUS.productTerms);

    const after = (await rpcOk<{ skill: SkillEntry }>(lailaToken, "skills/get", { uri: SKILL_URIS.companyPlaybook })).skill;
    expect(after.frontmatter.metadata?.version).toBe("2");
    expect(after.resources[0]!.digest).not.toBe(before.resources[0]!.digest);
  });
});

describe.skipIf(!hasEnterpriseDb)("company playbooks on the dedicated tier", { timeout: 120_000 }, () => {
  it("a dedicated company's playbook lives in ITS database, never the shared one", async () => {
    // The operator moves Noor's company to the dedicated tier; the tier is read on every request.
    await env.DB.prepare("INSERT OR REPLACE INTO tenant (orgId, tier, database) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(noorOrg).run();
    expect(names(await list(noorToken))).toEqual(BOTH);
    expect(await readPlaybook(noorToken)).toContain(NO_PLAYBOOK_YET);

    await callOk(noorToken, "update_company_playbook", { signOffSteps: ["Noor signs every enterprise quote"] });
    const read = await rpcOk<{ contents: { text: string }[] }>(noorToken, "resources/read", { uri: SKILL_URIS.companyPlaybook });
    expect(read.contents[0]!.text).toContain("Noor signs");

    const shared = await withOwnerDb(async (db) => (await db.query("SELECT 1 FROM company_playbooks WHERE org_id = $1", [noorOrg])).rowCount);
    const own = await withEnterpriseOwnerDb(async (db) => (await db.query("SELECT 1 FROM company_playbooks WHERE org_id = $1", [noorOrg])).rowCount);
    expect(shared).toBe(0);
    expect(own).toBe(1);
  });
});
