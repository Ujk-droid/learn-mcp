import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import type { Identity } from "../identity";
import { withVerifiedTls } from "./connection-string";

/**
 * The Worker's only way into Neon, the business database.
 *
 * Driver: `pg` (node-postgres), the standard Postgres driver. On Workers it
 * talks to Postgres over a TCP socket (Workers' connect() API). Step 06 puts
 * Hyperdrive in front of Neon and keeps this same driver, so only the
 * connection string changes there, not the queries.
 *
 * One connection per call, opened and closed here. Never a module-level
 * client: a Worker's memory doesn't survive between requests (book lesson
 * 17.4), and a socket opened in one request can't be used by another.
 * Pooling connections is step 06's job (Hyperdrive).
 */
export async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  // DATABASE_URL is a secret: the step-05 branch in production, the
  // step-05-dev branch in .dev.vars. It is never logged or returned.
  const db = new Client({ connectionString: withVerifiedTls(env.DATABASE_URL) });
  // pg reports a broken socket as an 'error' event, and an event with no
  // listener becomes an unhandled error. On Workers the socket's read loop
  // also fails once WE close it, which is expected, so ignore it after end().
  // A real error while open still rejects the running query as well.
  let ended = false;
  db.on("error", (error) => {
    if (!ended) console.error("Neon connection error", { code: (error as { code?: string }).code });
  });
  try {
    await db.connect();
  } catch (error) {
    // A connection error can name the database host. Keep that in the
    // Worker's log only, and give callers a message that names nothing.
    console.error("Neon connection failed", { code: (error as { code?: string }).code });
    throw new DatabaseUnavailableError();
  }
  try {
    return await fn(db);
  } finally {
    // Always close, even if fn threw, so we never leave sockets open.
    ended = true;
    await db.end().catch(() => {});
  }
}

/**
 * Runs ONE company-scoped query. The caller's company is ALWAYS bound as $1,
 * so a query written for a tool can't forget it: write `WHERE org_id = $1`
 * and number your own parameters from $2.
 *
 * The company comes from the verified identity (step 4's token check), never
 * from tool input. Step 06 adds row-level security, so Postgres itself
 * refuses other companies' rows even if a query got this wrong.
 */
export async function queryForOrg<R extends QueryResultRow>(
  identity: Pick<Identity, "orgId">,
  sql: string,
  params: readonly unknown[] = [],
): Promise<R[]> {
  return withOrgDb(identity, (query) => query<R>(sql, params));
}

/** A query function with the caller's company already bound as $1. */
export type OrgQuery = <R extends QueryResultRow>(sql: string, params?: readonly unknown[]) => Promise<R[]>;

/**
 * Several company-scoped queries over ONE connection (one tool call that
 * needs a few answers). `query` follows the same rule as queryForOrg: the
 * company is always $1. There is deliberately no way to get the raw client
 * from here.
 */
export async function withOrgDb<T>(identity: Pick<Identity, "orgId">, fn: (query: OrgQuery) => Promise<T>): Promise<T> {
  return withDb((db) =>
    fn(async <R extends QueryResultRow>(sql: string, params: readonly unknown[] = []) => {
      const result = await db.query<R>(sql, [identity.orgId, ...params]);
      return result.rows;
    }),
  );
}

/** Neon couldn't be reached. Tools turn this into a recoverable tool error. */
export class DatabaseUnavailableError extends Error {
  constructor() {
    super("The sales database is unavailable right now. Try again in a moment.");
  }
}
