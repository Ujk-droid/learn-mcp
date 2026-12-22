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
import { consumeImports } from "./imports/consumer";
import { consumeEvents, isEventsQueue } from "./events/publish";
import { checkoutCancelled, checkoutDone, handleCheckoutLink } from "./billing/checkout";
import { handleStripeWebhook } from "./billing/webhook";

// Step 11: the Durable Object class must be exported from the Worker's main
// module, so the USER_STATE binding in wrangler.jsonc can find it.
export { UserState } from "./state/user-state";
// Step 13: the Workflow class must be exported from the main module too, so
// the SALES_REPORTS binding in wrangler.jsonc can find it.
export { SalesReportWorkflow } from "./reports/workflow";
// Step 15: one CompanyEvents object per company (webhook subscriptions).
export { CompanyEvents } from "./events/company-events";
export { CompanyUsage } from "./billing/usage";

// Created once per isolate, when the Worker starts. The handler holds only
// configuration (the route and the factory), never data about a request:
// for each request it calls the factory to get a fresh McpServer, built for
// that request's verified caller (read from the SDK's per-request authInfo).
const handler: StatelessMcpHandler = createMcpHandler(
  ({ authInfo }) => createServer(tenantFrom(authInfo)),
  { route: "/mcp" },
);

const MCP_RESOURCE = mcpResourceUrl(env.BETTER_AUTH_URL);

/**
 * /mcp behind sign-in. requireMcpAuth checks the bearer token's signature
 * (against our own signing keys), issuer, audience (this server's /mcp URL)
 * and expiry. With no token or a bad one, it answers 401 with a
 * WWW-Authenticate header pointing at /.well-known/oauth-protected-resource,
 * which is how Claude and ChatGPT discover where to sign the user in.
 *
 * With a good token, we resolve the tenant context (resolveTenant): the
 * caller's CURRENT role in their company and the company's tier, read from D1.
 * Only then does the request reach the MCP handler.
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

    // The pages Better Auth sends the browser to during sign-in.
    if (request.method === "GET" && pathname === "/sign-in") return signInPage();
    if (request.method === "GET" && pathname === "/consent") return consentPage(request);
  // Step 07: where an invited person accepts (the link invite_member returns).
  if (request.method === "GET" && pathname === "/invite") return invitePage();

    // Step 20: billing. The webhook verifies Stripe's signature; the checkout
    // link verifies its own seal and re-checks the admin in D1. No MCP token here.
    if (request.method === "POST" && pathname === "/stripe/webhook") return handleStripeWebhook(request);
    if (request.method === "GET" && pathname === "/billing/checkout") return handleCheckoutLink(request);
    if (request.method === "GET" && pathname === "/billing/done") return checkoutDone();
    if (request.method === "GET" && pathname === "/billing/cancelled") return checkoutCancelled();

    if (pathname === "/mcp") {
      // A browser's CORS preflight carries no token by design, and the
      // handler answers it with CORS headers only, touching no data.
      if (request.method === "OPTIONS") return handler(request, env, ctx);
      return protectedMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },

  // Step 12: the queue CONSUMER, in the same Worker that serves /mcp.
  // Cloudflare calls it with batches from the order-imports queue and from
  // its dead-letter queue (wrangler.jsonc); consumeImports tells them apart
  // by batch.queue. No request and no token here: each message's tenant
  // envelope says whose work it is, and it is re-checked before any write.
  // Step 15: the events queue (publish and deliver) and its dead-letter queue
  // go to the events consumer; everything else is an order import, as before.
  async queue(batch): Promise<void> {
    if (isEventsQueue(batch.queue)) return consumeEvents(batch);
    await consumeImports(batch);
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
function jsonRpcError(status: 401 | 403 | 503, message: string): Response {
  const headers: Record<string, string> = {};
  if (status === 401) {
    headers["www-authenticate"] = `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA_URL}"`;
  }
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }, { status, headers });
}
