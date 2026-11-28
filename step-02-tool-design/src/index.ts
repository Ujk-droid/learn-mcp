import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once per isolate, when the Worker starts. The handler holds only
// configuration (the route and the factory), never data about a request:
// for each request it calls createServer() to get a fresh McpServer.
const handler = createMcpHandler(createServer, { route: "/mcp" });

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
