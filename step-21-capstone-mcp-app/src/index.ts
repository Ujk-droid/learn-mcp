import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { auth } from "./auth";
import { mcpResourceUrl } from "./auth/options";
import { resolveTenant, tenantFrom, withTenant } from "./tenant/context";
import { consentPage } from "./pages/consent";
import { invitePage } from "./pages/invite";
import { signInPage } from "./pages/sign-in";
import { createServer } from "./server";
import { checkoutCancelled, checkoutDone, handleCheckoutLink } from "./billing/checkout";
import { handleStripeWebhook } from "./billing/webhook";

// Step 20 (reused): one Durable Object per company, counting tool usage against the plan.
export { CompanyUsage } from "./billing/usage";

// Created once per isolate. The handler holds only configuration (route + factory),
// never request data: each request gets a fresh McpServer for that verified caller.
const handler: StatelessMcpHandler = createMcpHandler(
  ({ authInfo }) => createServer(tenantFrom(authInfo)),
  { route: "/mcp" },
);

const MCP_RESOURCE = mcpResourceUrl(env.BETTER_AUTH_URL);

/**
 * /mcp behind sign-in. requireMcpAuth verifies the bearer token (signature,
 * issuer, audience = this server's /mcp URL, expiry). No/bad token -> 401 with
 * WWW-Authenticate pointing at the protected-resource metadata.
 *
 * With a good token we resolve the tenant (fresh role/membership from D1 on
 * every request) and only then reach the MCP handler.
 */
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const result = await resolveTenant(claims);
    if (!result.ok) return jsonRpcError(result.status, result.message);

    const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
    return handler.fetch(request, {
      authInfo: withTenant(
        {
          token: request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "",
          clientId: result.tenant.clientId,
          scopes,
          expiresAt: claims.exp,
          resource: new URL(MCP_RESOURCE),
        },
        result.tenant,
      ),
    });
  },
  { resource: MCP_RESOURCE },
);

export default {
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);

    // Better Auth: sign-in, OAuth (authorize/token/register/consent), keys,
    // and discovery documents (.well-known oauth-protected-resource / authorization-server / openid-configuration).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // Browser pages for the sign-in flow.
    if (request.method === "GET" && pathname === "/sign-in") return signInPage();
    if (request.method === "GET" && pathname === "/consent") return consentPage(request);
    if (request.method === "GET" && pathname === "/invite") return invitePage();

    // Billing (no MCP token): webhook verifies Stripe signature; checkout link
    // verifies its sealed token and re-checks the manager in D1.
    if (request.method === "POST" && pathname === "/stripe/webhook") return handleStripeWebhook(request);
    if (request.method === "GET" && pathname === "/billing/checkout") return handleCheckoutLink(request);
    if (request.method === "GET" && pathname === "/billing/done") return checkoutDone();
    if (request.method === "GET" && pathname === "/billing/cancelled") return checkoutCancelled();

    if (pathname === "/mcp") {
      // Browser CORS preflight carries no token by design.
      if (request.method === "OPTIONS") return handler(request, env, {} as ExecutionContext);
      return protectedMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/** A JSON-RPC-shaped error (so the client can show it) for a failed tenant check. */
function jsonRpcError(status: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
