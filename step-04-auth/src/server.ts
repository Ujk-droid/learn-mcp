import { McpServer, type ServerNotifier } from "@modelcontextprotocol/server";
import type { Identity } from "./identity";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

/**
 * Builds a brand-new MCP server for ONE request, for ONE signed-in caller.
 *
 * createMcpHandler calls this factory on every request, so nothing here
 * outlives the request that triggered it. The notes themselves live in
 * Workers KV (see notes/store.ts), never in memory.
 *
 * `identity` is the verified caller (see identity.ts). Every handler that
 * touches data gets it from here, never from its own arguments.
 *
 * `notify` is the handler's change-event notifier. Tools that change the set
 * of notes use it to tell listening clients that the resource list changed.
 */
export function createServer(identity: Identity, notify: ServerNotifier): McpServer {
  const server = new McpServer(
    { name: "stockroom-sales-assistant", version: "0.4.0" },
    {
      // The note resources differ per user, so no shared cache (a proxy or
      // gateway between client and server) may hand one user's list or note
      // to another. `private` is the SDK's default; we state it on purpose.
      cacheHints: {
        "resources/list": { ttlMs: 0, cacheScope: "private" },
        "resources/read": { ttlMs: 0, cacheScope: "private" },
      },
    },
  );

  // Tools: the model decides when to call them.
  registerListNotes(server, identity);
  registerGetNote(server, identity);
  registerCreateNote(server, identity, notify);
  registerDeleteNote(server, identity, notify);
  registerListCompanyMembers(server, identity);

  // Resources: the app or user decides what to attach.
  registerNoteResources(server, identity);

  // Prompts: the user picks them. This one reads no data, so it needs no identity.
  registerSummarizeNotes(server);

  return server;
}
