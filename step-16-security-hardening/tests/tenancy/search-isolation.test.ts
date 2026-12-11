import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMBEDDERS, testEmbedding } from "../../src/search/embedders";
import { setProductDescription, type TenantQuery } from "../../src/search/policies";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN, type TestUser } from "../helpers";
import { COMPANY_TABLES, deleteCompanySales, hasDb, hasEnterpriseDb, seedDemoInto, withEnterpriseOwnerDb, withOwnerDb } from "../sales-helpers";

/**
 * Step 08: search by meaning stays inside the signed-in company.
 *
 * - Fern Valley (shared tier): its discount limit is 10%.
 * - Riverside (shared tier): its discount limit is 15%.
 *   Both have a "discounts" document with a rule 1 about the limit, so the
 *   SAME question has a different right answer in each company.
 * - Hana (DEDICATED tier, only when the enterprise database is set up):
 *   her own policy lives in her own database.
 *
 * Policies are loaded through the real add_policy_document tool, with the
 * deterministic test embedder (EMBEDDER=test in vitest.config.ts).
 */

const testEnv = env as unknown as { TEST_POLICIES: Record<string, string>; TEST_PRODUCT_DESCRIPTIONS: string };
const policy = (company: string, slug: string) => testEnv.TEST_POLICIES[`db/policies/${company}/${slug}.md`]!;
const SLUGS = ["discounts", "returns", "credit-terms"] as const;

type Passage = { document: string; line: number; text: string; similarity: number };
type PolicyReply = { passages: Passage[]; abstained: boolean; message: string };

let fern: TestUser, river: TestUser, hana: TestUser;
let fernToken: string, riverToken: string, hanaToken: string;
let fernOrg: string, riverOrg: string, hanaOrg: string;
const orgOf = (token: string) => claimsOf(token).org_id as string;

const ask = async (token: string, question: string) =>
  (await callOk(token, "search_sales_policy", { question })).structuredContent as PolicyReply;

/** Every rule of a company's three documents, word for word. */
const rulesOf = (company: string) =>
  SLUGS.flatMap((slug) => policy(company, slug).split("\n").filter((l) => /^\d+\. /.test(l)).map((l) => l.replace(/^\d+\. /, "")));

async function loadPolicies(token: string, company: string) {
  for (const slug of SLUGS) {
    const text = policy(company, slug);
    await callOk(token, "add_policy_document", { slug, title: /^# (.+)$/m.exec(text)![1]!, text });
  }
}

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  fern = newUser("Fern");
  river = newUser("River");
  hana = newUser("Hana");
  fernToken = await connect(fern);
  riverToken = await connect(river);
  hanaToken = await connect(hana);
  fernOrg = orgOf(fernToken);
  riverOrg = orgOf(riverToken);
  hanaOrg = orgOf(hanaToken);
  if (!hasDb) return;
  await loadPolicies(fernToken, "fern-valley");
  await loadPolicies(riverToken, "riverside");
}, 180_000);

afterAll(async () => {
  await deleteCompanySales([fernOrg, riverOrg].filter(Boolean));
  if (hasEnterpriseDb && hanaOrg) {
    await withEnterpriseOwnerDb(async (db) => {
      for (const table of COMPANY_TABLES) await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [hanaOrg]);
    });
  }
});

describe.skipIf(!hasDb)("search_sales_policy (shared tier)", { timeout: 120_000 }, () => {
  it("the same question gets each company's own rule", async () => {
    const fernAnswer = await ask(fernToken, "What discount can I give on an order without approval?");
    const riverAnswer = await ask(riverToken, "What discount can I give on an order without approval?");
    expect(fernAnswer.abstained).toBe(false);
    expect(riverAnswer.abstained).toBe(false);
    expect(fernAnswer.passages.map((p) => p.text).join(" ")).toContain("10%");
    expect(fernAnswer.passages.map((p) => p.text).join(" ")).not.toContain("15%");
    expect(riverAnswer.passages.map((p) => p.text).join(" ")).toContain("15%");
    // Both cite their own discounts rule 1, and the two rules say different things.
    expect(fernAnswer.passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(riverAnswer.passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(fernAnswer.passages[0]!.text).not.toBe(riverAnswer.passages[0]!.text);
  });

  it("one company's search never returns another company's passage", async () => {
    const fernRules = new Set(rulesOf("fern-valley"));
    const riverRules = new Set(rulesOf("riverside"));
    const questions = [
      "discount limit",
      "Can customers return goods?",
      "credit limit for a customer on payment terms",
      "Late invoices interest fee",
      "damaged goods reported delivery",
    ];
    for (const question of questions) {
      for (const passage of (await ask(fernToken, question)).passages) expect(fernRules, `${question}: ${passage.text}`).toContain(passage.text);
      for (const passage of (await ask(riverToken, question)).passages) expect(riverRules, `${question}: ${passage.text}`).toContain(passage.text);
    }
  });

  it("cites document and rule number, closest first, at most three", async () => {
    const reply = await callOk(fernToken, "search_sales_policy", { question: "How many days do customers have to return unopened goods?" });
    const { passages } = reply.structuredContent as PolicyReply;
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(passages[0]).toMatchObject({ document: "returns", line: 1 });
    expect([...passages].sort((a, b) => b.similarity - a.similarity)).toEqual(passages);
    expect(reply.content[0]!.text).toContain("(returns, rule 1)");
  });

  it("abstains when the policies don't cover the question", async () => {
    const reply = await callOk(fernToken, "search_sales_policy", { question: "What time does the warehouse open on Saturdays?" });
    expect(reply.structuredContent).toMatchObject({ passages: [], abstained: true });
    expect(reply.content[0]!.text).toContain("don't cover");
  });

  it("a company with no policies abstains, even for a question another company's policies answer", async () => {
    const empty = newUser("Ines");
    const token = await connect(empty);
    try {
      expect(await ask(token, "What discount can I give on an order without approval?")).toMatchObject({ passages: [], abstained: true });
    } finally {
      await deleteCompanySales([orgOf(token)]);
    }
  });

  it("add_policy_document replaces the old version: its rules are gone, and the version goes up", async () => {
    const replaced = await callOk(riverToken, "add_policy_document", {
      slug: "gifts",
      title: "Gifts",
      text: "1. Staff may accept a gift from a customer worth up to 25.",
    });
    expect(replaced.structuredContent).toMatchObject({ slug: "gifts", version: 1, rules: 1 });
    const again = await callOk(riverToken, "add_policy_document", {
      slug: "gifts",
      title: "Gifts",
      text: "1. Staff may not accept gifts from customers.\n2. Offered gifts are reported to a manager.",
    });
    expect(again.structuredContent).toMatchObject({ slug: "gifts", version: 2, rules: 2 });
    const texts = (await ask(riverToken, "Can staff accept a gift from a customer?")).passages.map((p) => p.text);
    expect(texts).toContain("Staff may not accept gifts from customers.");
    expect(texts).not.toContain("Staff may accept a gift from a customer worth up to 25.");
    // Fern Valley never sees Riverside's new document.
    expect((await ask(fernToken, "Can staff accept a gift from a customer?")).passages.map((p) => p.document)).not.toContain("gifts");
  });

  it("only reads passages made by the same model as the question", async () => {
    // The owner stores a passage that matches the question word for word, but
    // labelled as made by ANOTHER model. Comparing across models is noise,
    // so the search must not return it.
    const probe = "Modelprobe warehouse opening hours are nine to five";
    await withOwnerDb(async (db) => {
      const doc = await db.query<{ id: string }>(
        `INSERT INTO policy_documents (org_id, slug, title, embedding_model, updated_by)
         VALUES ($1, 'other-model', 'Other model', 'some-other-model', 'test') RETURNING document_id::text AS id`,
        [fernOrg],
      );
      await db.query(
        "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2::bigint, 1, $3, $4::extensions.vector)",
        [fernOrg, doc.rows[0]!.id, probe, `[${testEmbedding(probe).join(",")}]`],
      );
    });
    const texts = (await ask(fernToken, probe)).passages.map((p) => p.text);
    expect(texts).not.toContain(probe);
  });
});

describe.skipIf(!hasDb)("find_products (shared tier)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    // Fern Valley gets the demo catalog, with descriptions embedded by the
    // test embedder, written AS THE CONNECTOR for Fern Valley only.
    await seedDemoInto(fernOrg);
    const descriptions = JSON.parse(testEnv.TEST_PRODUCT_DESCRIPTIONS) as Record<string, string>;
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL ROLE stockroom_app");
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [fernOrg]);
        const query: TenantQuery = async (sql, params = []) => (await db.query(sql, [fernOrg, ...params])).rows;
        for (const [name, description] of Object.entries(descriptions)) {
          await setProductDescription(query, name, description, testEmbedding(description), EMBEDDERS.test.model);
        }
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
    });
  }, 120_000);

  it("finds a product by what it's for, not its name", async () => {
    const reply = (await callOk(fernToken, "find_products", { description: "something for washing up plates and pans" })).structuredContent as {
      products: { product: string }[];
      abstained: boolean;
    };
    expect(reply.abstained).toBe(false);
    expect(reply.products[0]?.product).toBe("Dish Soap 750ml");
  });

  it("finds a product by the size code in its name, which meaning alone can't", async () => {
    const reply = (await callOk(fernToken, "find_products", { description: "How much is the 750ml?" })).structuredContent as {
      products: { product: string; matched_code: boolean }[];
      abstained: boolean;
    };
    expect(reply.abstained).toBe(false);
    expect(reply.products[0]).toMatchObject({ product: "Dish Soap 750ml", matched_code: true });
  });

  it("abstains when nothing in the catalog matches", async () => {
    expect((await callOk(fernToken, "find_products", { description: "a vaccine cold box" })).structuredContent).toMatchObject({
      products: [],
      abstained: true,
    });
  });

  it("another company never sees Fern Valley's products", async () => {
    expect((await callOk(riverToken, "find_products", { description: "something for washing up plates and pans" })).structuredContent).toMatchObject({
      products: [],
      abstained: true,
    });
    // Nor by code: the name match runs under the same company filter and row-level security.
    expect((await callOk(riverToken, "find_products", { description: "How much is the 750ml?" })).structuredContent).toMatchObject({
      products: [],
      abstained: true,
    });
  });
});

describe.skipIf(!hasEnterpriseDb)("search on the dedicated tier", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO tenant (orgId, tier, database) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')").bind(hanaOrg).run();
    await callOk(hanaToken, "add_policy_document", {
      slug: "discounts",
      title: "Discounts",
      text: "1. Hana's company never gives discounts of any kind, on any order.",
    });
  }, 120_000);

  it("the dedicated company finds its own policy, in its own database", async () => {
    const reply = await ask(hanaToken, "What discount can we give on an order?");
    expect(reply.passages.map((p) => p.text)).toContain("Hana's company never gives discounts of any kind, on any order.");
    const inShared = await withOwnerDb(async (db) => (await db.query("SELECT 1 FROM policy_documents WHERE org_id = $1", [hanaOrg])).rowCount);
    expect(inShared).toBe(0);
  });

  it("a shared company never gets the dedicated company's policy", async () => {
    for (const token of [fernToken, riverToken]) {
      const texts = (await ask(token, "Hana's company never gives discounts")).passages.map((p) => p.text);
      expect(texts.join(" ")).not.toContain("Hana");
    }
  });
});

describe("no search takes a company id", () => {
  it.each(["search_sales_policy", "find_products"])("%s refuses an org_id argument", async (name) => {
    await callRefused(fernToken, name, { [name === "find_products" ? "description" : "question"]: "discounts", org_id: riverOrg });
  });
});
