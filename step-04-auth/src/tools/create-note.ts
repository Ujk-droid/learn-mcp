import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../identity";
import { ACCOUNT_MAX, BODY_MAX, createNote, NOTE_CATEGORIES, noteSchema, TITLE_MAX } from "../notes/store";

const inputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(TITLE_MAX)
    .describe(`A short title, up to ${TITLE_MAX} characters, e.g. "Call with Ali at Karachi Foods".`),
  body: z
    .string()
    .trim()
    .min(1)
    .max(BODY_MAX)
    .describe(`The note's full text, up to ${BODY_MAX} characters.`),
  category: z
    .enum(NOTE_CATEGORIES)
    .default("general")
    .describe("What kind of note: call, meeting, email, follow_up (something to do later) or general. Defaults to general."),
  account: z
    .string()
    .trim()
    .min(1)
    .max(ACCOUNT_MAX)
    .optional()
    .describe('The customer account the note is about, e.g. "Karachi Foods". Omit if the note is not about one account.'),
});

export function registerCreateNote(server: McpServer, identity: Identity, notify: ServerNotifier): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Saves a new sales note, visible only to the signed-in user, and returns it with its new id. " +
        "Use it when the user asks to note, record, log or remember something, such as a customer call or a follow-up. " +
        "Each call creates a separate note; it does not edit existing notes.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        // Calling twice creates two notes, so a retry is not harmless.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const note = await createNote(identity, input);
      // A new note means a new note://<id> resource: tell listening clients.
      notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" [${note.category}] with id ${note.id}.` }],
        structuredContent: note,
      };
    },
  );
}
