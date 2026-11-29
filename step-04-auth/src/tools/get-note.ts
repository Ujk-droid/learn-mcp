import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../identity";
import { getNote, noteSchema } from "../notes/store";
import { toolError } from "./errors";

const inputSchema = z.object({
  id: z.uuid().describe("The note's id, as returned by list_notes or create_note."),
});

export function registerGetNote(server: McpServer, identity: Identity): void {
  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Returns one of the signed-in user's sales notes in full, including its body text, by id. " +
        "Use it when the user wants to read or check a specific note. " +
        "If you don't have the id, call list_notes first to find it.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await getNote(identity, id);
      if (!note) {
        return toolError(`No note with id ${id}. Call list_notes to see the ids of existing notes.`);
      }

      // The body is user-written data: label it, and keep it out of the summary line.
      const text =
        `Note "${note.title}" [${note.category}${note.account ? `, ${note.account}` : ""}], created ${note.createdAt}.\n` +
        `Body:\n${note.body}`;
      return { content: [{ type: "text", text }], structuredContent: note };
    },
  );
}
