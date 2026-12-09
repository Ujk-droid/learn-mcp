**Live MCP URL:** https://learn-mcp-step-06.uzma-mcp.workers.dev/mcp

# Step 06 notes: production data tools on Neon

## What's in this step

- **Branches:** `step-06` is the production branch. `step-06-dev` (made from it) is for migrations, experiments and tests. Step 05's branches are untouched, so step 05 keeps working while it is graded.
- **Two roles:**
  - The **owner** (`neondb_owner`) owns the tables and runs migrations and seeds, from my machine only. On Neon it can skip row-level security, so it never serves a request.
  - The **connector** (`stockroom_app`) is the only role the Worker connects as. It can read and write business rows and nothing else.
- **New tools:**
  - `list_orders`: filters by date range, customer and product, with cursor pagination.
  - `get_sales_summary`: totals by month, product, category or customer.
  - `create_order`: strict validation; inserts the order and its lines in one transaction, copying the current price into `unit_price`.
  - The tools carried over from step 05 are `answer_business_question`, `compare_designs`, `describe_schema` and `list_company_members`.

## What we built

### Row-level security: ENABLE and FORCE (migration 0006)

- Every business table (`categories`, `customers`, `products`, `orders`, `order_items`) and `staging.flat_sales` has row-level security **enabled** and **forced**. FORCE applies the policies to the table's owner too, so no role we use can skip them by accident.
- Each table has one policy, `tenant_isolation`, `FOR ALL TO stockroom_app`, with both:
  - `USING (org_id = current_setting('app.tenant_id', true))`: which rows a query may see, update or delete;
  - `WITH CHECK (org_id = current_setting('app.tenant_id', true))`: which rows it may write.
- With no company set, `current_setting(..., true)` is NULL and matches no row, so a query outside a company's transaction sees **nothing**. It fails closed.
- The staging scratch tables from 1NF and 2NF have RLS forced and no policy, so they show nothing to the connector even if a grant were added by mistake.

### The connector role `stockroom_app` (migration 0005)

- It is created in SQL, not in the Neon console, because console roles are put in `neon_superuser`, which can skip RLS.
- It is created `NOLOGIN` with no password, because migrations are committed to my public fork. I set its password by hand in the Neon SQL Editor on each branch.
- Neon's owner isn't a superuser, so it may not even write `NOSUPERUSER`, `NOREPLICATION` or `NOBYPASSRLS`. The role relies on Postgres's defaults instead, and the migration then **checks** that it isn't a superuser, can't bypass RLS, replicate or create roles or databases, and isn't in `neon_superuser`. If any of those is wrong, the migration stops and rolls back.
- Grants: `SELECT, INSERT, UPDATE, DELETE` on the five business tables, and `SELECT` only on `staging.flat_sales`. There is no `TRUNCATE`, no grant on the migration bookkeeping table and nothing on future tables.
- Migration 0007 closes the gaps RLS doesn't cover (book lesson 19.10): neither role may `TRUNCATE`; `EXECUTE` on functions is revoked from `PUBLIC`, including for future functions; and `npm run check:roles` fails if the connector can reach a `SECURITY DEFINER` function, a view that isn't `security_invoker`, or a materialized view.

### `forTenant()` with a transaction-local `set_config` (`src/db/client.ts`)

Every tool call that touches sales data goes through one helper, `forTenant(ctx, fn)`:

1. It opens a connection through Hyperdrive as `stockroom_app`.
2. It starts **one** transaction (`BEGIN READ ONLY` for tools that only read).
3. It runs `SELECT set_config('app.tenant_id', $1, true)` with the company from the verified token, passed as a parameter. `true` means this transaction only: at `COMMIT` or `ROLLBACK` the setting disappears, so a pooled connection never carries one company into the next request.
4. It runs the tool's queries, with the company always bound as `$1` (`WHERE org_id = $1`), then commits, or rolls back on any error.

That gives two locks: the RLS policy, and the `WHERE org_id = $1` in every query. A bug has to break both to leak data. `npm run check:queries` makes sure only `src/db/client.ts` may import `pg`, read the `HYPERDRIVE` binding or call `set_config`.

### Hyperdrive with caching disabled

- Hyperdrive is Cloudflare's connection pool in front of the `step-06` branch, bound as `HYPERDRIVE` in `wrangler.jsonc`. The Worker gets its connection string from the binding; no database string is stored in the Worker.
- **Query caching is off** (the config was created with `--caching-disabled`). A cache keys on the SQL text and its parameters, not on the company set by `set_config`, so a cached answer for one company could be handed to another.
- Locally, `wrangler dev` and `npm test` don't use Hyperdrive in the cloud. They connect to `step-06-dev` as the connector, through the local Hyperdrive string in `.env`, which is git-ignored.

### Connect-only retry

- **The problem:** tests from my machine in Pakistan to Neon in us-east-2 failed on different tests each run, with `Connection terminated unexpectedly`. The handshake takes about 250–290 ms here, and a connect attempt sometimes gave up just before the reply arrived. Neon's host also has IPv6 addresses, which my WSL2 setup can't reach.
- **The fix in `forTenant`:**
  - Each connect attempt has a 10 second limit.
  - A failed **connect** is retried with growing pauses (0.5 s, 1 s, 2 s, 4 s).
  - Only the connect is retried, because no SQL has run yet, so nothing can happen twice. A query is **never** retried, because it may already have changed data.
- **How many tries:** `DB_CONNECT_ATTEMPTS` is 2 in production (`wrangler.jsonc`) and 5 in tests (`vitest.config.ts`) and `wrangler dev` (`.dev.vars`). The code keeps it between 1 and 5.
- Logs keep only the error code and the attempt number, never a host or connection string.

## Tests

Run with `npx vitest run --fileParallelism=false --maxWorkers=2` against `step-06-dev`:

**133 / 133 passed** (8 test files).

- **Data matrix** (`test/data-matrix.test.ts`, book lesson 19.12): acting as one company, against every table and every tool:
  - reads with no company set see nothing, and no company sees another's rows;
  - writes into another company are refused;
  - 50 rounds on one pooled connection never carry a company over;
  - 50 pairs of concurrent calls each get their own company's answer.
- **The three planted bugs, each caught**, inside a transaction that is always rolled back:
  1. A query with no `WHERE` clause. RLS still holds it; with RLS also turned off, the matrix catches the leak.
  2. A policy without `WITH CHECK`. The role check catches it; with `WITH CHECK (true)`, the matrix catches one company writing into another.
  3. A query outside `forTenant` that sets the company for the whole connection. It leaks to the next query, and the matrix catches it.
- **Static checks:** `npm run check:queries` passes (25 source files, 7 migrations), and so does the typecheck.
- **Role check:** `npm run check:roles` passes on `step-06-dev`.

## Screenshots

Paging through orders and creating an order in Claude:

![Claude](claude.png)

The same in ChatGPT:

![ChatGPT](chatgpt.png)

## In my own words
### RLS and connector role

If the clerk (our code) makes a mistake and asks to open someone else's account, it still can't be opened, because the database checks too. And even if someone reaches the server through the cashier account (the connector role), they can't change the structure of the database, only work with their own company's rows.

### Hyperdrive cache

Hyperdrive can keep a kind of cache inside it. That's why we turned its caching off, so every time a fresh query runs and nobody's data gets shared with anyone else.

### Transactions

If a transaction is left half-done, our account won't lose the money for good, and the money won't reach the other person either. And once the transaction goes through after we click, the work is done.

## Reflection

- What I learned: I also know about databases, that every company has its own data. It means a separate building has a separate gate.
- What was hard and how I solved it: Nothing was hard; every step is clearing my concepts.
- What I'll learn next: Next, I want to learn how logout, two-factor authentication and forgot password are added to a connector. Every other step is clearing my concepts.
