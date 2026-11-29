import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../identity";
import { deleteNote } from "../notes/store";
import { toolError } from "./errors";

const inputSchema = z.object({
  id: z.uuid().describe("The id of the note to delete, as returned by list_notes or create_note."),
});

const outputSchema = z.object({
  id: z.string().describe("The id of the deleted note."),
  deleted: z.literal(true).describe("Always true when the delete succeeded."),
});

export function registerDeleteNote(server: McpServer, identity: Identity, notify: ServerNotifier): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one of the signed-in user's sales notes by id. This cannot be undone. " +
        "Use it only when the user asks to delete or remove a specific note. " +
        "If you don't have the id, call list_notes first to find it.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        // Deleting the same note twice leaves the same end state.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const deleted = await deleteNote(identity, id);
      if (!deleted) {
        return toolError(`No note with id ${id}, so nothing was deleted. Call list_notes to see the ids of existing notes.`);
      }
      // Only a real delete changes the resource list, so notify only here.
      notify.resourcesChanged();
      const output = { id, deleted: true as const };
      return { content: [{ type: "text", text: `Deleted note ${id}.` }], structuredContent: output };
    },
  );
}
