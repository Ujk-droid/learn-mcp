import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auth } from "../../src/auth";
import { envelopeFor, recheckEnvelope } from "../../src/tenant/envelope";
import { callOk, callRefused, claimsOf, connect, mcpRequest, newUser, ORIGIN, type TestUser } from "../helpers";
import { deleteCompanySales, hasDb } from "../sales-helpers";

/**
 * A company's life (book lesson 18.14) and its own settings (19.11):
 *
 * - Ayesha: admin of her company.
 * - Bilal:  a MEMBER of Ayesha's company (and admin of his own personal one).
 * - Chen:   invited by Ayesha, joins through the invitation link.
 * - Dan:    someone else who gets hold of Chen's link.
 */

let ayesha: TestUser, bilal: TestUser, chen: TestUser;
let ayeshaToken: string, bilalToken: string;
let ayeshaOrg: string;
const orgOf = (token: string) => claimsOf(token).org_id as string;

/** A Better Auth endpoint called from the user's own browser session (cookie + same origin). */
const asBrowser = (user: TestUser, path: string, body: unknown) =>
  exports.default.fetch(`${ORIGIN}/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie: user.cookie!, "cf-connecting-ip": user.ip },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
  ayesha = newUser("Ayesha");
  bilal = newUser("Bilal");
  chen = newUser("Chen");
  ayeshaToken = await connect(ayesha);
  ayeshaOrg = orgOf(ayeshaToken);

  // Bilal signs up (his own company), is added to Ayesha's as a member, and
  // reconnects choosing her company: that's how a user works in another company.
  await connect(bilal);
  await auth.api.addMember({ body: { userId: bilal.userId!, organizationId: ayeshaOrg, role: "member" } });
  expect((await asBrowser(bilal, "/organization/set-active", { organizationId: ayeshaOrg })).status).toBe(200);
  bilalToken = await connect(bilal);
  expect(orgOf(bilalToken)).toBe(ayeshaOrg);
}, 120_000);

afterAll(async () => {
  if (ayeshaOrg) await deleteCompanySales([ayeshaOrg]);
});

describe("list_my_companies", () => {
  it("lists every company the user is in and marks this connection's, without company ids", async () => {
    const { structuredContent, content } = await callOk(bilalToken, "list_my_companies");
    const companies = (structuredContent as { companies: { name: string; role: string; current: boolean }[] }).companies;
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toEqual([expect.objectContaining({ role: "member" })]);
    expect(companies.find((c) => !c.current)?.role).toBe("admin");
    expect(JSON.stringify(structuredContent)).not.toContain(ayeshaOrg);
    expect(content[0]!.text).toContain("reconnect");
  });
});

describe("invite_member", () => {
  let acceptUrl: string;

  it("is refused for a member", async () => {
    expect(await callRefused(bilalToken, "invite_member", { email: "someone@example.com" })).toContain("Forbidden");
  });

  it("refuses someone who is already a member", async () => {
    expect(await callRefused(ayeshaToken, "invite_member", { email: bilal.email })).toContain("already a member");
  });

  it("creates an invitation link for the admin to share, and returns the same link if asked again", async () => {
    const first = (await callOk(ayeshaToken, "invite_member", { email: chen.email.toUpperCase() })).structuredContent as {
      email: string;
      role: string;
      acceptUrl: string;
      alreadyInvited: boolean;
    };
    expect(first).toMatchObject({ email: chen.email, role: "member", alreadyInvited: false });
    expect(first.acceptUrl).toMatch(/\/invite\?id=/);
    acceptUrl = first.acceptUrl;

    const again = (await callOk(ayeshaToken, "invite_member", { email: chen.email })).structuredContent as { acceptUrl: string; alreadyInvited: boolean };
    expect(again).toMatchObject({ acceptUrl, alreadyInvited: true });
  });

  it("links to an invitation page that renders nothing from the URL and can't be framed", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/invite?id=%3Cscript%3Ealert(1)%3C%2Fscript%3E`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).not.toContain("<script>alert(1)");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("can be accepted only by a signed-in user with the invited email", async () => {
    const invitationId = new URL(acceptUrl).searchParams.get("id")!;

    // Dan has the link but not the email address: refused.
    const dan = newUser("Dan");
    await connect(dan);
    expect((await asBrowser(dan, "/organization/accept-invitation", { invitationId })).status).not.toBe(200);

    // Chen, signed in with the invited email: joins as a member.
    await connect(chen);
    expect((await asBrowser(chen, "/organization/accept-invitation", { invitationId })).status).toBe(200);
    const row = await env.DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
      .bind(chen.userId!, ayeshaOrg)
      .first<{ role: string }>();
    expect(row?.role).toBe("member");

    // Used once: a second accept fails.
    expect((await asBrowser(chen, "/organization/accept-invitation", { invitationId })).status).not.toBe(200);
  });
});

describe("remove_member", () => {
  it("is refused for a member", async () => {
    expect(await callRefused(bilalToken, "remove_member", { email: ayesha.email })).toContain("Forbidden");
  });

  it("won't let an admin remove themselves", async () => {
    expect(await callRefused(ayeshaToken, "remove_member", { email: ayesha.email })).toContain("can't remove yourself");
  });

  it("refuses someone who isn't in the company", async () => {
    expect(await callRefused(ayeshaToken, "remove_member", { email: "nobody@example.com" })).toContain("isn't a member");
  });

  it("removes a member, whose very next call is refused, and whose background work stops", async () => {
    const envelope = envelopeFor({ orgId: ayeshaOrg, userId: chen.userId!, requestId: "req-test" });
    expect(await recheckEnvelope(envelope)).toMatchObject({ ok: true, tenant: { role: "member", tier: "shared" } });

    const chenToken = await connect(chen); // Chen's session is now in Ayesha's company (accepting set it)
    expect(orgOf(chenToken)).toBe(ayeshaOrg);
    await callOk(chenToken, "list_my_companies");

    await callOk(ayeshaToken, "remove_member", { email: chen.email });

    const response = await mcpRequest(chenToken, "tools/call", { name: "list_my_companies", arguments: {} });
    expect(response.status).toBe(403);
    expect(await recheckEnvelope(envelope)).toMatchObject({ ok: false, reason: expect.stringContaining("no longer a member") });
  });

  it("a demotion reaches background work too", async () => {
    await env.DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ? AND organizationId = ?").bind(bilal.userId!, ayeshaOrg).run();
    const envelope = envelopeFor({ orgId: ayeshaOrg, userId: bilal.userId!, requestId: "req-test-2" });
    expect(await recheckEnvelope(envelope)).toMatchObject({ ok: true, tenant: { role: "admin" } });
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(bilal.userId!, ayeshaOrg).run();
    expect(await recheckEnvelope(envelope)).toMatchObject({ ok: true, tenant: { role: "member" } });
  });
});

describe("company settings: inputs and roles (no database needed)", () => {
  it("refuses a member before touching the database", async () => {
    expect(await callRefused(bilalToken, "update_company_settings", { currency: "USD" })).toContain("Forbidden");
  });

  it.each([
    [{}],
    [{ currency: "XYZ" }],
    [{ currency: "usd " }],
    [{ fiscalYearStartMonth: 13 }],
    [{ fiscalYearStartMonth: 1.5 }],
    [{ salesThreshold: -1 }],
    [{ currency: "USD", org_id: "someone-else" }],
  ])("refuses %j", async (args) => {
    await callRefused(ayeshaToken, "update_company_settings", args);
  });
});

describe.skipIf(!hasDb)("company settings (Neon, cached in KV under the company's key)", () => {
  type Settings = { currency: string; fiscalYearStartMonth: number; salesThreshold: number; monthlySalesThreshold: number };
  const get = async (token: string) => (await callOk(token, "get_company_settings")).structuredContent as Settings;
  const cacheKey = () => `org:${ayeshaOrg}:settings`;

  it("starts with the defaults, and caches them under org:<orgId>:settings", async () => {
    expect(await get(ayeshaToken)).toEqual({ currency: "GBP", fiscalYearStartMonth: 1, salesThreshold: 1000, monthlySalesThreshold: 10000 });
    expect(await env.TENANT_CACHE.get(cacheKey(), "json")).toEqual({ currency: "GBP", fiscalYearStartMonth: 1, salesThreshold: 1000, monthlySalesThreshold: 10000 });
  });

  it("lets an admin change some settings, keeps the rest, and clears the cache", async () => {
    const saved = (await callOk(ayeshaToken, "update_company_settings", { currency: "USD", salesThreshold: 2500 })).structuredContent;
    expect(saved).toEqual({ currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 2500, monthlySalesThreshold: 10000 });
    expect(await env.TENANT_CACHE.get(cacheKey())).toBeNull();
    // A member of the same company sees the new settings.
    expect(await get(bilalToken)).toMatchObject({ currency: "USD", salesThreshold: 2500 });
  });

  it("another company never sees them", async () => {
    const other = await connect(newUser("Esa"));
    expect(await get(other)).toMatchObject({ currency: "GBP", salesThreshold: 1000 });
    await deleteCompanySales([orgOf(other)]);
  });
});
