import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import type { Identity } from "../identity";

/**
 * The Worker's ONLY way into Neon, the business database: forTenant().
 *
 * Every tool call that touches sales data goes through forTenant, which:
 *   1. opens a connection through Hyperdrive (Cloudflare's pool in front of
 *      Neon) as the CONNECTOR role, stockroom_app, which can read and write
 *      business rows but can't change the schema and has no BYPASSRLS;
 *   2. starts ONE transaction (READ ONLY unless the tool writes);
 *   3. sets the company for that transaction only, with
 *        SELECT set_config('app.tenant_id', $1, true)
 *      where $1 is the company from the verified token (book lesson 19.9).
 *      `true` means "local to this transaction": at COMMIT or ROLLBACK the
 *      setting vanishes, so a pooled connection handed to the next request
 *      never carries this company along. With no company set, the row-level
 *      security policies (migration 0006) match no rows: it fails CLOSED;
 *   4. runs the tool's queries, then commits (or rolls back on any error).
 *
 * Two locks, on purpose: the policies make Postgres filter every query to
 * the company in app.tenant_id, AND every query we write still says
 * `WHERE org_id = $1`, because `query` below always binds the company as $1.
 * Either lock alone keeps the companies apart; a bug has to break both.
 *
 * This file is the only one that may import `pg`, read the HYPERDRIVE
 * binding or call set_config. `npm run check:queries` enforces that.
 */

/** A query with the caller's company already bound as $1. Number your own parameters from $2. */
export type TenantQuery = <R extends QueryResultRow>(sql: string, params?: readonly unknown[]) => Promise<R[]>;

export interface TenantTx {
  /** Company-scoped SQL: the company is ALWAYS $1, and the query must use it (`WHERE org_id = $1`). */
  query: TenantQuery;
  /**
   * Reads Postgres's own catalog (pg_attribute, pg_constraint, ...): the
   * schema's SHAPE, which is the same for every company and holds no rows.
   * No company is bound. Still inside the company's transaction, so even a
   * mistake here that named a business table would see only this company's
   * rows (or none). check:queries refuses a business table in catalog SQL.
   */
  catalog: <R extends QueryResultRow>(sql: string, params?: readonly unknown[]) => Promise<R[]>;
}

export interface TenantOptions {
  /** Tools that only read pass true: Postgres then refuses any write in the transaction. */
  readOnly?: boolean;
}

/** Company ids come from Better Auth; this is their shape. Anything else fails closed. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export async function forTenant<T>(
  ctx: Pick<Identity, "orgId">,
  fn: (tx: TenantTx) => Promise<T>,
  options: TenantOptions = {},
): Promise<T> {
  // Fail closed BEFORE touching the database: an empty or odd company id
  // would be a bug upstream (the token check), never something to guess at.
  if (!ORG_ID.test(ctx.orgId)) throw new Error("forTenant needs the verified company id");
  const orgId = ctx.orgId;

  return withConnection(async (db) => {
    await db.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      // The company as a bound parameter, never pasted into the SQL text,
      // and `true`: for this transaction only.
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn({
        query: async <R extends QueryResultRow>(sql: string, params: readonly unknown[] = []) =>
          (await db.query<R>(sql, [orgId, ...params])).rows,
        catalog: async <R extends QueryResultRow>(sql: string, params: readonly unknown[] = []) =>
          (await db.query<R>(sql, [...params])).rows,
      });
      await db.query("COMMIT");
      return result;
    } catch (error) {
      // Undo everything this tool call wrote: all of it, or none of it.
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

/**
 * One connection per call, through Hyperdrive. Opening a client is cheap
 * here: Hyperdrive keeps the real connections to Neon warm in its pool, so
 * `connect()` reaches a nearby pooler instead of doing a fresh TLS and auth
 * handshake with Neon on every tool call. Never a module-level client: a
 * Worker's memory doesn't survive between requests (book lesson 17.4).
 *
 * No sslmode rewriting here (step 05's withVerifiedTls): the Worker talks to
 * Hyperdrive inside Cloudflare, and Hyperdrive makes the verified TLS
 * connection to Neon. Locally, Wrangler connects to the string in .env
 * with the sslmode written there (sslmode=require for Neon).
 */
async function withConnection<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  // The connection string holds a password: never logged or returned.
  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  // pg reports a broken socket as an 'error' event, and an event with no
  // listener becomes an unhandled error. On Workers the socket's read loop
  // also fails once WE close it, which is expected, so ignore it after end().
  let ended = false;
  db.on("error", (error) => {
    if (!ended) console.error("Database connection error", { code: (error as { code?: string }).code });
  });
  try {
    await db.connect();
  } catch (error) {
    // A connection error can name the database host. Keep only the code in
    // the Worker's log, and give callers a message that names nothing.
    console.error("Database connection failed", { code: (error as { code?: string }).code });
    throw new DatabaseUnavailableError();
  }
  try {
    return await fn(db);
  } finally {
    ended = true;
    await db.end().catch(() => {});
  }
}

/** The database couldn't be reached. Tools turn this into a recoverable tool error. */
export class DatabaseUnavailableError extends Error {
  constructor() {
    super("The sales database is unavailable right now. Try again in a moment.");
  }
}
