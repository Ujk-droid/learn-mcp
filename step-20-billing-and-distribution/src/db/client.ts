import { env } from "cloudflare:workers";
import { inSpan } from "../observability/trace";
import { Client, type QueryResultRow } from "pg";
import type { TenantContext } from "../tenant/context";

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
 * THE TENANT ROUTER (step 07). Which database a company's queries reach is
 * decided here and nowhere else, from the tenant context's tier:
 *   - shared:    the HYPERDRIVE binding, the shared Neon database, where
 *                row-level security keeps the companies apart;
 *   - dedicated: the company's own Hyperdrive binding (DEDICATED_DATABASES),
 *                pointing at its own Neon database, migrated with the same
 *                numbered migrations. The same transaction and set_config
 *                still run there: the policies are a second lock even when
 *                only one company's rows exist.
 * Tools never see the tier: they call forTenant(tenant, ...) either way.
 *
 * This file is the only one that may import `pg`, read the HYPERDRIVE
 * bindings or call set_config. `npm run check:queries` enforces that.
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

/**
 * The dedicated databases this deployment knows, by binding name. Adding an
 * enterprise company means: a Neon database, a Hyperdrive config, a binding
 * in wrangler.jsonc, its name here, then a row in D1's `tenant` table.
 * A tenant row naming anything else is refused (tenant/context.ts).
 */
export const DEDICATED_DATABASES = ["HYPERDRIVE_ENTERPRISE"] as const;
export type DedicatedDatabase = (typeof DEDICATED_DATABASES)[number];
export type DatabaseBinding = "HYPERDRIVE" | DedicatedDatabase;

/** Where a company's queries go. Fails closed: a dedicated company without a known database never falls back to shared. */
export function databaseFor(ctx: Pick<TenantContext, "tier" | "database">): DatabaseBinding {
  if (ctx.tier === "shared") return "HYPERDRIVE";
  if (ctx.tier === "dedicated" && ctx.database !== null && (DEDICATED_DATABASES as readonly string[]).includes(ctx.database)) {
    return ctx.database;
  }
  throw new Error("No database for this company's tier");
}

export async function forTenant<T>(
  ctx: Pick<TenantContext, "orgId" | "tier" | "database">,
  fn: (tx: TenantTx) => Promise<T>,
  options: TenantOptions = {},
): Promise<T> {
  // Fail closed BEFORE touching the database: an empty or odd company id
  // would be a bug upstream (the token check), never something to guess at.
  if (!ORG_ID.test(ctx.orgId)) throw new Error("forTenant needs the verified company id");
  const orgId = ctx.orgId;
  const binding = databaseFor(ctx);

  // Step 17: one span per transaction, named by kind only (never the SQL).
  return inSpan("db.transaction", { "db.system": "postgresql", "db.binding": binding, "db.read_only": options.readOnly === true }, () =>
    withConnection(binding, async (db) => {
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
    }),
  );
}

// ---------------------------------------------------------------------------
// Step 20: the Stripe webhook's narrow lookup.

const BILLING_LOOKUPS = {
  // Which company a Checkout session belongs to (the server recorded it when it created the session).
  session: `SELECT org_id FROM checkout_sessions WHERE session_id = current_setting('app.billing_lookup', true)`,
  // Which company a subscription belongs to (recorded when its checkout completed).
  subscription: `SELECT org_id FROM company_plans WHERE stripe_subscription_id = current_setting('app.billing_lookup', true)`,
} as const;

/**
 * Finds WHICH company a Stripe checkout session or subscription belongs to,
 * for the webhook, which arrives with no signed-in user and so no company.
 *
 * One read-only transaction per database (the shared one, then each
 * dedicated one), with NO company set and app.billing_lookup set to the one
 * id: migration 0018's SELECT-only lookup policies then show exactly the row
 * with that id, and the query reads only org_id. The caller then works
 * through forTenant with that company, like any other request.
 *
 * Returns null if no database has it (a session we never created).
 */
export async function findBillingCompany(kind: keyof typeof BILLING_LOOKUPS, id: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_]{8,255}$/.test(id)) return null;
  for (const binding of ["HYPERDRIVE", ...DEDICATED_DATABASES] as DatabaseBinding[]) {
    const found = await inSpan("db.billing_lookup", { "db.system": "postgresql", "db.binding": binding, "billing.kind": kind }, () =>
      withConnection(binding, async (db) => {
        await db.query("BEGIN READ ONLY");
        try {
          await db.query("SELECT set_config('app.billing_lookup', $1, true)", [id]);
          const { rows } = await db.query<{ org_id: string }>(BILLING_LOOKUPS[kind]);
          await db.query("COMMIT");
          // More than one row would mean the policy let too much through: refuse rather than guess.
          return rows.length === 1 && ORG_ID.test(rows[0]!.org_id) ? rows[0]!.org_id : null;
        } catch (error) {
          await db.query("ROLLBACK").catch(() => {});
          throw error;
        }
      }),
    );
    if (found) return found;
  }
  return null;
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
async function withConnection<T>(binding: DatabaseBinding, fn: (db: Client) => Promise<T>): Promise<T> {
  const { db, close } = await connectWithRetry(binding);
  try {
    return await fn(db);
  } finally {
    await close();
  }
}

/** How long one attempt to connect may take before we give up on it. */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * How many times to try the CONNECT: DB_CONNECT_ATTEMPTS in wrangler.jsonc,
 * 2 in production (the first try and one retry). The tests and `wrangler dev`
 * set more (see vitest.config.ts and .dev.vars.example), because from your
 * machine every connect crosses the internet to Neon. Kept between 1 and 5,
 * so a typo can't make a caller wait for minutes.
 */
function connectAttempts(): number {
  const n = Number(env.DB_CONNECT_ATTEMPTS);
  return Number.isInteger(n) ? Math.min(Math.max(n, 1), 5) : 2;
}

/**
 * Connects to ONE binding, and if the CONNECT fails, tries again: in
 * production once more.
 *
 * Every attempt uses the binding the router chose (databaseFor). A retry
 * never picks another database: a dedicated company whose database can't be
 * reached gets "unavailable", never the shared database.
 *
 * Why a retry is safe here: a failed connect means the database never
 * received a single SQL statement from that attempt, so trying again can't
 * run anything twice. We never retry after connect succeeds: a query that
 * failed may already have changed data (an order may exist), so a query
 * error goes straight back to the caller.
 *
 * The pause doubles each time (0.5 s, 1 s, 2 s, 4 s): a network blip
 * usually lasts a moment, so waiting a little longer each time gives it a
 * chance to pass instead of failing again straight away.
 *
 * Why the timeout: without one, pg waits forever for a handshake that was
 * lost on the network. With it, a stuck attempt fails after 10 seconds.
 *
 * In production the Worker connects to Hyperdrive inside Cloudflare, so a
 * failed connect is rare and the retry costs nothing when all is well. At
 * worst a caller waits about 20 seconds before getting "unavailable".
 */
async function connectWithRetry(binding: DatabaseBinding): Promise<{ db: Client; close: () => Promise<void> }> {
  const attempts = connectAttempts();
  for (let attempt = 1; ; attempt++) {
    // The connection string holds a password: never logged or returned.
    const db = new Client({ connectionString: env[binding].connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
    // pg reports a broken socket as an 'error' event, and an event with no
    // listener becomes an unhandled error. On Workers the socket's read loop
    // also fails once WE close it, which is expected, so ignore it after that.
    let closed = false;
    const close = async () => {
      closed = true;
      await db.end().catch(() => {});
    };
    db.on("error", (error) => {
      if (!closed) console.error("Database connection error", { binding, code: codeOf(error) });
    });
    try {
      await db.connect();
      return { db, close };
    } catch (error) {
      await close();
      // A connection error can name the database host. Keep only the code,
      // the binding name and the attempt in the Worker's log; callers get a
      // message that names nothing.
      console.error("Database connection failed", { binding, code: codeOf(error), attempt, of: attempts });
      if (attempt >= attempts) throw new DatabaseUnavailableError();
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
    }
  }
}

const codeOf = (error: unknown) => (error as { code?: string }).code;

/** The database couldn't be reached. Tools turn this into a recoverable tool error. */
export class DatabaseUnavailableError extends Error {
  constructor() {
    super("The sales database is unavailable right now. Try again in a moment.");
  }
}
