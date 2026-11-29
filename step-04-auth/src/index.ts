import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { auth } from "./auth";
import { mcpResourceUrl } from "./auth/options";
import { identityFrom, resolveIdentity, withIdentity } from "./identity";
import { safeNotifier } from "./notify";
import { consentPage } from "./pages/consent";
import { signInPage } from "./pages/sign-in";
import { createServer } from "./server";

// Created once per isolate, when the Worker starts. The handler holds only
// configuration (the route and the factory), never data about a request:
// for each request it calls the factory to get a fresh McpServer, built for
// that request's verified caller (read from the SDK's per-request authInfo).
//
// The factory passes in handler.notify, so tools can announce "the resource
// list changed". It only runs per request, after `handler` exists.
// Limitation: notify publishes on an in-memory bus in THIS isolate, and
// Workers won't let one request write to another request's open stream. So
// from a stateless Worker the notification rarely reaches a listening client;
// clients re-list instead. A Durable Object (step 11) fixes that.
const handler: StatelessMcpHandler = createMcpHandler(
  ({ authInfo }) => createServer(identityFrom(authInfo), notify),
  { route: "/mcp" },
);

// A failed notification is logged, never allowed to fail a create or delete.
const notify = safeNotifier(handler.notify);

const MCP_RESOURCE = mcpResourceUrl(env.BETTER_AUTH_URL);

/**
 * /mcp behind sign-in. requireMcpAuth checks the bearer token's signature
 * (against our own signing keys), issuer, audience (this server's /mcp URL)
 * and expiry. With no token or a bad one, it answers 401 with a
 * WWW-Authenticate header pointing at /.well-known/oauth-protected-resource,
 * which is how Claude and ChatGPT discover where to sign the user in.
 *
 * With a good token, we look up the caller's CURRENT role in their company
 * (resolveIdentity) and only then hand the request to the MCP handler.
 */
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const result = await resolveIdentity(claims);
    if (!result.ok) return jsonRpcError(result.status, result.message);

    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
    return handler.fetch(request, {
      authInfo: withIdentity(
        {
          token: request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
          clientId: result.identity.clientId,
          scopes,
          expiresAt: claims.exp,
          resource: new URL(MCP_RESOURCE),
        },
        result.identity,
      ),
    });
  },
  { resource: MCP_RESOURCE },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    // Better Auth: sign-in, OAuth (authorize, token, register, consent),
    // signing keys, and every discovery document a client reads after a 401:
    //   /.well-known/oauth-protected-resource[/mcp]       (RFC 9728, from mcp())
    //   /.well-known/oauth-authorization-server/api/auth  (RFC 8414)
    //   /api/auth/.well-known/openid-configuration        (OpenID Connect)
    // The plugins answer these paths themselves once the request reaches
    // Better Auth's handler, so we only route the two prefixes to it.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // The two pages Better Auth sends the browser to during sign-in.
    if (request.method === "GET" && pathname === "/sign-in") return signInPage();
    if (request.method === "GET" && pathname === "/consent") return consentPage(request);

    if (pathname === "/mcp") {
      // A browser's CORS preflight carries no token by design, and the
      // handler answers it with CORS headers only, touching no data.
      if (request.method === "OPTIONS") return handler(request, env, ctx);
      return protectedMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

// Where a client finds out how to sign in (RFC 9728), as requireMcpAuth's own 401s say.
const RESOURCE_METADATA_URL = new URL("/.well-known/oauth-protected-resource/mcp", env.BETTER_AUTH_URL).href;

/**
 * A JSON-RPC error with a matching HTTP status, for refusals before MCP runs.
 * A 401 carries the same WWW-Authenticate challenge as requireMcpAuth's, so
 * the client knows to send the user through sign-in again. A 403 doesn't:
 * signing in again wouldn't help someone who was removed from the company.
 */
function jsonRpcError(status: 401 | 403, message: string): Response {
  const headers: Record<string, string> = {};
  if (status === 401) {
    headers["www-authenticate"] = `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA_URL}"`;
  }
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status, headers });
}
