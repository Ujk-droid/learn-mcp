import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { sharedAuthOptions } from "./src/auth/options";

/**
 * Read ONLY by the Better Auth CLI, to generate the D1 schema:
 *
 *   npm run auth:schema
 *
 * The CLI runs in Node.js, where `cloudflare:workers` (and so the real
 * src/auth/index.ts) can't load. This file uses the same sharedAuthOptions,
 * so the generated tables always match the plugins the Worker runs.
 *
 * The CLI compares the config with a database and writes the SQL for what's
 * missing. Here that's an empty in-memory SQLite database (D1 is SQLite), so
 * the output is the complete schema. The URL is a stand-in and doesn't affect it.
 */
export const auth = betterAuth({
  ...sharedAuthOptions("http://localhost:8787"),
  database: new DatabaseSync(":memory:"),
});
