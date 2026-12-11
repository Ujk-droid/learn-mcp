import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { requireStrongSecret } from "../src/auth/secret";
import { connect, freshIp, MCP_URL, mcpRequest, newUser, ORIGIN, registerClient, type TestUser } from "./helpers";

/**
 * The security review's findings, pinned as tests (README instruction 8):
 * token validation, redirect URIs, secret handling and CORS / cross-site
 * requests. Each test names the attack it stops.
 */

const EVIL = "https://evil.example";

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  exports.default.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", host: new URL(ORIGIN).host, ...headers },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  await exports.default.fetch(`${ORIGIN}/`); // warm up module loading
}, 60_000);

describe("secret handling", () => {
  it("refuses a missing, short or placeholder secret, without echoing it", () => {
    for (const bad of [undefined, "", "short-secret", "replace-with-a-long-random-secret", "better-auth-secret-12345678901234567890"]) {
      expect(() => requireStrongSecret(bad)).toThrow(/at least 32 characters/);
    }
    try {
      requireStrongSecret("replace-with-a-long-random-secret");
    } catch (error) {
      expect(String(error)).not.toContain("replace-with");
    }
  });

  it("accepts a value like `openssl rand -base64 32` makes", () => {
    const value = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    expect(requireStrongSecret(value)).toBe(value);
  });
});

describe("token validation", () => {
  it("can't mint tokens over HTTP (signJWT is server-only)", async () => {
    const response = await post("/api/auth/sign-jwt", { payload: { sub: "x", aud: MCP_URL } });
    expect(response.status).toBe(404);
  });

  it("can't get a session JWT from Better Auth's core /token endpoint", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/api/auth/token`);
    expect(response.status).toBe(404);
  });

  it("answers a token without a company with 401 AND a sign-in challenge", async () => {
    // Correctly signed and for /mcp, but issued without an org_id.
    const { token } = await auth.api.signJWT({ body: { payload: { sub: "someone", azp: "x", aud: MCP_URL } } });
    const response = await mcpRequest(token, "tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});

describe("redirect URIs (Dynamic Client Registration fallback)", () => {
  const register = (redirect: string, extra: Record<string, unknown> = {}) =>
    post("/api/auth/oauth2/register", {
      client_name: "Probe",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      ...extra,
    }, { "cf-connecting-ip": freshIp() });

  for (const redirect of ["http://evil.example/callback", "javascript:alert(1)", "https://client.example/cb#frag"]) {
    it(`refuses to register ${redirect}`, async () => {
      expect((await register(redirect)).status).toBe(400);
    });
  }

  it("refuses a self-registered client that asks to skip the consent screen", async () => {
    expect((await register("https://client.example/callback", { skip_consent: true })).status).toBe(400);
  });

  it("never sends a code to a redirect URI the client didn't register", async () => {
    const clientId = await registerClient("Honest app");
    const user = newUser("Rida");
    await connect(user, clientId); // signed in, consent given

    const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: `${EVIL}/steal`,
      scope: "openid",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGG3sLqNs8",
      code_challenge_method: "S256",
      resource: MCP_URL,
    }).toString();
    const response = await exports.default.fetch(authorize.href, { redirect: "manual", headers: { cookie: user.cookie! } });
    expect(response.headers.get("location") ?? "").not.toContain("evil.example");
  });
});

describe("cross-site requests (CSRF and CORS)", () => {
  let user: TestUser;
  beforeAll(async () => {
    user = newUser("Sana");
    await connect(user);
  }, 60_000);

  it("refuses a sign-in posted from another website", async () => {
    const response = await post(
      "/api/auth/sign-in/email",
      { email: user.email, password: user.password },
      { origin: EVIL, "cf-connecting-ip": user.ip },
    );
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("refuses a consent decision posted from another website with the user's cookie", async () => {
    const response = await post("/api/auth/oauth2/consent", { accept: true }, { origin: EVIL, cookie: user.cookie!, "cf-connecting-ip": user.ip });
    expect(response.status).toBe(403);
  });

  it("refuses /mcp calls made by a script on another website, even with a valid token", async () => {
    const token = await connect(user);
    const response = await exports.default.fetch(MCP_URL, {
      method: "POST",
      headers: {
        host: new URL(ORIGIN).host,
        origin: EVIL,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(403);
  });
});

describe("consent page", () => {
  /** Starts an authorization for an already-connected user; returns the /consent URL. */
  async function consentUrlFor(user: TestUser, clientId: string): Promise<URL> {
    const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "openid profile",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGG3sLqNs8",
      code_challenge_method: "S256",
      resource: MCP_URL,
      prompt: "consent",
    }).toString();
    const redirect = await exports.default.fetch(authorize.href, { redirect: "manual", headers: { cookie: user.cookie! } });
    const url = new URL(redirect.headers.get("location")!, ORIGIN);
    expect(url.pathname).toBe("/consent");
    return url;
  }

  it("warns that a self-registered app's name is unchecked, and shows where it returns to", async () => {
    const clientId = await registerClient("Claude"); // anyone can pick this name
    const user = newUser("Taha");
    await connect(user, clientId);

    const page = await exports.default.fetch((await consentUrlFor(user, clientId)).href, { headers: { cookie: user.cookie! } });
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain("registered itself");
    expect(html).toContain("go back to <strong>client.example</strong>");
  });

  it("refuses a signed consent link that had a parameter added to it", async () => {
    const clientId = await registerClient();
    const user = newUser("Umer");
    await connect(user, clientId);

    const url = await consentUrlFor(user, clientId);
    url.searchParams.append("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
    const page = await exports.default.fetch(url.href, { headers: { cookie: user.cookie! } });
    expect(page.status).toBe(400);
  });
});
