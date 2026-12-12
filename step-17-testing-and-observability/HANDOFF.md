# Step 17 handoff: testing and observability

Live URL after deploy: https://learn-mcp-step-17.uzma-mcp.workers.dev/mcp

## What was built

- **Structured logs and traces** (`src/observability/trace.ts`, applied to every tool by `src/security/guard.ts`):
  - one JSON log line per tool call: tool, company, user, request id, duration, outcome and error type, never arguments, results or secrets;
  - custom spans: `tool <name>`, `db.transaction`, `queue.send` and `workflow.*`;
  - Workers Logs and traces turned on in `wrangler.jsonc` (kept 7 days).
- **`OBSERVABILITY.md`:** what is recorded, where to find it in the dashboard, and a "symptom → where to look" table.
- **`ARCHITECTURE.md`:** ten boundaries (A1 to A10), marked **PROPOSED**. You decide each one (see below).
- **`scripts/check-architecture.sh`** (`npm run check:architecture`): it fails naming the rule, the file and the line, and exits 2 (never 0) if a folder is missing.
- **The eval set:**
  - `evals/prompts.json`: 30 prompts from a manager and from staff, each with the expected tool, arguments and widget;
  - `scripts/evals.ts` (`npm run evals`): a choice-only run plus a short read-only connector run, written to `evals/results.md`;
  - `evals/manual-pass.md`: the table for the manual pass in Claude and ChatGPT (first pass and final).
- **New tests:**
  - `tests/observability.test.ts`: the log line of real tool calls, and that it carries no data;
  - `tests/eval-prompts.test.ts`: every expected tool and widget in the eval set exists on the server.
- **CI:** `.github/workflows/step-17.yml`. On every push it runs:
  - the architecture check, the query check and the typecheck;
  - the retrieval eval;
  - the **whole test suite, including the cross-tenant suite**, against a throwaway pgvector database (no secrets, and Neon is never touched);
  - only the enterprise-database tests skip in CI, and they say why.
- `.dev.vars.example` now lists the eval's optional variables (as placeholders).

## Test results

- **Locally:** RESULTS_PLACEHOLDER
- The architecture check, typecheck and `check:queries` pass.
- **The deliberate driver import** (for NOTES.md). I added `import { Client } from "pg";` to `src/tools/answer-business-question.ts` and ran the check, then restored the file (it's byte-identical to before):

  ```text
  BROKEN A3 only src/db/ imports the database driver
    src/tools/answer-business-question.ts:1: import { Client } from "pg"; // DELIBERATE: architecture check demo, to be undone

  Architecture check FAILED: 1 line(s) cross a boundary in ARCHITECTURE.md.
  Move the code behind the module that owns it, or change the rule in ARCHITECTURE.md in a SEPARATE commit first.
  exit 1
  ```

  The README asks you to see this yourself: repeat it and paste your own output into NOTES.md.
- **CI hasn't run yet.** It runs when you push. If the "Tests" job fails in CI but passes locally, send me the log.

## Deploy block (run from `step-17-testing-and-observability`)

Step 17 reuses step 14's D1 and the shared Neon branches (as in steps 15 and 16). Its own KV namespace and queues already exist.

```bash
# 1. Production migrations (no new one in step 17; this is a no-op if step 16's 0017 is already applied)
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:migrate:all:prod

# 2. Secrets FIRST (the first one creates the Worker); both are piped from private files, never printed
npx wrangler secret put BETTER_AUTH_SECRET < ~/.stockroom-step14-secret
npx wrangler secret put REQUEST_STATE_SECRET < ~/.stockroom-request-state-secret

# 3. Deploy
npm run deploy
```

Then add the connector in Claude and in ChatGPT, and sign in with your step 14 accounts.

## After deploy

1. **Generate some traffic:** make a few tool calls from Claude and from ChatGPT. Include one that is refused (for example, a member changing settings) and one destructive tool (so you see `needs_confirmation`).
2. **Logs, traces and metrics:** open **Workers & Pages → learn-mcp-step-17 → Observability**.
   - Filter on `event = "tool_call"`.
   - Open one trace and find `tool <name>` and `db.transaction`.
   - Screenshot the trace for the checklist.
3. **Manual eval pass:** fill in `evals/manual-pass.md` in claude.ai (or Desktop) and in ChatGPT.
4. **Automated eval (optional, costs a few cents):**
   - Sign in with the MCP Inspector (`npx @modelcontextprotocol/inspector`, connect to the live `/mcp` URL), then copy the access token it shows.
   - Then run:

     ```bash
     EVAL_MCP_TOKEN='<paste>' npm run evals
     ```

   - Paste the token only into your own terminal, never into chat or a file.
   - It needs `ant auth login` or `ANTHROPIC_API_KEY` in `.dev.vars`.

## Needs your decision

1. **The architecture rules A1 to A10:** keep, change or drop each one, and record your decision in NOTES.md. All of them pass on today's code. If you change a rule, do it in a separate commit from any code change.
2. **The automated eval or the manual pass only:** there's no Anthropic API key in `.dev.vars`. If you have no Claude API credits, the checklist accepts a complete manual pass (all 30 prompts in both clients, first and final results) plus the reason in NOTES.md (the Quratulain Zero-Cost AI Workflow).
3. **Tool overlaps the eval may show:** `list_recent_events` and `get_sales_summary` can both answer "how did we do this week?", and `start_sales_report` and `generate_sales_report` both build a report. After the eval, decide whether to merge, rename or keep each pair. I haven't changed any tool.

## Commit

Commit `step-17-testing-and-observability/` and `.github/workflows/step-17.yml` (from GitHub Desktop: the terminal token can't push workflow files). Leave out HANDOFF.md if you don't want it in the fork.
