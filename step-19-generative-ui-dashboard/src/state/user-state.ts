import { DurableObject, env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";

/**
 * Step 11: UserState, ONE Durable Object per signed-in user in one company.
 *
 * The /mcp handler stays stateless (createMcpHandler builds a fresh server
 * for every request). State that must survive between tool calls, and be
 * exact, lives here instead:
 *   - the user's DRAFT ORDER, built over several messages;
 *   - the timestamps of their recent WRITE calls, for the rate limit.
 *
 * Why a Durable Object: every request for one name reaches the same object,
 * and the object handles them one at a time, so two simultaneous calls can't
 * both read a stale count (Workers KV can be a minute out of date, and a
 * module-level variable lives in just one of many copies of the Worker).
 *
 * This is NOT the old McpAgent pattern of one object per MCP session: the
 * name comes from the verified company and user (userState below), so it is
 * the same object from Claude, ChatGPT or a reconnect. And it is not a
 * business database: orders go to Neon (submit_draft), this holds only a
 * small draft and a counter.
 */

/** At most this many write-tool calls per user... */
export const WRITE_LIMIT = 20;
/** ...in any sliding window of this length (ms). */
export const WRITE_WINDOW_MS = 60_000;
/** A draft nobody touches for this long is cleared by the alarm (ms). */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** The most different products one draft (and one order) may hold, as in create_order. */
export const MAX_DRAFT_ITEMS = 25;

export interface DraftItem {
  product: string;
  quantity: number;
}

export interface Draft {
  /** Stored with the order in Neon (orders.draft_id), so a retried submit never creates a second order. */
  draftId: string;
  /** Goes up on every change, so submit clears the draft only if nobody changed it meanwhile. */
  version: number;
  customer_email?: string;
  order_ref?: string;
  items: DraftItem[];
  updatedAt: number;
}

export interface DraftChange {
  customer_email?: string;
  order_ref?: string;
  items?: DraftItem[];
}

export type WriteCheck = { ok: true; remaining: number } | { ok: false; retryAfterSeconds: number; retryAt: number };
export type AddResult = { ok: true; draft: Draft } | { ok: false; message: string };

const DRAFT = "draft";
const WRITES = "writes";

export class UserState extends DurableObject<Env> {
  /**
   * Counts one write call at `now`, or refuses it if WRITE_LIMIT calls
   * already happened in the last WRITE_WINDOW_MS.
   *
   * Exact, even for simultaneous calls: the object takes them one at a time,
   * and Durable Object storage holds back other requests while this one
   * reads and writes (input gates), so no two calls see the same count.
   * `now` comes from the Worker's clock (never from tool input), which also
   * lets tests step through the window without waiting a minute.
   */
  async checkWrite(now: number): Promise<WriteCheck> {
    const recent = ((await this.ctx.storage.get<number[]>(WRITES)) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // The oldest call in the window leaves it first; that is when one more fits.
      const retryAt = recent[0]! + WRITE_WINDOW_MS;
      await this.ctx.storage.put(WRITES, recent);
      return { ok: false, retryAt, retryAfterSeconds: Math.max(1, Math.ceil((retryAt - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put(WRITES, recent);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>(DRAFT)) ?? null;
  }

  /**
   * Sets the customer and reference (replacing earlier ones) and ADDS the
   * items: a product already in the draft gets the extra quantity. The
   * products are checked against the catalog at submit time, in Neon.
   */
  async addToDraft(change: DraftChange, now: number): Promise<AddResult> {
    const current = await this.getDraft();
    const draft: Draft = current ?? { draftId: crypto.randomUUID(), version: 0, items: [], updatedAt: now };
    const items = draft.items.map((i) => ({ ...i }));
    for (const add of change.items ?? []) {
      const line = items.find((i) => i.product === add.product);
      if (line) line.quantity += add.quantity;
      else items.push({ ...add });
    }
    if (items.length > MAX_DRAFT_ITEMS) {
      return { ok: false, message: `A draft holds at most ${MAX_DRAFT_ITEMS} different products; it has ${draft.items.length}. Nothing was added.` };
    }
    if (items.some((i) => i.quantity > 10_000)) {
      return { ok: false, message: "A line can't go above 10,000 units. Nothing was added." };
    }
    const next: Draft = {
      ...draft,
      ...(change.customer_email !== undefined ? { customer_email: change.customer_email } : {}),
      ...(change.order_ref !== undefined ? { order_ref: change.order_ref } : {}),
      items,
      version: draft.version + 1,
      updatedAt: now,
    };
    await this.ctx.storage.put(DRAFT, next);
    // One alarm per object: setting it again moves it, so it always fires a
    // full day after the LAST change.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: next };
  }

  /**
   * Clears the draft. With `onlyIf` (submit_draft), only when it is still
   * that exact draft and version: items added while the order was being
   * saved are kept, never silently thrown away. Returns whether it cleared.
   */
  async clearDraft(onlyIf?: { draftId: string; version: number }): Promise<boolean> {
    const draft = await this.getDraft();
    if (!draft) return false;
    if (onlyIf && (draft.draftId !== onlyIf.draftId || draft.version !== onlyIf.version)) return false;
    await this.ctx.storage.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return true;
  }

  /**
   * Runs when the alarm fires, even if no request ever comes again. Clears a
   * draft left untouched for DRAFT_TTL_MS. If nothing else is stored (no
   * write calls in the last minute), deletes everything, so an idle user's
   * object leaves no storage behind.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const draft = await this.getDraft();
    if (draft && now - draft.updatedAt < DRAFT_TTL_MS) {
      // Changed since this alarm was set (it should have moved, but be safe).
      await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_TTL_MS);
      return;
    }
    await this.ctx.storage.delete(DRAFT);
    const recent = ((await this.ctx.storage.get<number[]>(WRITES)) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length === 0) await this.ctx.storage.deleteAll();
  }
}

/**
 * The signed-in user's own UserState: the ONLY way code reaches one.
 *
 * The name is org:<orgId>:user:<userId>, built by the step 07 helper from
 * the VERIFIED tenant context, never from tool input, so the model can't
 * reach another user's draft. The same user in two companies gets two
 * objects (the company is part of the name).
 */
export function userState(tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}
