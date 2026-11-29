import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { callOk, callRefused, claimsOf, connect, newUser, ORIGIN, rpc, rpcOk, type TestUser } from "./helpers";

/**
 * Cross-user and cross-company isolation, through real tokens:
 *
 * - Amna: admin of her own company, owns a note.
 * - Bilal: a separate user in a separate company.
 * - Chen: a MEMBER of Amna's company (same tenant, different user).
 *
 * Each must see only their own notes, and only an admin may list members.
 */

type Note = { id: string; title: string };

let amna: TestUser, bilal: TestUser, chen: TestUser;
let amnaToken: string, bilalToken: string, chenToken: string;
let amnaNote: Note;

async function orgOf(token: string) {
  return claimsOf(token).org_id as string;
}

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`); // warm up module loading

  amna = newUser("Amna");
  bilal = newUser("Bilal");
  chen = newUser("Chen");
  amnaToken = await connect(amna);
  bilalToken = await connect(bilal);

  // Chen signs up (getting his own personal company), then Amna's company
  // adds him as a member, and he switches his session to it before
  // connecting, so his token carries Amna's company.
  await connect(chen);
  const amnaOrg = await orgOf(amnaToken);
  await auth.api.addMember({ body: { userId: chen.userId!, organizationId: amnaOrg, role: "member" } });
  const switched = await exports.default.fetch(`${ORIGIN}/api/auth/organization/set-active`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, cookie: chen.cookie!, "cf-connecting-ip": chen.ip },
    body: JSON.stringify({ organizationId: amnaOrg }),
  });
  expect(switched.status, await switched.clone().text()).toBe(200);
  chenToken = await connect(chen);
  expect(await orgOf(chenToken)).toBe(amnaOrg);

  amnaNote = (await callOk(amnaToken, "create_note", { title: "Amna's private note", body: "Discount for Lahore Mart: 7%." }))
    .structuredContent as Note;
}, 120_000);

describe("notes are per user", () => {
  for (const [who, token] of [
    ["another company's user", () => bilalToken],
    ["another user in the same company", () => chenToken],
  ] as const) {
    describe(`as ${who}`, () => {
      it("can't get the note by id", async () => {
        const message = await callRefused(token(), "get_note", { id: amnaNote.id });
        expect(message).toContain("No note");
      });

      it("doesn't see it in list_notes", async () => {
        const { structuredContent } = await callOk(token(), "list_notes", { limit: 50 });
        const ids = (structuredContent as { notes: Note[] }).notes.map((n) => n.id);
        expect(ids).not.toContain(amnaNote.id);
      });

      it("can't read it as a resource, or see it in resources/list", async () => {
        const uri = `note://${amnaNote.id}`;
        const { resources } = await rpcOk<{ resources: { uri: string }[] }>(token(), "resources/list");
        expect(resources.map((r) => r.uri)).not.toContain(uri);

        const reply = await rpc(token(), "resources/read", { uri });
        expect(reply.error).toBeDefined(); // "resource not found", same as a missing note
        expect(reply.result).toBeUndefined();
      });

      it("can't delete it", async () => {
        const message = await callRefused(token(), "delete_note", { id: amnaNote.id });
        expect(message).toContain("nothing was deleted");
      });
    });
  }

  it("leaves the owner's note untouched after all those attempts", async () => {
    const { structuredContent } = await callOk(amnaToken, "get_note", { id: amnaNote.id });
    expect(structuredContent).toMatchObject({ id: amnaNote.id, title: "Amna's private note" });
  });

  it("stores the note under the company and user prefix", async () => {
    const key = `org:${await orgOf(amnaToken)}:user:${amna.userId}:note:${amnaNote.id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });

  it("marks the caller-dependent resource list as private (no shared caching)", async () => {
    const result = await rpcOk<{ cacheScope?: string }>(amnaToken, "resources/list");
    expect(result.cacheScope).toBe("private");
  });
});

describe("list_company_members is admin-only", () => {
  it("lists the admin's own company, and nobody else's", async () => {
    const { structuredContent } = await callOk(amnaToken, "list_company_members");
    const members = (structuredContent as { members: { email: string; role: string }[] }).members;
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: amna.email, role: "admin" }),
        expect.objectContaining({ email: chen.email, role: "member" }),
      ]),
    );
    expect(members.map((m) => m.email)).not.toContain(bilal.email);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const message = await callRefused(chenToken, "list_company_members");
    expect(message).toContain("Forbidden");
    expect(message).toContain('"member"');
  });

  it("applies a demotion on the very next call, with the same token", async () => {
    const solo = newUser("Dua");
    const token = await connect(solo);
    await callOk(token, "list_company_members"); // admin of her personal company

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(solo.userId!).run();
    const message = await callRefused(token, "list_company_members");
    expect(message).toContain("Forbidden");
  });
});
