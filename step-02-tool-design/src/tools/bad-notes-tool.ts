/**
 * ⚠️ DELIBERATELY BAD TOOL DESIGN, for comparison only (see TOOL-DESIGN-COMPARISON.md).
 *
 * This is NOT registered in server.ts, so the model never sees it. It does the
 * same jobs as list_notes, get_note, create_note and delete_note, but breaks
 * almost every tool-design rule on purpose:
 *  - a vague name ("notes") that says nothing about what happens
 *  - no title, no description, no parameter descriptions
 *  - a free-text `action` instead of an enum, and optional fields that are
 *    really required, depending on the action
 *  - reads and a destructive delete in one tool, with no annotations
 *  - no length limits, no output schema, raw JSON or a bare "ok" as output
 *  - errors thrown with no hint about what to do next
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote, deleteNote, getNote, listNotes } from "../notes/store";

export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string(),
        id: z.string().optional(),
        text: z.string().optional(),
      }),
    },
    async ({ action, id, text }) => {
      if (action === "list") {
        return { content: [{ type: "text", text: JSON.stringify(await listNotes(1000)) }] };
      }
      if (action === "get") {
        return { content: [{ type: "text", text: JSON.stringify(await getNote(id!)) }] };
      }
      if (action === "add") {
        // No limits: a long text becomes a title too big for KV metadata, and KV throws.
        await createNote({ title: text!, body: text!, category: "general" });
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "remove") {
        await deleteNote(id!);
        return { content: [{ type: "text", text: "ok" }] };
      }
      throw new Error("bad action");
    },
  );
}
