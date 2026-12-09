import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { callOk, claimsOf, connect, MCP_URL, mcpRequest, newUser, ORIGIN, registerClient } from "./helpers";

describe("/mcp requires a valid token", () => {
  // The first request loads the Worker's modules, which can take a while.
  beforeAll(async () => {
    await exports.default.fetch(`${ORIGIN}/`);
  }, 60_000);

  it("answers 401 with discovery info when there is no token", async () => {
    const response = await mcpRequest(undefined, "tools/list");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    // Points the client at the protected-resource metadata (RFC 9728).
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("answers 401 for a token that isn't a real one", async () => {
    const response = await mcpRequest("not-a-real-token", "tools/list");
    expect(response.status).toBe(401);
  });

  it("answers 401 for a token signed by us but for another audience", async () => {
    // Same signing keys, same issuer, but minted for some other server.
    const { token } = await auth.api.signJWT({
      body: { payload: { sub: "someone", org_id: "some-org", azp: "x", aud: "https://other.example/mcp" } },
    });
    const response = await mcpRequest(token, "tools/list");
    expect(response.status).toBe(401);
  });

  it("lets a signed-in user in, with the company in the token", async () => {
    const user = newUser("Hina");
    const token = await connect(user);

    const claims = claimsOf(token);
    // Bound to /mcp. (Better Auth adds its userinfo endpoint as a second
    // audience because the openid scope was granted.)
    expect(claims.aud).toContain(MCP_URL);
    const member = await env.DB.prepare("SELECT organizationId, role FROM member WHERE userId = ?")
      .bind(claims.sub as string)
      .first<{ organizationId: string; role: string }>();
    expect(claims.org_id).toBe(member!.organizationId);

    const response = await mcpRequest(token, "tools/list");
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
    expect(result.tools.map((t) => t.name)).toContain("list_company_members");
  });

  it("refuses a removed member on their next call, even with a valid token", async () => {
    const user = newUser("Omar");
    const token = await connect(user);
    await callOk(token, "list_company_members");

    await env.DB.prepare("DELETE FROM member WHERE userId = ?").bind(user.userId!).run();

    const response = await mcpRequest(token, "tools/call", { name: "list_company_members", arguments: {} });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toContain("no longer a member");
  });
});

describe("sign-in and consent pages", () => {
  it("serves the sign-in page with safe headers", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/sign-in`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await response.text()).toContain("Sign in to Stockroom");
  });

  it("refuses a consent page without a signed request", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/consent?client_id=x&scope=openid`);
    expect(response.status).toBe(400);
  });

  it("shows the app, user and company, escaping the app's chosen name", async () => {
    const clientId = await registerClient('<img src=x onerror="alert(1)">');
    const user = newUser("Zara");
    await connect(user, clientId); // signs Zara up and leaves her with a session

    // Start a second authorization with her session: it stops at /consent.
    const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "openid profile email offline_access",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGG3sLqNs8",
      code_challenge_method: "S256",
      resource: MCP_URL,
      prompt: "consent",
    }).toString();
    const redirect = await exports.default.fetch(authorize.href, { redirect: "manual", headers: { cookie: user.cookie! } });
    const consentUrl = new URL(redirect.headers.get("location")!, ORIGIN);
    expect(consentUrl.pathname).toBe("/consent");

    const page = await exports.default.fetch(consentUrl.href, { headers: { cookie: user.cookie! } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(user.email);
    expect(html).toContain("Zara&#39;s company");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).not.toContain('<img src=x onerror="alert(1)">');
  });
});
