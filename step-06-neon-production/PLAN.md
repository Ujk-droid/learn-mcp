# Step 06 plan: production data tools on Neon

Written by Claude on 2026-11-30 while you were away. Nothing in this session connected to Neon, ran a migration, deployed, or ran `wrangler secret put`, `wrangler hyperdrive create` or `wrangler d1 create`. Step 05's branches and Worker were not touched.

## 1. The shape of it

```
Claude / ChatGPT ──▶ Worker learn-mcp-step-06 (/mcp, Better Auth token check)
                         │  tool call
                         ▼
                     forTenant(identity, fn)          src/db/client.ts, the ONLY door
                         │  BEGIN [READ ONLY]
                         │  SELECT set_config('app.tenant_id', $1, true)   ($1 = org from the token)
                         │  tool queries, each with WHERE org_id = $1
                         │  COMMIT  (ROLLBACK on any error)
                         ▼
                     HYPERDRIVE binding (query caching OFF)
                         ▼
                     Neon branch step-06, as role stockroom_app (no BYPASSRLS)
                         ▼
                     RLS forced on every table with org_id: USING + WITH CHECK
```

Two locks: every query filters `org_id = $1`, and Postgres filters again by `app.tenant_id`. A bug has to break both to leak.

## 2. Branches, roles, connection strings

| Branch | Made from | Used by | Owner string (migrations, seeds) | Connector string (Worker) |
| --- | --- | --- | --- | --- |
| `step-06` | `step-05` | production Worker | `.env.step-06` | only inside the Hyperdrive config |
| `step-06-dev` | `step-06` | `npm run dev`, `npm test` | `.env.step-06-dev` | `.env` (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`) |

- **Owner role** `neondb_owner` owns the tables and runs migrations, seeds and the role check from your machine only. On Neon it can skip RLS (book lesson 19.8), so it never serves a request. The Worker no longer has a `DATABASE_URL` secret.
- **Connector role** `stockroom_app` is created **in SQL by migration 0005**, not in the Neon console, because console roles join `neon_superuser`, which can skip RLS. It is created `NOLOGIN` with no password, since migrations are committed. You give it a password by hand on each branch (section 6).
- Every string is Neon's **direct** one (pooling unchecked), because Hyperdrive does the pooling. All three files are git-ignored (checked with `git check-ignore`). `.dev.vars.example` documents them.
- Wrangler 4.169 loads `.env` into its own process environment (I read its source to confirm), which is where `wrangler dev` looks for the Hyperdrive local string. Because `.dev.vars` exists, `.env` does **not** become Worker bindings. The owner string is kept out of `.env` on purpose.

## 3. Hyperdrive

- `wrangler.jsonc` binds `HYPERDRIVE` with a **placeholder id** (`000…0`), and the D1 auth database `learn-mcp-step-06-auth` also has a placeholder id. Step 06 gets its own auth DB, as step 05 did, so step 05's users and signing keys stay untouched.
- The Worker opens one `pg` client per tool call on `env.HYPERDRIVE.connectionString`. That's cheap because Hyperdrive keeps the real Neon connections warm. pg is 8.23.1, above Hyperdrive's minimum of 8.16.3.
- **Query caching off** (`--caching-disabled`). A cache keys on SQL text and parameters, not on the earlier `set_config`, so a cached answer for company A could be served to company B (lesson 19.9).
- `set_config(..., true)` is transaction-local, so it is safe with Hyperdrive's transaction-mode pooling. The pooled-connection matrix check proves it (50 rounds of A then B on one connection).

## 4. Tools

| Tool | What | Notes |
| --- | --- | --- |
| `list_orders` | one page of orders, newest first; filters `from`, `to`, `customer` (name/email text), `product` (name text); `limit` 1–50 (default 20) | keyset cursor on `(order_date, order_id)`, opaque base64url, invalid cursor → recoverable error; `%`/`_` escaped in searches; read-only transaction |
| `get_sales_summary` | totals by `month`, `product`, `category` or `customer` for a date range, ≤50 groups, plus whole-range totals and the group count | same building blocks as `answer_business_question`, but with a range and a choice of grouping |
| `create_order` | `customer_email`, `items[{product, quantity}]` (1–25, unique), optional `order_date` (not future), optional `order_ref` | one transaction: order + all lines or nothing; `unit_price` copied from `products.list_price` **in SQL** (the model can't set a price); duplicate ref → recoverable error; annotations `readOnly:false, destructive:false, idempotent:false` |

The step 05 tools (`describe_schema`, `answer_business_question`, `compare_designs`) now go through `forTenant` too, read-only. `describe_schema` reads the catalog with `tx.catalog` (no company bound), inside the same transaction.

Elicitation confirmation for `create_order` is left to step 16, as AGENTS.md schedules it. The description tells the model to confirm with the user first.

## 5. Row-level security and the lesson 19.10 gaps

Migrations (SQL files only, **not run anywhere**):

- `0005_connector_role.sql`: role `stockroom_app`, created `NOLOGIN` and otherwise with Postgres's defaults (NOSUPERUSER, NOBYPASSRLS, NOREPLICATION, NOCREATEDB, NOCREATEROLE), because Neon's owner isn't a superuser and may not name SUPERUSER, REPLICATION or BYPASSRLS even as NO...; the migration then checks those attributes, and membership of `neon_superuser`, and fails if a pre-existing role has any; CONNECT; USAGE on `public` and `staging`; SELECT/INSERT/UPDATE/DELETE on the 5 business tables; SELECT only on `staging.flat_sales`; nothing on `schema_migrations` or the staging scratch tables; `REVOKE CREATE ON SCHEMA public FROM PUBLIC`; `GRANT stockroom_app TO CURRENT_USER`, so the owner can `SET ROLE` in tests and the role check without the connector's password.
- `0006_row_level_security.sql`: ENABLE + FORCE on all 9 tables with `org_id`; one policy `tenant_isolation` FOR ALL **TO stockroom_app** with `USING` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))` on the 5 business tables and `staging.flat_sales`. The scratch tables get no policy, which means deny-all.
- `0007_close_rls_gaps.sql`: revokes TRUNCATE from PUBLIC, the connector **and the owner**; revokes EXECUTE on functions from PUBLIC, including by default for future ones; the other gaps are documented in comments.

| Gap (19.10) | Closed by | Checked by |
| --- | --- | --- |
| keys / "already exists" | every PK, UNIQUE and FK starts with `org_id` (0004) | role check (unique indexes, FKs) |
| errors and counts | not-found names only the caller's input; counts inside `forTenant`; Postgres text never returned; 42501 → generic error | matrix group 4 (identical not-found) |
| roles that skip RLS | connector NOBYPASSRLS, not in `neon_superuser` | role check |
| SECURITY DEFINER | none; EXECUTE revoked from PUBLIC | role check + query check |
| views / materialized views | none; connector granted tables by name only | role check + query check |
| TRUNCATE | revoked from both roles | role check + matrix write probe |
| logs | error codes only | query check (`data-in-logs`) |
| timing | accepted at Stockroom's size | not tested |

## 6. The data matrix and the three planted bugs

- **Query check** (`npm run check:queries`, `scripts/lib/query-check.ts`): reads the source and migrations with no database. Its source rules: only `src/db/client.ts` may import `pg`, read `HYPERDRIVE` or call `set_config`; no connection-wide `set_config`; every statement has an `org_id = $1` for each FROM/UPDATE of a business table; no rows, SQL or secrets in logs. Its migration rules: every `org_id` table ENABLEd and FORCEd; every policy has `TO stockroom_app`, `USING`, `WITH CHECK` and `current_setting('app.tenant_id', true)`; no `(true)`, SECURITY DEFINER, BYPASSRLS, GRANT TRUNCATE/ALL, or non-`security_invoker` views. It is a lint, not a parser, and code review still matters.
- **Role check** (`npm run check:roles[:prod]`, `scripts/lib/role-check.ts`): runs read-only as the owner and covers 10 checks: connector attributes and memberships; RLS enabled and forced; policy roles, USING and WITH CHECK; reachable tables have `org_id` and a policy; keys include `org_id`; no TRUNCATE for either role; no callable SECURITY DEFINER function; no readable non-invoker view or materialized view; connector can't CREATE and owns nothing. It also reports whether the owner bypasses RLS.
- **Data matrix** (`test/matrix.ts`, `test/data-matrix.test.ts`): reads with no company (0 rows) and as each company (no foreign rows) on 6 tables; cross-company writes (insert, move own row, update, delete, FK to their customer, TRUNCATE) refused; one pooled connection for 50 rounds; every tool called as company B contains none of A's markers; not-found identical for A's rows vs rows that don't exist; 50 concurrent pairs. Each check **returns** its problems, so it can be run against a planted bug and must fail.
- **Planted bugs** are automated. Each is planted in a copy of the source text, or inside an owner transaction that is **always rolled back** on step-06-dev:
  1. **No WHERE clause**: the query check catches it in code. Live, RLS still holds (shown), and with RLS also disabled the matrix and role check both catch the leak.
  2. **Policy without WITH CHECK**: caught by the query check (migration text) and the role check (`pg_policies.with_check IS NULL`). Live, the write probes are *still refused*, because Postgres reuses USING for a FOR ALL policy; the test says so. The worse variant, `WITH CHECK (true)`, is caught by the write probe.
  3. **Query outside forTenant**: the query check catches the `pg` import, `new Client` and `HYPERDRIVE` use. Live, a clean connection fails closed (0 rows), and after a connection-wide `set_config(..., false)` the pooled check catches the leftover company.

The book wants you to plant each bug by hand once as well. Section 8 lists edits to try; revert each after you see the check fail.

## 7. What you run, in order

I can't do any of this, by your rules. Paste connection strings straight into the files in your editor; never echo them in a terminal.

**A. Neon console: branches** (Project → Branches → *Create branch*)
1. Name `step-06`, parent `step-05` (not step-05-dev), *Current data*.
2. Name `step-06-dev`, parent `step-06`, *Current data*.
   Make both **before** any migration, so they start identical and you migrate dev first.

**B. Owner strings.** In the Neon console, open *Connect*, pick the branch, role `neondb_owner`, database `neondb`, **uncheck connection pooling**, and copy:
3. step-06-dev → `step-06-neon-production/.env.step-06-dev` as `DATABASE_URL=...`
4. step-06 → `step-06-neon-production/.env.step-06` as `DATABASE_URL=...`

**C. Check the owner skips RLS** (Neon SQL Editor, branch step-06-dev):
```sql
SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = current_user;
```
5. Expect `t`. If it is `f`, **stop and tell me**: seeds and test cleanup run as the owner and would see no rows once RLS is forced. (Neon's docs give BYPASSRLS to `neon_superuser`, and Postgres doesn't inherit role attributes, so this is worth checking.)

**D. Migrate dev**
```bash
cd step-06-neon-production
npm run db:migrate:status    # expect 0001-0004 applied, 0005-0007 pending
npm run db:migrate
```

**E. Give the connector a password on step-06-dev**
```bash
node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"
```
6. In the Neon SQL Editor (branch **step-06-dev**): `ALTER ROLE stockroom_app WITH LOGIN PASSWORD '<that value>';`. Neon wants at least 60 bits of entropy and no character three times in a row, so regenerate if it refuses. Delete that query from the editor's history afterwards.
7. Create `step-06-neon-production/.env` with one line, using the same host as the owner's step-06-dev string:
   `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgresql://stockroom_app:<password>@<step-06-dev direct host>/neondb?sslmode=require`

**F. Prove it on dev**
```bash
npm run check:queries
npm run check:roles          # must pass, and say the owner skips RLS
npm run typecheck
npm test                     # now runs the Neon tests, the data matrix and the live planted bugs
```

**G. Run locally**
8. Create `.dev.vars` from `.dev.vars.example`, with a **new** `BETTER_AUTH_SECRET` (`openssl rand -base64 32`).
```bash
npm run db:migrate:local     # local D1 auth tables
npm run dev                  # then MCP Inspector → http://localhost:8787/mcp, sign in
npx wrangler d1 execute learn-mcp-step-06-auth --local --command "SELECT id, name FROM organization"
npm run db:seed -- --org <your org id>
```

**H. Production database**
```bash
npm run db:migrate:prod:status
npm run db:migrate:prod
```
9. Neon SQL Editor, branch **step-06**: `ALTER ROLE stockroom_app WITH LOGIN PASSWORD '<a DIFFERENT new value>';`
```bash
npm run check:roles:prod
```

**I. Hyperdrive** (caching off). Either use the dashboard (*Workers & Pages → Hyperdrive → Create*, with caching disabled), which keeps the password out of shell history, or run:
```bash
npx wrangler hyperdrive create learn-mcp-step-06 --connection-string="postgresql://stockroom_app:<step-06 password>@<step-06 direct host>/neondb?sslmode=require" --caching-disabled
```
10. Put the printed id in `wrangler.jsonc` → `hyperdrive[0].id`.

**J. Auth database and secret**
```bash
npx wrangler d1 create learn-mcp-step-06-auth                       # id → wrangler.jsonc d1_databases[0].database_id
npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET                          # a new value, not step 05's
```

**K. Deploy and seed**
```bash
npm run typecheck && npm test
npm run deploy
# connect https://learn-mcp-step-06.uzma-mcp.workers.dev/mcp in Claude, sign in, then:
npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"
npm run db:seed:prod -- --org <your org id>
```

**L. Confirm requests go through Hyperdrive**
- Dashboard → Hyperdrive → `learn-mcp-step-06` → *Metrics*: queries and connections rise as you call tools.
- Neon SQL Editor on step-06 while calling tools: `SELECT usename, client_addr, state FROM pg_stat_activity WHERE usename = 'stockroom_app';` shows Hyperdrive's pooled connections, a few long-lived ones rather than one per call.
- `npx wrangler tail learn-mcp-step-06` shows no database errors.

## 8. Planting the bugs by hand (for NOTES.md)

Make each edit, run the command, see it fail, revert:
1. `src/tools/get-sales-summary.ts`: delete `o.org_id = $1 AND ` from the `product` query → `npm run check:queries` fails `query-without-company`.
2. `db/migrations/0006_row_level_security.sql`: delete one `WITH CHECK (...)` line → `npm run check:queries` fails `policy-without-with-check`. Don't migrate the edited file; the live version is planted, and rolled back, by `npm test`.
3. `src/tools/list-orders.ts`: add `import { Client } from "pg"` and a `new Client(env.HYPERDRIVE.connectionString)` query → `npm run check:queries` fails `db-outside-forTenant`.

## 9. Risks and open questions

- **None of the SQL has run yet.** The migrations, the role-check queries and the matrix are written against Postgres semantics I'm confident of, but untested on Neon. Each migration file runs in one transaction, so a failure leaves no trace. Send me the error if one fails.
- `GRANT stockroom_app TO CURRENT_USER` (0005) depends on the owner holding ADMIN on the role it just created (true on Postgres 16+). If it errors, that line can move to a new migration with `WITH SET TRUE, INHERIT FALSE`.
- The live planted-bug tests run `ALTER TABLE` / `DROP POLICY` inside a transaction that always rolls back, on **step-06-dev only** (the owner string comes from `.env.step-06-dev`), with a 10 s lock timeout. Other test files may wait briefly on that lock.
- The step README's first prompt mentions a `DATABASE_URL` secret. This step replaces it with the Hyperdrive binding, which is what prompt 3 asks for, so the Worker never holds a database password.
- A `wrangler deploy --dry-run` bundle check was blocked by the permission prompt, so it wasn't run. The typecheck and the Vitest run (which bundles the same source) both pass.

## 10. Summary

**Done**
- Step 1: step-05 copied without README, NOTES, screenshots, node_modules, .wrangler, dist, .dev.vars or .env.*. The README is unchanged (`git status` shows it unmodified). Worker renamed to `learn-mcp-step-06`, `BETTER_AUTH_URL` to match, package renamed, `npm install` done. The first install hit a file-lock race on `/mnt/d` (my own two installs overlapping); a clean `npm ci` fixed it.
- Step 3: migrations 0005–0007 (SQL only); `forTenant` in `src/db/client.ts` with every tool moved onto it; `list_orders`, `get_sales_summary`, `create_order`; Hyperdrive bound in `wrangler.jsonc` with a placeholder id; the query check, role check and data matrix with all three planted bugs automated; new scripts `check:queries`, `check:roles[:prod]`, `db:migrate:prod`, `db:seed:prod`.
- `npm run typecheck` passes. `npm run check:queries` passes. `npm test`: every test that needs no database passes (static checks, planted-bug fixtures, input validation, auth and security suites), and the Neon tests skip with a reason.

**Waiting for you:** section 7, steps A to L. That covers the Neon branches, owner strings, the owner BYPASSRLS check, migrating dev, the connector password and `.env`, running the full tests, then prod migration, Hyperdrive, D1, secret, deploy and seed. Then the Claude/ChatGPT screenshots, NOTES.md, review and commit in GitHub Desktop.

**Next commands**
```bash
cd step-06-neon-production
npm run db:migrate:status && npm run db:migrate     # after A-C
npm run check:roles && npm test                     # after E
```
