import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../identity";
import { InvalidCursorError, listNotes, noteSummarySchema } from "../notes/store";
import { toolError } from "./errors";

const inputSchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("How many notes to return, 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("The nextCursor from a previous list_notes result, to get the next page. Omit for the first page."),
});

const outputSchema = z.object({
  notes: z.array(noteSummarySchema).describe("Note summaries (no body), newest first within this page."),
  nextCursor: z.string().optional().describe("Pass as cursor to get more notes. Absent when there are no more."),
});

export function registerListNotes(server: McpServer, identity: Identity): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Lists the signed-in user's saved sales notes as summaries: id, title, category, account and creation time, without the full text. " +
        "Use it to see what notes exist or to find a note's id. For one note's full text, use get_note with that id. " +
        "Returns up to `limit` notes per page; if nextCursor is present, more notes exist.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      let page: Awaited<ReturnType<typeof listNotes>>;
      try {
        page = await listNotes(identity, limit, cursor);
      } catch (error) {
        if (error instanceof InvalidCursorError) {
          return toolError("That cursor is invalid or has expired. Call list_notes again without cursor to start from the first page.");
        }
        throw error;
      }

      const lines = page.notes.map(
        (n) => `- ${n.title} [${n.category}${n.account ? `, ${n.account}` : ""}] (id: ${n.id})`,
      );
      const text =
        page.notes.length === 0
          ? "There are no notes yet."
          : `${page.notes.length} note(s):\n${lines.join("\n")}` +
            (page.nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "");

      return { content: [{ type: "text", text }], structuredContent: page };
    },
  );
}
