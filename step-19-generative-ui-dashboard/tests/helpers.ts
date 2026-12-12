import { exports } from "cloudflare:workers";
import { expect } from "vitest";

/**
 * Test helpers that go through the REAL sign-in, exactly as Claude or ChatGPT
 * would: register a client, start an authorization request with PKCE, sign
 * in (or up) on our page's endpoint, approve on the consent endpoint, and
 * swap the code for an access token. No token is ever faked.
 */

export const ORIGIN = "http://localhost:8787"; // the test runtime's BETTER_AUTH_URL
export const MCP_URL = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://client.example/callback";
const PROTOCOL_VERSION = "2026-07-28";

export interface TestUser {
  /** Cloudflare sets cf-connecting-ip in production; Better Auth rate-limits sign-ins by it. */
  ip: string;
  email: string;
  name: string;
  password: string;
  /** Session cookie, once the user has signed in. */
  cookie?: string;
  /** Set after the first connect. */
  userId?: string;
}

let nextIp = 0;
/**
 * A distinct documentation-range IP per call, so Better Auth's per-IP rate
 * limits (sign-in, client registration) don't trip across the whole suite.
 */
export function freshIp(): string {
  nextIp += 1;
  return `198.51.${Math.floor(nextIp / 250)}.${(nextIp % 250) + 1}`;
}

/** A brand-new user (not yet signed up). Unique per call. */
export function newUser(name: string): TestUser {
  const ip = freshIp();
  return {
    name,
    ip,
    email: `${name.toLowerCase()}.${Date.now()}.${nextIp}@example.com`,
    password: "correct horse battery staple",
  };
}

/**
 * Sends a request to the Worker. Adds the Host header a real client always
 * sends (the MCP handler rejects localhost requests without one, as DNS-
 * rebinding protection) and never follows redirects, so tests see each step.
 */
function send(path: string, init: RequestInit = {}, ip?: string) {
  const headers = new Headers(init.headers);
  headers.set("host", new URL(ORIGIN).host);
  if (ip) headers.set("cf-connecting-ip", ip);
  return exports.default.fetch(path.startsWith("http") ? path : `${ORIGIN}${path}`, { redirect: "manual", ...init, headers });
}

const base64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Registers an MCP client through Dynamic Client Registration. */
export async function registerClient(name = "Test MCP client"): Promise<string> {
  const response = await send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  }, freshIp());
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

let sharedClient: Promise<string> | undefined;
const defaultClient = () => (sharedClient ??= registerClient());

/** Pulls the session cookie(s) out of a response. */
function cookieFrom(response: Response): string | undefined {
  const cookies = response.headers.getSetCookie().map((c) => c.split(";")[0]!);
  return cookies.length ? cookies.join("; ") : undefined;
}

/** Follows one JSON `{ url }` step answered by Better Auth. */
async function nextUrlFrom(response: Response): Promise<string> {
  const text = await response.text();
  expect(response.ok, text).toBe(true);
  const { url } = JSON.parse(text) as { url?: string };
  expect(url, text).toBeTypeOf("string");
  return new URL(url!, ORIGIN).href;
}

/**
 * Connects `user` as an MCP client would and returns an access token for /mcp.
 * Signs the user up the first time, and reuses their session cookie after.
 */
/** Step 16: the scopes a real client asks for (the tool scopes included). */
export const ALL_SCOPES = "openid profile email offline_access stockroom:read stockroom:write";

export async function connect(user: TestUser, clientId?: string, scope: string = ALL_SCOPES): Promise<string> {
  const client = clientId ?? (await defaultClient());
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const state = crypto.randomUUID();

  const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: client,
    redirect_uri: REDIRECT_URI,
    // Step 16: the tool scopes too (src/security/guard.ts).
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP_URL,
  })) {
    authorize.searchParams.set(key, value);
  }

  let response = await send(authorize.href, { headers: user.cookie ? { cookie: user.cookie } : {} }, user.ip);
  let next = response.headers.get("location");
  expect(response.status, await response.clone().text()).toBe(302);
  next = new URL(next!, ORIGIN).href;

  for (let hop = 0; hop < 5 && !next.startsWith(REDIRECT_URI); hop++) {
    const url = new URL(next);
    const oauthQuery = url.search.slice(1);

    if (url.pathname === "/sign-in") {
      const signUp = user.userId === undefined && user.cookie === undefined;
      response = await send(signUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email: user.email, password: user.password, ...(signUp ? { name: user.name } : {}), oauth_query: oauthQuery }),
      }, user.ip);
      user.cookie = cookieFrom(response) ?? user.cookie;
      next = await nextUrlFrom(response);
    } else if (url.pathname === "/consent") {
      response = await send("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie: user.cookie ?? "" },
        body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
      }, user.ip);
      next = await nextUrlFrom(response);
    } else {
      throw new Error(`Unexpected step in the sign-in flow: ${next}`);
    }
  }

  const callback = new URL(next);
  expect(callback.searchParams.get("state")).toBe(state);
  const code = callback.searchParams.get("code");
  expect(code, next).toBeTruthy();

  response = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: client,
      code_verifier: verifier,
      resource: MCP_URL,
    }),
  }, user.ip);
  const tokenText = await response.text();
  expect(response.status, tokenText).toBe(200);
  const { access_token } = JSON.parse(tokenText) as { access_token: string };
  user.userId = claimsOf(access_token).sub as string;
  return access_token;
}

/** Reads a JWT's claims WITHOUT checking it (fine for tests; /mcp checks it). */
export function claimsOf(token: string): Record<string, unknown> {
  const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// MCP over Streamable HTTP, 2026-07-28 style, with a bearer token.

export type RpcReply<T> = { id: number; result?: T; error?: { code: number; message: string } };
export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

/** Sends one JSON-RPC request to /mcp and returns the raw Response. */
export function mcpRequest(
  token: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
  // Step 14: declare client capabilities on this request (e.g. the Tasks extension).
  clientCapabilities: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  // Mcp-Name mirrors params.name (tools, prompts), params.uri (resources)
  // or params.taskId (tasks/get, tasks/update, tasks/cancel: the Tasks spec says so).
  const name = params.name ?? params.uri ?? params.taskId;
  if (typeof name === "string") headers["mcp-name"] = name;
  if (token) headers.authorization = `Bearer ${token}`;

  return send(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        // No handshake: every request carries its version and capabilities.
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
}

/** Step 14: the client capabilities of a client that supports the Tasks extension. */
export const WITH_TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };

/** Sends a JSON-RPC request as a client that declares the Tasks extension, and expects HTTP 200. */
export async function taskRpc<T>(token: string, method: string, params: Record<string, unknown> = {}, capabilities: Record<string, unknown> = WITH_TASKS) {
  const response = await mcpRequest(token, method, params, 1, capabilities);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as RpcReply<T>;
}

/** Sends a JSON-RPC request and expects HTTP 200. */
export async function rpc<T>(token: string, method: string, params: Record<string, unknown> = {}, id = 1): Promise<RpcReply<T>> {
  const response = await mcpRequest(token, method, params, id);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as RpcReply<T>;
}

export async function rpcOk<T>(token: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const reply = await rpc<T>(token, method, params);
  expect(reply.error).toBeUndefined();
  return reply.result!;
}

export const callTool = (token: string, name: string, args: Record<string, unknown>, id = 1) =>
  rpc<ToolResult>(token, "tools/call", { name, arguments: args }, id);

/**
 * Step 16: calls a tool and, if it asks for a confirmation (the two-call
 * fallback: structuredContent.needs_confirmation), confirms AS THE USER
 * would: sends the token back with the word typed. The earlier steps' tests
 * use this through callOk and callRefused, so they keep testing what they
 * tested; tests/confirmations.test.ts checks the confirmation itself.
 */
export async function callConfirming(token: string, name: string, args: Record<string, unknown>, id = 1) {
  const first = await callTool(token, name, args, id);
  const ask = first.result?.structuredContent?.needs_confirmation as { confirmation_token: string; confirm_with: string } | undefined;
  if (!ask) return first;
  return callTool(token, name, { ...args, confirmation_token: ask.confirmation_token, confirm_text: ask.confirm_with }, id);
}

/** Calls a tool and expects a successful (non-error) result. */
export async function callOk(token: string, name: string, args: Record<string, unknown> = {}) {
  const reply = await callConfirming(token, name, args);
  expect(reply.error).toBeUndefined();
  expect(reply.result?.isError, reply.result?.content[0]?.text).toBeFalsy();
  return reply.result!;
}

/** Calls a tool and expects it to be refused, by a tool error or a JSON-RPC error. Returns the message. */
export async function callRefused(token: string, name: string, args: Record<string, unknown> = {}) {
  const reply = await callConfirming(token, name, args);
  const refused = reply.error !== undefined || reply.result?.isError === true;
  expect(refused).toBe(true);
  return reply.error?.message ?? reply.result!.content[0]!.text;
}
