import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, MAX_DRAFT_ITEMS, userState, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant/keys";
import { callOk, callRefused, connect, newUser, ORIGIN, rpcOk } from "./helpers";

/**
 * Step 11: the UserState Durable Object, without Neon. Every test uses its
 * OWN object (its own user, or its own name), so one test's drafts and
 * write counts never leak into another's.
 */

let next = 0;
/** A fresh, never-used object for one test. */
const fresh = (orgId = `org-test-${++next}`, userId = `user-${next}`) => userState({ orgId, userId });

describe("the rate limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 25 truly simultaneous writes through`, async () => {
    const state = fresh();
    const now = Date.now();
    const results = await Promise.all(Array.from({ length: 25 }, () => state.checkWrite(now)));
    const allowed = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    expect(allowed).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(25 - WRITE_LIMIT);
    for (const r of refused) {
      if (r.ok) continue;
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(WRITE_WINDOW_MS / 1000);
    }
  });

  it("is a sliding window: a slot frees up exactly when the oldest write leaves it", async () => {
    const state = fresh();
    const start = Date.now();
    // One write at the start, the other 19 thirty seconds later.
    expect((await state.checkWrite(start)).ok).toBe(true);
    for (let i = 1; i < WRITE_LIMIT; i++) expect((await state.checkWrite(start + 30_000)).ok).toBe(true);

    const refused = await state.checkWrite(start + 30_000);
    expect(refused).toMatchObject({ ok: false, retryAfterSeconds: 30, retryAt: start + WRITE_WINDOW_MS });
    expect((await state.checkWrite(start + WRITE_WINDOW_MS - 1)).ok).toBe(false);
    // The first write has left the window: exactly one more fits.
    expect(await state.checkWrite(start + WRITE_WINDOW_MS + 1)).toEqual({ ok: true, remaining: 0 });
    expect((await state.checkWrite(start + WRITE_WINDOW_MS + 2)).ok).toBe(false);
  });
});

describe("the draft", () => {
  it("adds quantities to a product already in the draft, and replaces the customer", async () => {
    const state = fresh();
    const now = Date.now();
    await state.addToDraft({ customer_email: "a@example.com", items: [{ product: "Green Tea 100 bags", quantity: 10 }] }, now);
    const result = await state.addToDraft(
      { customer_email: "b@example.com", items: [{ product: "Green Tea 100 bags", quantity: 5 }, { product: "Oat Biscuits 300g", quantity: 2 }] },
      now + 1,
    );
    expect(result.ok).toBe(true);
    const draft = (await state.getDraft())!;
    expect(draft.customer_email).toBe("b@example.com");
    expect(draft.items).toEqual([
      { product: "Green Tea 100 bags", quantity: 15 },
      { product: "Oat Biscuits 300g", quantity: 2 },
    ]);
    expect(draft.version).toBe(2);
    expect(draft.draftId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it(`refuses more than ${MAX_DRAFT_ITEMS} different products, and changes nothing`, async () => {
    const state = fresh();
    const items = Array.from({ length: MAX_DRAFT_ITEMS }, (_, i) => ({ product: `Product ${i}`, quantity: 1 }));
    expect((await state.addToDraft({ items }, Date.now())).ok).toBe(true);
    const more = await state.addToDraft({ items: [{ product: "One too many", quantity: 1 }] }, Date.now());
    expect(more.ok).toBe(false);
    expect((await state.getDraft())!.items).toHaveLength(MAX_DRAFT_ITEMS);
  });

  it("clears only the exact draft version it was asked to (as submit_draft does)", async () => {
    const state = fresh();
    const first = await state.addToDraft({ items: [{ product: "Green Tea 100 bags", quantity: 1 }] }, Date.now());
    if (!first.ok) throw new Error("add failed");
    // Someone adds more while the order is being saved...
    await state.addToDraft({ items: [{ product: "Oat Biscuits 300g", quantity: 1 }] }, Date.now());
    // ...so clearing the version that was submitted keeps the newer draft.
    expect(await state.clearDraft({ draftId: first.draft.draftId, version: first.draft.version })).toBe(false);
    expect((await state.getDraft())!.items).toHaveLength(2);
    expect(await state.clearDraft()).toBe(true);
    expect(await state.getDraft()).toBeNull();
  });
});

describe("the alarm", () => {
  it("is set a day after the last change, and keeps a draft that is still fresh", async () => {
    const state = fresh();
    const now = Date.now();
    await state.addToDraft({ items: [{ product: "Green Tea 100 bags", quantity: 1 }] }, now);
    const alarm = await runInDurableObject(state, (_instance, ctx) => ctx.storage.getAlarm());
    expect(alarm).toBe(now + DRAFT_TTL_MS);

    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect(await state.getDraft()).not.toBeNull();
  });

  it("clears a draft left untouched for 24 hours, and leaves no storage behind", async () => {
    const state = fresh();
    await state.addToDraft({ items: [{ product: "Green Tea 100 bags", quantity: 1 }] }, Date.now());
    // Make the draft a day and a minute old (as if no one had touched it since).
    await runInDurableObject(state, async (_instance, ctx) => {
      const draft = (await ctx.storage.get<Draft>("draft"))!;
      await ctx.storage.put("draft", { ...draft, updatedAt: Date.now() - DRAFT_TTL_MS - 60_000 });
    });

    expect(await runDurableObjectAlarm(state)).toBe(true);
    expect(await state.getDraft()).toBeNull();
    const keys = await runInDurableObject(state, async (_instance, ctx) => [...(await ctx.storage.list()).keys()]);
    expect(keys).toEqual([]);
  });

  it("is deleted when the draft is cleared", async () => {
    const state = fresh();
    await state.addToDraft({ items: [{ product: "Green Tea 100 bags", quantity: 1 }] }, Date.now());
    await state.clearDraft();
    expect(await runInDurableObject(state, (_instance, ctx) => ctx.storage.getAlarm())).toBeNull();
  });
});

describe("tenant isolation of the objects", () => {
  it("names each object from the company AND the user", () => {
    expect(tenantObjectName({ orgId: "org-a", userId: "u1" })).toBe("org:org-a:user:u1");
    expect(tenantObjectName({ orgId: "org-b", userId: "u1" })).not.toBe(tenantObjectName({ orgId: "org-a", userId: "u1" }));
    // A ':' could forge another company's name, so it is refused.
    expect(() => tenantObjectName({ orgId: "org-a", userId: "x:org:org-b" })).toThrow();
  });

  it("the same user id in two companies never shares an object", async () => {
    const userId = `same-user-${++next}`;
    const inA = userState({ orgId: `org-a-${next}`, userId });
    const inB = userState({ orgId: `org-b-${next}`, userId });
    await inA.addToDraft({ customer_email: "a@example.com", items: [{ product: "Only in A", quantity: 3 }] }, Date.now());

    expect(await inB.getDraft()).toBeNull();
    expect(env.USER_STATE.idFromName(tenantObjectName({ orgId: `org-a-${next}`, userId })).toString()).not.toBe(
      env.USER_STATE.idFromName(tenantObjectName({ orgId: `org-b-${next}`, userId })).toString(),
    );
    // Their write counts are separate too.
    for (let i = 0; i < WRITE_LIMIT; i++) await inA.checkWrite(Date.now());
    expect((await inA.checkWrite(Date.now())).ok).toBe(false);
    expect((await inB.checkWrite(Date.now())).ok).toBe(true);
  });
});

describe("the draft tools on /mcp (no database needed)", () => {
  beforeAll(async () => {
    await exports.default.fetch(`${ORIGIN}/`);
  });

  it("lists the four draft tools with the right annotations", async () => {
    const token = await connect(newUser("Ayesha"));
    const { tools } = await rpcOk<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>(token, "tools/list");
    const annotations = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(annotations("add_to_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(annotations("view_draft")).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    expect(annotations("clear_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(annotations("submit_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  }, 60_000);

  it("builds a draft over several calls, shows it, and clears it", async () => {
    const token = await connect(newUser("Bilal"));
    await callOk(token, "add_to_draft", { customer_email: "orders@harborlane.example.com", items: [{ product: "Green Tea 100 bags", quantity: 4 }] });
    await callOk(token, "add_to_draft", { items: [{ product: "Green Tea 100 bags", quantity: 6 }] });
    const viewed = await callOk(token, "view_draft");
    expect(viewed.structuredContent).toMatchObject({
      customer_email: "orders@harborlane.example.com",
      items: [{ product: "Green Tea 100 bags", quantity: 10 }],
    });
    expect((await callOk(token, "clear_draft")).structuredContent).toEqual({ cleared: true });
    expect((await callOk(token, "view_draft")).structuredContent).toMatchObject({ items: [], customer_email: null });
  }, 60_000);

  it("refuses an empty change and a submit with nothing in the draft", async () => {
    const token = await connect(newUser("Chanda"));
    await callRefused(token, "add_to_draft", {});
    await callRefused(token, "add_to_draft", { org_id: "someone-else" });
    expect(await callRefused(token, "submit_draft")).toContain("no products");
  }, 60_000);

  it(`refuses the ${WRITE_LIMIT + 1}th write in a minute with a clear, recoverable error`, async () => {
    const token = await connect(newUser("Danish"));
    for (let i = 0; i < WRITE_LIMIT; i++) {
      await callOk(token, "add_to_draft", { items: [{ product: "Green Tea 100 bags", quantity: 1 }] });
    }
    const message = await callRefused(token, "add_to_draft", { items: [{ product: "Green Tea 100 bags", quantity: 1 }] });
    expect(message).toMatch(/^Rate limit reached: at most 20 write actions per 60 seconds/);
    expect(message).toMatch(/Try again in \d+ second\(s\)/);
    expect(message).toContain("Nothing was changed");
    // The refused call changed nothing, and reads still work.
    expect((await callOk(token, "view_draft")).structuredContent).toMatchObject({ items: [{ quantity: WRITE_LIMIT }] });
  }, 120_000);
});
