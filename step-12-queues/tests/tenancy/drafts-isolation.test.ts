import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { WRITE_LIMIT } from "../../src/state/user-state";
import { auth } from "../../src/auth";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN } from "../helpers";

/**
 * Step 11: one user's draft and write count never reach anyone else, through
 * the tools. Each user's UserState object is named org:<orgId>:user:<userId>
 * from the verified token (src/state/user-state.ts), and no draft tool takes
 * a company or user id, so there is nothing to point at someone else's.
 *
 * - Jamil and Kiran: each in their own company.
 * - Laleh: a member of Jamil's company, so same company, different user.
 *
 * No database needed: drafts live in Durable Objects, not Neon.
 */

let jamil: string, kiran: string, laleh: string;

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  const owner = newUser("Jamil");
  jamil = await connect(owner);
  kiran = await connect(newUser("Kiran"));

  // Laleh signs up, is added to Jamil's company, and reconnects choosing it.
  const member = newUser("Laleh");
  await connect(member);
  const org = claimsOf(jamil).org_id as string;
  await auth.api.addMember({ body: { userId: member.userId!, organizationId: org, role: "member" } });
  await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie: member.cookie!, "cf-connecting-ip": member.ip },
    body: JSON.stringify({ organizationId: org }),
  });
  laleh = await connect(member);
  expect(claimsOf(laleh).org_id).toBe(org);
}, 120_000);

const MARKER = { customer_email: "secret-buyer@jamil.example.com", items: [{ product: "Jamil Only Saffron", quantity: 7 }] };

describe("drafts across companies and users", () => {
  it("another company's user sees an empty draft, never the first user's", async () => {
    await callOk(jamil, "add_to_draft", MARKER);
    const theirs = await callOk(kiran, "view_draft");
    expect(theirs.structuredContent).toMatchObject({ items: [], customer_email: null });
    expect(JSON.stringify(theirs)).not.toContain("Saffron");
    expect(JSON.stringify(theirs)).not.toContain("secret-buyer");
  });

  it("another user in the SAME company has their own draft too", async () => {
    const hers = await callOk(laleh, "view_draft");
    expect(hers.structuredContent).toMatchObject({ items: [] });
    expect(JSON.stringify(hers)).not.toContain("Saffron");
  });

  it("submitting or clearing touches only the caller's own draft", async () => {
    expect(await callRefused(kiran, "submit_draft")).toContain("no products");
    await callOk(laleh, "clear_draft");
    expect((await callOk(jamil, "view_draft")).structuredContent).toMatchObject({ items: [{ product: "Jamil Only Saffron", quantity: 7 }] });
  });

  it("a draft tool refuses a company or user id as input", async () => {
    await callRefused(kiran, "view_draft", { org_id: claimsOf(jamil).org_id });
    await callRefused(kiran, "add_to_draft", { ...MARKER, user_id: claimsOf(jamil).sub });
  });

  it("one user using up their write limit doesn't limit anyone else", async () => {
    const busy = await connect(newUser("Mahnoor"));
    for (let i = 0; i < WRITE_LIMIT; i++) await callOk(busy, "add_to_draft", { items: [{ product: "Busy Tea", quantity: 1 }] });
    expect(await callRefused(busy, "add_to_draft", { items: [{ product: "Busy Tea", quantity: 1 }] })).toContain("Rate limit reached");
    await callOk(kiran, "add_to_draft", { items: [{ product: "Kiran Tea", quantity: 1 }] });
  }, 120_000);
});
