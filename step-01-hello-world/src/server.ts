import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so nothing here
 * outlives the request that triggered it. Anything that must last between
 * calls belongs in a store (KV, D1, Neon, a Durable Object), never in memory.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-sales-assistant",
    version: "0.1.0",
  });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
