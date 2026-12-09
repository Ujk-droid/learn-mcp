import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The test runtime's BETTER_AUTH_URL (see vitest.config.ts).
const ORIGIN = "http://localhost:8787";
const ISSUER = `${ORIGIN}/api/auth`;

const get = (path: string) => exports.default.fetch(`${ORIGIN}${path}`);

/** Signs a new user up with email and password, returning the session cookie. */
async function signUp(email: string, name: string) {
  const response = await exports.default.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, name, password: "correct horse battery staple" }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { user: { id: string } };
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { userId: body.user.id, cookie };
}

describe("discovery documents", () => {
  it("publishes protected-resource metadata pointing at our authorization server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      const metadata = (await response.json()) as Record<string, unknown>;
      expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
      expect(metadata.authorization_servers).toEqual([ISSUER]);
    }
  });

  it("publishes authorization-server metadata with CIMD, DCR and PKCE", async () => {
    const response = await get("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(ISSUER);
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
    expect(metadata.code_challenge_methods_supported).toContain("S256");
  });

  it("disables Better Auth's core /token endpoint", async () => {
    const response = await get("/api/auth/token");
    expect(response.status).toBe(404);
  });
});

describe("companies on sign-up", () => {
  it("creates a personal company with the new user as its admin", async () => {
    const { userId } = await signUp("amna@example.com", "Amna");
    const rows = await env.DB.prepare("SELECT organizationId, role FROM member WHERE userId = ?")
      .bind(userId)
      .all<{ organizationId: string; role: string }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]!.role).toBe("admin");
  });

  it("starts the session with that company active", async () => {
    const { userId, cookie } = await signUp("bilal@example.com", "Bilal");
    const member = await env.DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
      .bind(userId)
      .first<{ organizationId: string }>();
    const session = await exports.default.fetch(`${ORIGIN}/api/auth/get-session`, { headers: { cookie } });
    const body = (await session.json()) as { session: { activeOrganizationId: string | null } };
    expect(body.session.activeOrganizationId).toBe(member!.organizationId);
  });

  it("doesn't let a user create another company through the API", async () => {
    const { cookie } = await signUp("sana@example.com", "Sana");
    const response = await exports.default.fetch(`${ORIGIN}/api/auth/organization/create`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie },
      body: JSON.stringify({ name: "Second company", slug: "second-company" }),
    });
    expect(response.status).toBe(403);
  });
});
