import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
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
 *
 * `notify` is the handler's change-event notifier. Tools that change the set
 * of notes use it to tell listening clients that the resource list changed.
 */
export function createServer(notify: ServerNotifier): McpServer {
  const server = new McpServer({
    name: "stockroom-sales-assistant",
    version: "0.3.0",
  });

  // Tools: the model decides when to call them.
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, notify);
  registerDeleteNote(server, notify);

  // Resources: the app or user decides what to attach.
  registerNoteResources(server);

  // Prompts: the user picks them.
  registerSummarizeNotes(server);

  return server;
}
