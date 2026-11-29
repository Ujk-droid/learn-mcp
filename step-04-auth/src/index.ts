import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { auth } from "./auth";
import { safeNotifier } from "./notify";
import { createServer } from "./server";

// Created once per isolate, when the Worker starts. The handler holds only
// configuration (the route and the factory), never data about a request:
// for each request it calls the factory to get a fresh McpServer.
//
// The factory passes in handler.notify, so tools can announce "the resource
// list changed". It only runs per request, after `handler` exists.
// Limitation: notify publishes on an in-memory bus in THIS isolate, and
// Workers won't let one request write to another request's open stream. So
// from a stateless Worker the notification rarely reaches a listening client;
// clients re-list instead. A Durable Object (step 11) fixes that.
const handler: StatelessMcpHandler = createMcpHandler(() => createServer(notify), { route: "/mcp" });

// A failed notification is logged, never allowed to fail a create or delete.
const notify = safeNotifier(handler.notify);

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

    // The MCP endpoint (Streamable HTTP). Not protected yet: requiring a
    // token here is the next part of this step.
    if (pathname === "/mcp") {
      return handler(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
