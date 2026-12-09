import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { checkVectors, DIMENSIONS, EMBEDDERS, embedderName, testEmbedding } from "../src/search/embedders";
import { LIMITS, productCodes, splitRules, titleOf } from "../src/search/policies";
import { callRefused, claimsOf, connect, newUser, ORIGIN, rpcOk, type TestUser } from "./helpers";

/**
 * Step 08, the parts that need no database: splitting a document into one
 * passage per rule, the embedders, and the new tools' definitions and
 * admin check. The searches themselves are in tenancy/search-isolation.test.ts.
 */

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0); // both unit length

describe("splitRules: one passage per numbered rule", () => {
  it("keeps each rule's own number, joins wrapped lines and skips the heading", () => {
    const split = splitRules("# Discounts\n\nIntro text.\n1. Up to 10%\non any order.\n2) Never above 10%.\n\n3. Volume discount.");
    expect(split).toEqual({
      rules: [
        { line: 1, content: "Up to 10% on any order." },
        { line: 2, content: "Never above 10%." },
        { line: 3, content: "Volume discount." },
      ],
    });
    expect(titleOf("# Discounts\n1. x")).toBe("Discounts");
  });

  it.each([
    ["no numbered rules", "Just a paragraph.", "no numbered rules"],
    ["a repeated number", "1. a\n1. b", "appears twice"],
    ["a number out of range", "51. too far", "out of range"],
    ["too many rules", Array.from({ length: LIMITS.rules + 1 }, (_, i) => `${i + 1}. rule`).join("\n"), "the limit is 50"],
    ["a rule that is too long", `1. ${"x".repeat(LIMITS.ruleCharacters + 1)}`, "per rule"],
    ["a document that is too long", `1. ${"x".repeat(LIMITS.characters)}`, "Split it"],
  ])("refuses %s with a message the user can act on", (_what, text, message) => {
    const split = splitRules(text);
    expect("error" in split && split.error).toContain(message);
  });
});

describe("productCodes: the size and pack codes find_products also matches by name", () => {
  it("takes words with a digit and a letter, lowercased, once each", () => {
    expect(productCodes("How much is the 750ml? And the 1KG bag, the 1kg one, and 12x500ml?")).toEqual(["750ml", "1kg", "12x500ml"]);
  });

  it("ignores plain numbers and plain words, so '12% off' or 'the office' are not codes", () => {
    expect(productCodes("Can I give 12% off for 30 days at the office?")).toEqual([]);
  });

  it("keeps at most 5 codes of at most 20 characters", () => {
    expect(productCodes("1a 2b 3c 4d 5e 6f")).toHaveLength(5);
    expect(productCodes(`${"x".repeat(20)}1`)).toEqual([]);
  });
});

describe("embedders", () => {
  it("the test embedder is deterministic, 1,024 numbers, unit length", () => {
    const a = testEmbedding("Sales staff may give a discount of up to 10%");
    expect(a).toHaveLength(DIMENSIONS);
    expect(testEmbedding("Sales staff may give a discount of up to 10%")).toEqual(a);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
    expect(checkVectors([a], 1)).toEqual([a]);
  });

  it("texts that share words are closer than texts that don't", () => {
    const rule = testEmbedding("Customers may return unopened goods within 14 days");
    expect(cosine(rule, testEmbedding("Can customers return goods?"))).toBeGreaterThan(cosine(rule, testEmbedding("What time does the warehouse open?")));
  });

  it("refuses a vector of the wrong size, a missing vector or a broken number", () => {
    expect(() => checkVectors([[1, 2, 3]], 1)).toThrow("1024");
    expect(() => checkVectors([testEmbedding("a")], 2)).toThrow("expected 2");
    expect(() => checkVectors([[...testEmbedding("a").slice(1), Number.NaN]], 1)).toThrow("finite");
  });

  it("only EMBEDDER=test selects the test embedder; anything else is the real model", () => {
    expect(embedderName("test")).toBe("test");
    expect(embedderName("bge-m3")).toBe("bge-m3");
    expect(embedderName(undefined)).toBe("bge-m3");
    expect(EMBEDDERS["bge-m3"].model).toBe("@cf/baai/bge-m3");
  });
});

describe("the search tools", () => {
  let admin: TestUser, member: TestUser;
  let adminToken: string, memberToken: string;

  beforeAll(async () => {
    await exports.default.fetch(`${ORIGIN}/`);
    admin = newUser("Farah");
    member = newUser("Gul");
    adminToken = await connect(admin);
    const orgId = claimsOf(adminToken).org_id as string;
    // Gul joins Farah's company as a MEMBER, then connects to it.
    await connect(member);
    await auth.api.addMember({ body: { userId: member.userId!, organizationId: orgId, role: "member" } });
    await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: member.cookie!, "cf-connecting-ip": member.ip },
      body: JSON.stringify({ organizationId: orgId }),
    });
    memberToken = await connect(member);
    expect(claimsOf(memberToken).org_id).toBe(orgId);
  }, 120_000);

  it("are annotated: two read-only searches and one destructive admin write", async () => {
    const { tools } = await rpcOk<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>(adminToken, "tools/list");
    const annotations = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(annotations("search_sales_policy")).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(annotations("find_products")).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(annotations("add_policy_document")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("add_policy_document is Forbidden for a member", async () => {
    expect(await callRefused(memberToken, "add_policy_document", { slug: "discounts", title: "Discounts", text: "1. Anything goes." })).toContain(
      "Forbidden",
    );
  });

  it("add_policy_document refuses a document without numbered rules, before touching the database", async () => {
    expect(await callRefused(adminToken, "add_policy_document", { slug: "notes", title: "Notes", text: "No rules here." })).toContain(
      "no numbered rules",
    );
  });

  it.each([
    ["search_sales_policy", { question: "hi" }],
    ["search_sales_policy", { question: "x".repeat(501) }],
    ["find_products", { description: "soap", limit: 11 }],
    ["add_policy_document", { slug: "Not A Slug", title: "x", text: "1. x" }],
  ])("%s refuses %j", async (name, args) => {
    await callRefused(adminToken, name, args);
  });
});
