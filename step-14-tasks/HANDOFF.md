# Step 14 handoff: the sales report as an MCP Task

Live URL after deploy: https://learn-mcp-step-14.uzma-mcp.workers.dev/mcp

## What was built

- **The Tasks extension** (`io.modelcontextprotocol/tasks`, spec `ext-tasks/specification/2026-07-28/tasks.md`), written by hand because SDK 2.4.0 has no server-side helper (`src/tasks/`):
  - advertised in `server/discover`;
  - `tasks/get`, `tasks/update` and `tasks/cancel`, on every request's server;
  - a task is only returned to a client that declares the extension on that request.
- **`generate_sales_report({ from_year, to_year?, confirm_size? })`**:
  - A client that declares Tasks gets a `CreateTaskResult` (`resultType: "task"`). Its task ID is the Workflow instance ID, a random UUID that can't be guessed.
  - Any other client gets the plain fallback: a `run_id` to follow with `get_report_status`. For more than one year, a first call reports the size and nothing starts until a second call with `confirm_size: true`.
- **Task lifecycle, mapped from Neon plus the Workflow instance:**
  - `working`: `statusMessage` carries the progress ("Reading orders (page 2 of 3)").
  - `input_required`: a report over more than a year asks with one `elicitation/create` form that states the size. The Workflow waits on `step.waitForEvent` for up to 1 day, and `tasks/update` delivers the answer.
  - `completed`: the report is the result. A refusal before the report is `completed` with `isError`.
  - `failed`: a step kept failing; `error` is `-32603`.
  - `cancelled`: by `tasks/cancel` or `cancel_sales_report` (which **terminate** the Workflow instance), or by a declined or unanswered size question, or because the starter was removed.
- **Ownership checks:** every `tasks/*` call looks the task up in Neon under the caller's row-level security first. Another company's ID gets the same `-32602 "Task not found"` as a made-up one.
  - **Update:** only the user who started the task may answer.
  - **Cancel:** the starter or a company admin.
  - **Authority at run time:** when the size answer arrives, the Workflow re-reads in D1 that the starter is still a member. If not, the task is cancelled and reads nothing more.
- **Fallback tools:** `start_sales_report`, `get_report_status` and `approve_report` are kept. The new `cancel_sales_report` is the fallback for `tasks/cancel`. `get_report_status` now also shows `awaiting_confirmation`, `cancelled`, a progress message and page progress.
- **TaskStatus widget** (`ui://stockroom/task-status.html`), on `get_report_status` and `generate_sales_report`:
  - while running: the progress bar, a refresh every 3 seconds and a Cancel button;
  - once saved: the report.
- **Reports across years:** months are now keyed `"YYYY-MM"` (`best_month.month` is a string).
- **Migration `0015_report_tasks.sql`:** additive only, one new table under forced RLS. `sales_reports` is not changed. It is applied to step-11-dev and the enterprise dev database, **not yet to prod**.
- **Resources:**
  - created: D1 `learn-mcp-step-14-auth` (the last free D1 slot, with auth migrations applied remote and local), KV `learn-mcp-step-14-tenant-cache`, and queues `learn-mcp-step-14-order-imports(-dlq)`;
  - created on deploy: the Workflow `learn-mcp-step-14-sales-report`;
  - reused: both Hyperdrive configs and the `step-11` / `step-11-dev` branches.
- **CI:** `.github/workflows/step-14.yml`.

Two SDK facts found while testing, worth knowing:
- The SDK moves `tasks/update`'s `inputResponses` into `ctx.mcpReq.inputResponses`.
- The SDK itself answers a `tasks/*` call from a client that didn't declare the extension, with `-32021` and HTTP 400.

## Test results

- New and changed files: **13/13** (`tasks.test.ts`, `tenancy/tasks-isolation.test.ts`), after fixing those two SDK facts. Also `report-summary`, `reports`, `reports-isolation` and `widgets` all passed.
- **Full run: 28 files, 353 passed, 1 skipped, 0 failed** (47 minutes). The skipped test is the one that only runs when the enterprise database can't be reached.
- Typecheck (including the widgets) and `check:queries` both pass.

## Client support

The [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) shows no Tasks support in Claude or ChatGPT yet. There, the model uses the fallback tools, with the TaskStatus widget. The task path is proven by the JSON-RPC tests. Record this in NOTES.md.

## Deploy block (run from `step-14-tasks`)

```bash
# 1. Production migration: adds report_tasks to the step-11 branch and the enterprise database (additive only)
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:migrate:all:prod

# 2. The secret FIRST (this creates the Worker). Written once to a private file that
#    steps 15 and later reuse with the same D1, then piped from it, never printed.
[ -s ~/.stockroom-step14-secret ] || (umask 077; openssl rand -base64 48 | tr -d '\n' > ~/.stockroom-step14-secret)
npx wrangler secret put BETTER_AUTH_SECRET < ~/.stockroom-step14-secret

# 3. Deploy (creates the Workflow learn-mcp-step-14-sales-report)
npm run deploy

# 4. After signing up on step 14: every user's email and company id
npx wrangler d1 execute learn-mcp-step-14-auth --remote --command "SELECT u.email, m.organizationId, o.name FROM \"user\" u JOIN member m ON m.userId = u.id JOIN organization o ON o.id = m.organizationId"

# 5. Seed and embed each company (replace <orgId>; use riverside for the second company)
npm run db:seed:prod -- --org <orgId>
npm run embed:prod -- --org <orgId> --policies fern-valley --products
```

Step 14 has a new D1, so accounts from steps 11 to 13 don't exist here: sign up again.

## Needs your decision

- **Nothing blocking.**
- **The secret file is written only once.** Line 2 creates `~/.stockroom-step14-secret` only if it doesn't exist yet, so running it again is safe. Steps 15 to 19 pipe the same file into their own Workers, because they share this D1.
