import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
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

    // /mcp is the only public endpoint (Streamable HTTP).
    if (pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }

    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
