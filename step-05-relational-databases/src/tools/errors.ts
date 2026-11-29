import { DatabaseUnavailableError } from "../db/client";

/**
 * A tool error the model can act on: `isError: true` keeps it inside the
 * conversation (instead of a protocol failure), and the text says what to do next.
 */
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * Turns a database failure into a tool error the model can explain, without
 * leaking SQL, table internals or connection details. Anything unexpected
 * is logged (code only) and reported generically.
 */
export function databaseToolError(error: unknown) {
  if (error instanceof DatabaseUnavailableError) return toolError(error.message);
  const code = (error as { code?: string }).code;
  if (code === "42P01") {
    // undefined_table: the migrations haven't been applied to this branch.
    return toolError("The sales tables aren't set up on this server yet. Tell the user the database migrations need to be applied.");
  }
  console.error("Sales query failed", { code });
  return toolError("The sales query failed unexpectedly. Try again; if it keeps failing, tell the user the server needs attention.");
}
