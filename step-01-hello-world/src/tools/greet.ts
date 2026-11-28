import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const inputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, e.g. \"Ayesha\"."),
});

const outputSchema = z.object({
  greeting: z.string().describe("The greeting, ready to show the user."),
});

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      // Descriptions are prompts for the model: say what it does and when to use it.
      description:
        "Returns a short, friendly greeting for a person by name. " +
        "Use this when the user asks you to greet or say hello to someone.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}
