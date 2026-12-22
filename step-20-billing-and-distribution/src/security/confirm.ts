import { env } from "cloudflare:workers";
import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantFrom } from "../tenant/context";

/**
 * Step 16: CONFIRMING DESTRUCTIVE ACTIONS.
 *
 * A destructive tool (remove a member, replace a policy, clear a draft,
 * overwrite the playbook, stop a report) never acts on the model's word
 * alone: the USER must type a confirmation word that the tool names. That
 * is also the defence against prompt injection: even if text planted in a
 * customer name convinces the model to call remove_member, nothing happens
 * until the person types the member's email.
 *
 * Two ways, chosen per request by what the client declared:
 *
 * 1. ELICITATION (multi round-trip, 2026-07-28). The tool answers
 *    `input_required` with one form-mode elicitation saying exactly what
 *    will happen, plus a sealed `requestState`. The client shows the form,
 *    and retries the same call with the answer and the state.
 *
 * 2. TWO CALLS (clients without elicitation). The first call returns the
 *    same summary and a sealed `confirmation_token`; the second call must
 *    send it back with `confirm_text` (the word the user typed).
 *
 * THE SEAL. Both the requestState and the confirmation_token are made by
 * the SDK's createRequestStateCodec: an HMAC-SHA256 over the payload and an
 * expiry, keyed by REQUEST_STATE_SECRET (a Wrangler secret), checked in
 * constant time. The codec only binds what we give it, so here is all of it:
 *
 *   bind(ctx)  = "<orgId>\0<userId>"     from the VERIFIED token (tenantFrom),
 *                                          never from tool input
 *   payload    = { tool, args }            the tool's name and a SHA-256 of
 *                                          its arguments (canonical JSON,
 *                                          without the confirmation fields)
 *   expiry     = 5 minutes
 *
 * So a confirmation is refused if it is missing, changed (bad MAC), expired,
 * minted for another user or company (bind), for another tool, or for other
 * arguments. The payload is signed, not encrypted: it holds only a tool
 * name and a hash, nothing secret. Forms never ask for passwords, tokens or
 * payment details: only the word to type.
 */

/** How long a confirmation stays valid. Short: it's for one decision, now. */
export const CONFIRM_TTL_SECONDS = 300;

/** The input key of the confirmation form (in inputRequests and inputResponses). */
export const CONFIRM_KEY = "confirm";

export interface ConfirmPayload {
  tool: string;
  args: string;
}

/** The two fields every destructive tool's input schema gains for the two-call fallback. */
export const confirmationFields = {
  confirmation_token: z
    .string()
    .max(2000)
    .optional()
    .describe("Only for the second call: the confirmation_token the first call returned. Never make one up."),
  confirm_text: z
    .string()
    .max(320)
    .optional()
    .describe("Only for the second call: exactly what the USER typed to confirm. Ask them; never fill it in yourself."),
};

/** What the first call of the two-call fallback returns in structuredContent. */
export const needsConfirmationSchema = z.object({
  summary: z.string().describe("What will happen. Show it to the user, word for word."),
  confirm_with: z.string().describe("What the user must type to confirm."),
  confirmation_token: z.string().describe("Send back unchanged, with confirm_text, to go ahead."),
  expires_at: z.string(),
});

const confirmForm = z.object({
  confirm_text: z.string().max(320).describe("Type the word shown above to confirm."),
});

let codec: RequestStateCodec<ConfirmPayload> | null = null;

/**
 * The codec, made on first use. Null when REQUEST_STATE_SECRET is missing or
 * too short: then every destructive tool refuses (fail closed) and the rest
 * of the server keeps working.
 */
export function confirmCodec(): RequestStateCodec<ConfirmPayload> | null {
  if (codec) return codec;
  // A Wrangler secret (`wrangler secret put REQUEST_STATE_SECRET`; .dev.vars locally), not in the generated Env type.
  const key = (env as unknown as { REQUEST_STATE_SECRET?: unknown }).REQUEST_STATE_SECRET;
  if (typeof key !== "string" || new TextEncoder().encode(key).length < 32) return null;
  codec = createRequestStateCodec<ConfirmPayload>({
    key,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    bind: (ctx) => {
      const tenant = tenantFrom(ctx.http?.authInfo);
      return `${tenant.orgId}\0${tenant.userId}`;
    },
  });
  return codec;
}

/** For McpServer's requestState.verify: the SDK refuses a bad state with -32602 before the tool runs. */
export async function verifyRequestState(state: string, ctx: ServerContext): Promise<ConfirmPayload> {
  const c = confirmCodec();
  if (!c) throw new Error("not_configured");
  return c.verify(state, ctx);
}

/** A SHA-256 of the arguments as canonical JSON (keys sorted), without the confirmation fields. */
export async function argsHash(args: Record<string, unknown>): Promise<string> {
  const { confirmation_token: _t, confirm_text: _c, ...rest } = args;
  const canonical = JSON.stringify(sortKeys(rest));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/** Did THIS request's client declare form-mode elicitation? (Per request: there are no sessions.) */
export function supportsElicitation(ctx: ServerContext): boolean {
  const capabilities = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: { form?: unknown } & Record<string, unknown> }
    | undefined;
  const elicitation = capabilities?.elicitation;
  // An empty elicitation object means form mode (the spec's default).
  return typeof elicitation === "object" && elicitation !== null && (elicitation.form !== undefined || Object.keys(elicitation).length === 0);
}

export interface ConfirmRequest {
  tool: string;
  args: Record<string, unknown>;
  /** What will happen, exactly, in one or two sentences. */
  summary: string;
  /** What the user must type (an email, the word REMOVE, ...). Compared case-insensitively, trimmed. */
  word: string;
  /** Step 20: false for a costly but reversible action (a big report), so the message doesn't say "can't be undone". */
  irreversible?: boolean;
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type ConfirmOutcome =
  | { confirmed: true }
  | { confirmed: false; result: ToolResult | ReturnType<typeof inputRequired> };

const refused = (text: string): ConfirmOutcome => ({ confirmed: false, result: { content: [{ type: "text", text }], isError: true } });

const matchesWord = (typed: string | undefined, word: string) =>
  typeof typed === "string" && typed.trim().toLowerCase() === word.trim().toLowerCase();

/**
 * Decides whether a destructive call may go ahead. Call it AFTER the
 * cheap checks (role, rate limit) and BEFORE anything is changed.
 */
export async function confirmDestructive(ctx: ServerContext, request: ConfirmRequest): Promise<ConfirmOutcome> {
  const c = confirmCodec();
  if (!c) {
    console.error("REQUEST_STATE_SECRET is missing or too short; destructive tools are refusing", { tool: request.tool });
    return refused("This action needs a confirmation, and confirmations aren't set up on this server yet. Nothing was changed. Tell your administrator.");
  }
  const payload: ConfirmPayload = { tool: request.tool, args: await argsHash(request.args) };
  const samePayload = (p: ConfirmPayload | undefined) => p?.tool === payload.tool && p.args === payload.args;
  const message =
    `${request.summary}${request.irreversible === false ? "" : " This can't be undone."} To confirm, type: ${request.word}`;

  // --- 1. Elicitation (multi round-trip) -----------------------------------
  // The SDK already ran verifyRequestState on any echoed state (bad MAC,
  // expired or another user's: -32602 before we get here), and hands us the
  // decoded payload.
  const echoed = ctx.mcpReq.requestState<ConfirmPayload>();
  if (echoed !== undefined) {
    if (typeof echoed !== "object" || !samePayload(echoed)) {
      return refused("That confirmation was for a different action or different details, so nothing was changed. Ask the user again.");
    }
    const view = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);
    const answer = acceptedContent(ctx.mcpReq.inputResponses, CONFIRM_KEY, confirmForm);
    if (view.kind !== "elicit" || answer === undefined) {
      return refused("The user didn't confirm, so nothing was changed.");
    }
    if (!matchesWord(answer.confirm_text, request.word)) {
      return refused(`The confirmation didn't match (it must be exactly: ${request.word}), so nothing was changed.`);
    }
    return { confirmed: true };
  }

  // --- 2. The two-call fallback --------------------------------------------
  const token = request.args.confirmation_token;
  if (typeof token === "string") {
    let decoded: ConfirmPayload;
    try {
      decoded = await c.verify(token, ctx);
    } catch {
      // Missing, changed, expired, or minted for another user or company: the codec doesn't say which, and neither do we.
      return refused("That confirmation_token isn't valid for you any more (it may have expired). Nothing was changed. Call the tool again without it to start over.");
    }
    if (!samePayload(decoded)) {
      return refused("That confirmation_token was for a different action or different details, so nothing was changed. Call the tool again without it to start over.");
    }
    if (!matchesWord(request.args.confirm_text as string | undefined, request.word)) {
      return refused(`confirm_text must be exactly what the user typed: ${request.word}. Nothing was changed. Ask the user to type it.`);
    }
    return { confirmed: true };
  }

  // --- First call: ask --------------------------------------------------------
  const state = await c.mint(payload, ctx);
  if (supportsElicitation(ctx)) {
    return {
      confirmed: false,
      result: inputRequired({
        inputRequests: { [CONFIRM_KEY]: inputRequired.elicit({ message, requestedSchema: confirmForm }) },
        requestState: state,
      }),
    };
  }
  const expiresAt = new Date(Date.now() + CONFIRM_TTL_SECONDS * 1000).toISOString();
  return {
    confirmed: false,
    result: {
      content: [
        {
          type: "text",
          text:
            `NOT DONE YET. ${message}\n` +
            `Show the user exactly this, and ask them to type "${request.word}". Then call ${request.tool} again with the same arguments, ` +
            "confirmation_token from this result, and confirm_text set to what THEY typed. Don't type it for them.",
        },
      ],
      structuredContent: {
        needs_confirmation: { summary: request.summary, confirm_with: request.word, confirmation_token: state, expires_at: expiresAt },
      },
    },
  };
}

/** A destructive tool's output schema: its normal result, or (two-call fallback) needs_confirmation. */
export function withConfirmation<T extends z.ZodObject>(schema: T) {
  return schema.partial().extend({ needs_confirmation: needsConfirmationSchema.optional() });
}


/** Step 20: did THIS request's client declare URL-mode elicitation (for opening Stripe Checkout)? */
export function supportsUrlElicitation(ctx: ServerContext): boolean {
  const capabilities = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY] as
    | { elicitation?: { url?: unknown } }
    | undefined;
  return typeof capabilities?.elicitation?.url === "object" && capabilities.elicitation.url !== null;
}

// ---------------------------------------------------------------------------
// Step 20: SEALED UPGRADE LINKS.
//
// An upgrade link opens Stripe OUTSIDE the chat, in the browser, where there
// is no MCP token. So the link itself carries who asked: the company, the
// user and the plan, with an expiry, HMAC-sealed with REQUEST_STATE_SECRET
// (a different purpose label from confirmations, so one can never pass for
// the other). Opening it re-checks in D1 that the user is STILL an admin of
// that company before any Checkout session is created (src/billing/checkout.ts).
// It holds no secret and no card details: only ids, a plan and a time.

export const UPGRADE_LINK_TTL_SECONDS = 15 * 60;
const LINK_PURPOSE = "stockroom-upgrade-link\0";

export interface UpgradeLink {
  orgId: string;
  userId: string;
  plan: "team" | "business";
  /** Expiry, in seconds since 1970. */
  exp: number;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function linkKey(): Promise<CryptoKey | null> {
  const key = (env as unknown as { REQUEST_STATE_SECRET?: unknown }).REQUEST_STATE_SECRET;
  if (typeof key !== "string" || new TextEncoder().encode(key).length < 32) return null;
  return crypto.subtle.importKey("raw", new TextEncoder().encode(LINK_PURPOSE + key), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** A sealed token for an upgrade link, or null if the secret isn't set (then no link is offered). */
export async function sealUpgradeLink(link: Omit<UpgradeLink, "exp">, now = Date.now()): Promise<string | null> {
  const key = await linkKey();
  if (!key) return null;
  const payload: UpgradeLink = { ...link, exp: Math.floor(now / 1000) + UPGRADE_LINK_TTL_SECONDS };
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  return `${b64url(body)}.${b64url(mac)}`;
}

/** The link's contents if the seal is intact and it hasn't expired; null otherwise (never says which). */
export async function openUpgradeLink(token: string, now = Date.now()): Promise<UpgradeLink | null> {
  const key = await linkKey();
  const [body, mac] = token.split(".");
  if (!key || !body || !mac || token.length > 2000) return null;
  try {
    const bytes = fromB64url(body);
    if (!(await crypto.subtle.verify("HMAC", key, fromB64url(mac), bytes))) return null;
    const link = JSON.parse(new TextDecoder().decode(bytes)) as UpgradeLink;
    if (typeof link.exp !== "number" || link.exp < Math.floor(now / 1000)) return null;
    if (typeof link.orgId !== "string" || typeof link.userId !== "string" || (link.plan !== "team" && link.plan !== "business")) return null;
    return link;
  } catch {
    return null;
  }
}
