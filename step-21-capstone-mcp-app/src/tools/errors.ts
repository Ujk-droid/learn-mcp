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
    return toolError("The inventory tables aren't set up on this server yet. Tell the user the database migrations need to be applied.");
  }
  if (code === "42501") {
    // insufficient_privilege: a permission or row-level security refusal.
    // Never echo Postgres's message: it can name tables, policies or values.
    console.error("Database query refused by the database", { code });
    return toolError("The database refused this request for your company. Tell the user this action isn't allowed.");
  }
  // Only the error CODE is logged: never rows, SQL, parameters or the
  // connection string (book lesson 19.10, gap 6).
  console.error("Database query failed", { code });
  return toolError("The database query failed unexpectedly. Try again; if it keeps failing, tell the user the server needs attention.");
}
