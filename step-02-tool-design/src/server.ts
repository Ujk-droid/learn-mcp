import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so nothing here
 * outlives the request that triggered it. The notes themselves live in
 * Workers KV (see notes/store.ts), never in memory.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-sales-assistant",
    version: "0.2.0",
  });

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);

  return server;
}
