import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { callTool, mcpRequest, ORIGIN, type RpcReply, type ToolResult } from "./helpers";
import { memberOf, seededAdmin } from "./event-helpers";
import { deleteCompanySales, hasDb } from "./sales-helpers";

/**
 * Step 16: a destructive tool never acts on the model's word alone.
 *
 * remove_member is the example (the same code, src/security/confirm.ts,
 * guards clear_draft, update_company_playbook, add_policy_document when it
 * replaces, and cancel_sales_report). Every refusal the step asks for:
 * missing, changed, expired, for other details, from another user in the
 * same company, and REPLAYED BY A USER FROM ANOTHER COMPANY. Both ways:
 * the two-call fallback, and form-mode elicitation with a sealed requestState.
 */

const orgs: string[] = [];
const WITH_ELICITATION = { elicitation: { form: {} } };

type Ask = { summary: string; confirm_with: string; confirmation_token: string; expires_at: string };

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`);
});
afterAll(async () => {
  vi.restoreAllMocks();
  if (orgs.length > 0) await deleteCompanySales(orgs);
});

const isMember = async (userId: string, orgId: string) =>
  (await env.DB.prepare("SELECT 1 AS one FROM member WHERE userId = ? AND organizationId = ?").bind(userId, orgId).first()) !== null;

const emailOf = async (userId: string) =>
  (await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string }>())!.email;

/** An admin with a member to remove. */
async function companyWithMember(admin: string, member: string) {
  const a = await seededAdmin(admin, orgs);
  const m = await memberOf(a.orgId, member);
  return { a, m, email: await emailOf(m.userId) };
}

async function firstCall(token: string, email: string): Promise<Ask> {
  const reply = await callTool(token, "remove_member", { email });
  expect(reply.result?.isError).toBeFalsy();
  const ask = reply.result!.structuredContent!.needs_confirmation as Ask;
  expect(ask.confirm_with).toBe(email);
  expect(ask.summary).toContain(email);
  expect(reply.result!.content[0]!.text).toMatch(/^NOT DONE YET/);
  return ask;
}

const refusedText = (reply: RpcReply<ToolResult>) => {
  expect(reply.error ?? reply.result?.isError).toBeTruthy();
  return reply.error?.message ?? reply.result!.content[0]!.text;
};

describe.skipIf(!hasDb)("two-call confirmation (clients without elicitation)", { timeout: 120_000 }, () => {
  it("the first call changes nothing; only the user's typed word with the token goes ahead", async () => {
    const { a, m, email } = await companyWithMember("Afshan", "Bareera");
    const ask = await firstCall(a.token, email);
    expect(await isMember(m.userId, a.orgId)).toBe(true);

    // The model fills in a word that isn't what the tool asked for: refused.
    expect(refusedText(await callTool(a.token, "remove_member", { email, confirmation_token: ask.confirmation_token, confirm_text: "yes" }))).toContain(
      "confirm_text must be exactly",
    );
    // No confirm_text at all: refused.
    refusedText(await callTool(a.token, "remove_member", { email, confirmation_token: ask.confirmation_token }));
    // A changed token (one character flipped in the MAC): refused.
    const flipped = ask.confirmation_token.slice(0, -2) + (ask.confirmation_token.endsWith("A") ? "B" : "A") + ask.confirmation_token.slice(-1);
    expect(refusedText(await callTool(a.token, "remove_member", { email, confirmation_token: flipped, confirm_text: email }))).toContain("isn't valid");
    expect(await isMember(m.userId, a.orgId)).toBe(true);

    // The token with the word: done.
    const done = await callTool(a.token, "remove_member", { email, confirmation_token: ask.confirmation_token, confirm_text: ` ${email.toUpperCase()} ` });
    expect(done.result?.isError).toBeFalsy();
    expect(done.result!.structuredContent).toEqual({ removed: email });
    expect(await isMember(m.userId, a.orgId)).toBe(false);
  });

  it("a token for other details, another tool, or after it expired is refused", async () => {
    const { a, m, email } = await companyWithMember("Daniya", "Ezza");
    const other = await memberOf(a.orgId, "Faiqa");
    const otherEmail = await emailOf(other.userId);
    const ask = await firstCall(a.token, email);

    // The same token for a DIFFERENT person: refused (the arguments are bound).
    expect(
      refusedText(await callTool(a.token, "remove_member", { email: otherEmail, confirmation_token: ask.confirmation_token, confirm_text: otherEmail })),
    ).toContain("different action or different details");
    // For a different tool: refused (the tool is bound). Give A a draft, so clear_draft really asks.
    await callTool(a.token, "add_to_draft", { customer_email: "orders@kestrel.example.com", items: [{ product: "Sourdough Flour 16kg", quantity: 1 }] });
    expect(refusedText(await callTool(a.token, "clear_draft", { confirmation_token: ask.confirmation_token, confirm_text: "CLEAR" }))).toContain(
      "different action",
    );
    expect(await isMember(other.userId, a.orgId)).toBe(true);

    // Six minutes later (the seal lasts five): refused.
    // A fake clock for Date (the codec reads the time through Date), nothing else.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 6 * 60_000);
    try {
      expect(refusedText(await callTool(a.token, "remove_member", { email, confirmation_token: ask.confirmation_token, confirm_text: email }))).toContain(
        "isn't valid",
      );
    } finally {
      vi.useRealTimers();
    }
    expect(await isMember(m.userId, a.orgId)).toBe(true);
  });

  it("a confirmation replayed by another admin of the same company, or by a user from ANOTHER company, is refused", async () => {
    const { a, m, email } = await companyWithMember("Ghina", "Hafsa");
    const coAdmin = await memberOf(a.orgId, "Iqra", "admin");
    const ask = await firstCall(a.token, email);

    // Another admin in the SAME company sends A's token: bound to A, refused.
    expect(refusedText(await callTool(coAdmin.token, "remove_member", { email, confirmation_token: ask.confirmation_token, confirm_text: email }))).toContain(
      "isn't valid",
    );
    // An admin of ANOTHER company replays it (with the same email in their call): refused.
    const b = await seededAdmin("Jannat", orgs);
    expect(refusedText(await callTool(b.token, "remove_member", { email, confirmation_token: ask.confirmation_token, confirm_text: email }))).toContain(
      "isn't valid",
    );
    expect(await isMember(m.userId, a.orgId)).toBe(true);
  });

  it("role and rate checks still come first: a member can't even get a confirmation", async () => {
    const { a, m, email } = await companyWithMember("Kainat", "Laraib");
    const reply = await callTool(m.token, "remove_member", { email });
    expect(refusedText(reply)).toContain("Forbidden");
    expect(reply.result?.structuredContent?.needs_confirmation).toBeUndefined();
    expect(await isMember(m.userId, a.orgId)).toBe(true);
  });
});

describe.skipIf(!hasDb)("elicitation confirmation (multi round-trip, sealed requestState)", { timeout: 120_000 }, () => {
  type InputRequired = {
    resultType: string;
    inputRequests: Record<string, { method: string; params: { mode?: string; message: string; requestedSchema: object } }>;
    requestState: string;
  };

  const call = async (token: string, args: Record<string, unknown>, retry: Record<string, unknown> = {}) => {
    const response = await mcpRequest(token, "tools/call", { name: "remove_member", arguments: args, ...retry }, 1, WITH_ELICITATION);
    return JSON.parse(await response.text()) as RpcReply<ToolResult & Partial<InputRequired>>;
  };
  const accept = (text: string) => ({ confirm: { action: "accept", content: { confirm_text: text } } });

  it("asks with a form that says exactly what will happen, then acts on the typed word", async () => {
    const { a, m, email } = await companyWithMember("Mahnoor", "Nashmia");
    const ask = (await call(a.token, { email })).result!;
    expect(ask.resultType).toBe("input_required");
    expect(ask.inputRequests!.confirm!.method).toBe("elicitation/create");
    expect(ask.inputRequests!.confirm!.params.message).toContain(email);
    expect(ask.inputRequests!.confirm!.params.message).toContain("can't be undone");
    // The form asks only for the word: never a password, token or card.
    expect(JSON.stringify(ask.inputRequests!.confirm!.params.requestedSchema)).not.toMatch(/password|token|card/i);
    expect(await isMember(m.userId, a.orgId)).toBe(true);

    // Declined: nothing happens.
    const declined = await call(a.token, { email }, { requestState: ask.requestState, inputResponses: { confirm: { action: "decline" } } });
    expect(refusedText(declined)).toContain("didn't confirm");
    // The wrong word: nothing happens.
    expect(refusedText(await call(a.token, { email }, { requestState: ask.requestState, inputResponses: accept("ok") }))).toContain("didn't match");
    expect(await isMember(m.userId, a.orgId)).toBe(true);

    // The right word with the state: done.
    const done = await call(a.token, { email }, { requestState: ask.requestState, inputResponses: accept(email) });
    expect(done.result?.isError).toBeFalsy();
    expect(done.result!.structuredContent).toEqual({ removed: email });
    expect(await isMember(m.userId, a.orgId)).toBe(false);
  });

  it("refuses a changed requestState, or one from another user or company, before the tool runs (-32602)", async () => {
    const { a, m, email } = await companyWithMember("Rabia", "Saba");
    const ask = (await call(a.token, { email })).result!;
    const tampered = ask.requestState!.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    expect((await call(a.token, { email }, { requestState: tampered, inputResponses: accept(email) })).error).toMatchObject({ code: -32602 });

    const coAdmin = await memberOf(a.orgId, "Tahira", "admin");
    expect((await call(coAdmin.token, { email }, { requestState: ask.requestState, inputResponses: accept(email) })).error).toMatchObject({
      code: -32602,
    });
    const b = await seededAdmin("Urooj", orgs);
    expect((await call(b.token, { email }, { requestState: ask.requestState, inputResponses: accept(email) })).error).toMatchObject({ code: -32602 });

    // Another person's details under A's own state: refused by the tool.
    const other = await memberOf(a.orgId, "Warda");
    const otherEmail = await emailOf(other.userId);
    expect(refusedText(await call(a.token, { email: otherEmail }, { requestState: ask.requestState, inputResponses: accept(otherEmail) }))).toContain(
      "different action",
    );
    expect(await isMember(m.userId, a.orgId)).toBe(true);
    expect(await isMember(other.userId, a.orgId)).toBe(true);
  });
});
