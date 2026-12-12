**Live MCP URL:** https://learn-mcp-step-17.uzma-mcp.workers.dev/mcp

# Step 17 notes: Testing and Observability

Stockroom's MCP server now includes structured observability logs and tracing spans, an automated architecture boundary check (`A1`–`A10`), a 30-prompt evaluation suite, and CI test execution against an ephemeral pgvector database.

## What I built

- **Structured logs & traces (`src/observability/trace.ts` & `src/security/guard.ts`):** Emits one structured JSON log entry per tool call (`tool`, `company`, `user`, `request id`, `duration`, `outcome`, and `error type`—never arguments, results, or secrets) along with spans (`tool <name>`, `db.transaction`, `queue.send`, `workflow.*`) and Workers Logs/traces enabled in `wrangler.jsonc`.
- **Observability guide (`OBSERVABILITY.md`):** Documents recorded telemetry fields, Cloudflare dashboard inspection paths, and symptom-to-diagnostic lookup guidance.
- **Architecture boundaries & checker (`ARCHITECTURE.md` & `scripts/check-architecture.sh`):** Defines architectural rules (`A1`–`A10`) enforced via `npm run check:architecture`, reporting the violated rule, file, and line number on failure.
- **Evaluation suite & CI (`evals/prompts.json`, `scripts/evals.ts`, `.github/workflows/step-17.yml`):** Adds the 30-prompt eval dataset, `npm run evals` runner (`evals/results.md`), `evals/manual-pass.md`, observability/eval unit tests, and CI test automation using a disposable pgvector instance without touching production/Neon data.

## Resources

- **Own / new:** `src/observability/trace.ts`, `OBSERVABILITY.md`, `ARCHITECTURE.md`, `scripts/check-architecture.sh`, `evals/prompts.json`, `scripts/evals.ts`, `evals/manual-pass.md`, `tests/observability.test.ts`, `tests/eval-prompts.test.ts`, and `.github/workflows/step-17.yml`.
- **Shared / reused:** Step 14 D1 auth database (`BETTER_AUTH_SECRET`), `REQUEST_STATE_SECRET`, and `step-11` / `step-11-dev` database branches.

## Tests

- Verified `npm run check:architecture`, typecheck, and `check:queries` locally, including boundary enforcement (`A3` driver import check) and observability/eval prompt tests.
- Full test suite and CI checks run via `.github/workflows/step-17.yml` against a throwaway pgvector database.

## In my own words

- **Why structured observability and architecture checks matter:** When a tool call fails or runs slowly in production, structured logs and spans show where time or errors happen without exposing sensitive payloads, while architecture rules keep database and security boundaries from drifting as the codebase grows.

## Reflection

- **What I learned:** Combining safe, payload-free logs/traces with automated boundary and eval checks makes debugging and refactoring much safer across multi-tenant tools.
- **What was hard and how I solved it:** Keeping observability output free of sensitive arguments/results while capturing useful spans (`tool`, `db.transaction`, `queue.send`, `workflow.*`) and repeatable eval checks required clear guardrails in `guard.ts` and `trace.ts`.
- **What I'll learn next:** Moving directly to Step 18 (`step-18-deploy-and-test`) to deploy staging and production environments, validate rollback procedures, and run cross-client checks.
