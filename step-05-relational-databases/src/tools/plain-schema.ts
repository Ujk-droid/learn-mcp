import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * The JSON Schema a tool advertises in tools/list, as plain draft-07.
 *
 * Why: the SDK converts Zod schemas as JSON Schema draft 2020-12, and Zod
 * stamps `"$schema": "https://json-schema.org/draft/2020-12/schema"` on top.
 * Validators that only know draft-07 (the MCP Inspector's Ajv, for one) can't
 * compile a schema that names that meta-schema, so the Inspector shows a
 * "schema compatibility" warning and draws no input form. Plain draft-07 with
 * no `$schema` line is read the same way by the Inspector, Claude and ChatGPT.
 *
 * Only the ADVERTISED schema changes. Arguments are still validated by the
 * original Zod schema, so a z.strictObject keeps refusing unknown arguments
 * (say, `sql` or `org_id`) on the server.
 */
export function plainSchema<T extends z.ZodType>(schema: T): StandardSchemaWithJSON<z.input<T>, z.output<T>> {
  // Converted when the SDK asks, and only for the side it asks for: an input
  // schema with a .transform() can't be described as "output", and isn't.
  const convert = (io: "input" | "output") => {
    const { $schema: _ignored, ...json } = z.toJSONSchema(schema, { target: "draft-07", io }) as Record<string, unknown>;
    return json;
  };
  return {
    "~standard": {
      ...schema["~standard"],
      jsonSchema: { input: () => convert("input"), output: () => convert("output") },
    },
  } as StandardSchemaWithJSON<z.input<T>, z.output<T>>;
}
