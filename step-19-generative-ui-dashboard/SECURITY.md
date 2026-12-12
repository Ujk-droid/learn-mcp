# Stockroom sales assistant: threat model and hardening (step 16)

This is the threat model for the server at `step-16-security-hardening`. For each risk it gives the fix and the test that proves it. Read with the MCP [security best practices](https://modelcontextprotocol.io/docs/tutorials/security/security_best_practices) and the [authorization security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization#security-considerations).

## Assets

| Asset | Where it lives |
| --- | --- |
| Each company's business data: customers, orders, products, prices, policies, playbook, reports | Neon (shared branch with row-level security, or a dedicated database) |
| Who belongs to which company, and their role | D1 (Better Auth) |
| Sign-in: sessions, OAuth clients, signing keys, access tokens | D1, encrypted with `BETTER_AUTH_SECRET` |
| Per-user state (drafts, rate limits) and per-company webhook subscriptions (with the client's `whsec_` secret) | Durable Objects `UserState` and `CompanyEvents` |
| Background work: imports, report runs, tasks, events | Queues, Workflows, `event_outbox` |
| Secrets: `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, the Hyperdrive connector strings, the owner connection strings (migration scripts only) | Wrangler secrets, Hyperdrive configs, git-ignored `.env*` files |
| The audit log | Neon `audit_log`, append-only |

## Attackers

1. **A user of another company.** They are signed in, with a valid token for their own company.
2. **A member of the same company** who tries admin-only actions.
3. **A removed or demoted user** whose token or background work is still in flight.
4. **An outsider who writes text the model will read:** a customer or product name in a CSV, a policy line, an event payload. This is prompt injection.
5. **A malicious or confused MCP client or model,** which can send any arguments, replay or change confirmations, or call a tool the user didn't ask for.
6. **Anyone on the internet,** with no token, a forged token, or a token for another server.
7. **A subscriber who points webhooks at internal addresses** (SSRF), or at someone else's endpoint (flooding).

## Entry points

- **`/mcp`:** tools, resources (widgets, skills), prompts, `tasks/*` and `events/*`.
- **Sign-in:** `/sign-in`, `/consent`, `/invite`, `/api/auth/*` and `/.well-known/*`.
- **Queue consumers:** order imports and events, with their dead-letter queues.
- **Workflow steps:** the sales report.
- **Outgoing webhook POSTs.**

## Top risks, ranked, with fix and proof

| # | Risk | Fix | Test that proves it |
| --- | --- | --- | --- |
| 1 | **Cross-company data access.** One company reads or writes another's data. | The company comes only from the verified token. `forTenant` sets it per transaction, row-level security is forced on every business table, and the connector has no `BYPASSRLS`. Names of DO, KV and queue items start with `org:<orgId>`. | `tests/tenancy/*` (the data matrix, cross-tenant, and isolation for imports, reports, tasks and events) |
| 2 | **A forged or misdirected token is accepted.** | `requireMcpAuth` checks the signature, **issuer**, **audience** (this server's `/mcp` only) and **expiry**, and answers **401** with a sign-in challenge. The user's token is never passed on to another service: Neon is reached as the connector role through Hyperdrive, and Workers AI through a binding. | `mcp-auth.test.ts` (another audience, a fake token), and `hardening.test.ts` "another issuer" and "expired token" |
| 3 | **A tool used beyond its scope.** | Per-tool scopes in `src/security/guard.ts`, using the SDK's `requireScopes`: `stockroom:read` for read-only tools and `stockroom:write` for the rest. A missing scope gets **403** with `insufficient_scope` and the scope named. The role (admin or member) is still checked in the database on every request, because a scope is granted once and outlives a demotion. | `hardening.test.ts` "a token without stockroom:write…" |
| 4 | **A destructive action without the user's consent:** an injected instruction, a confused model, or a replayed confirmation. | `src/security/confirm.ts`. `remove_member`, `clear_draft`, `update_company_playbook`, `add_policy_document` (when it replaces) and `cancel_sales_report` need the **user** to type a word the tool names. With **elicitation**, the tool returns `input_required` with a form and a sealed `requestState`. **Without** elicitation, two calls: a `confirmation_token`, then `confirm_text`. The seal is the SDK's `createRequestStateCodec`: HMAC-SHA256 with `REQUEST_STATE_SECRET`, a 5-minute expiry and a constant-time check. **What it binds:** company and user from the verified token (`bind`), plus the tool name and a SHA-256 of the arguments (in the payload). Forms ask only for the word, never for a password, token or payment details. | `confirmations.test.ts`: missing, wrong word, changed, expired, other details, other tool, another admin of the same company, **a user of another company replaying it**, both ways |
| 5 | **Prompt injection** through outsider-written text. | Read tools end with an *untrusted-content* note and `_meta["io.stockroom/untrusted-content"]`. The server never acts on stored text. Destructive tools need the user's typed confirmation (risk 4). Widgets render text with React, which escapes it, and use no raw HTML. | `hardening.test.ts` "an injected instruction in imported data…" and "a customer name with an instruction…" |
| 6 | **Authority at run time:** a removed or demoted user's background work keeps acting. | Every queue message, Workflow run, task and event carries the tenant envelope. Right before each consequential action, the handler re-reads that user's membership and role in D1: the import (admin), the report's approval and publish steps, a task's answer, and each webhook delivery (admin). Bookkeeping with nobody behind it runs as a service identity that can only write its own records. | `imports-isolation`, `reports-isolation`, `tasks-isolation` and `events-isolation` (removal **and** demotion mid-run) |
| 7 | **SSRF and flooding through webhooks.** | https on port 443 only, with no credentials in the URL. Local names and every private or reserved IP are refused (IPv4, IPv6, mapped and NAT64), checked against every A and AAAA record at subscribe time **and again at each delivery**. Redirects are never followed. A challenge-echo verification runs before the first delivery. Subscribing is admin only. | `events.test.ts` "the callback URL check…" and "refuses unsafe or unproven endpoints…" |
| 8 | **Oversized or malformed input.** | Every tool's input is a strict Zod schema (unknown keys refused) with lengths, ranges, enums and formats. CSV imports are capped by size, rows and lines per order. Policies are capped by rules and characters. `events/*` and `tasks/*` params are validated. The SDK caps the request body. | `imports.test.ts`, `search.test.ts`, `orders.test.ts`, `tenancy/data-matrix.test.ts` (unknown arguments such as `org_id` refused), `events.test.ts` (bad names, arguments and cursors) |
| 9 | **Secrets leak** into code, logs, errors or tool results. | Secrets live only in Wrangler secrets, Hyperdrive and git-ignored files, and `.dev.vars.example` holds placeholders. Logs carry ids and error *names* only, never rows, SQL, connection details or arguments. `check:queries` refuses log calls that look like rows or SQL. Database errors reach the model as a fixed message. | `hardening.test.ts` "secrets never appear in logs or tool results", `security.test.ts` "secret handling" |
| 10 | **Abuse by volume.** | Per-user write limit in `UserState` (20 writes a minute) on every write tool, `tasks/update` and `events/subscribe`. Reads are paginated and capped. At most 20 webhook subscriptions per company. Better Auth rate-limits sign-ins per IP. | `user-state.test.ts` (the limit), `events.test.ts` |
| 11 | **No record of who did what.** | `audit_log` in Neon records every tool call: company, user, tool, time, outcome, duration and request id, and never arguments or results. It is append-only for the app (no UPDATE or DELETE grant), under row-level security, and written after the response with `waitUntil`. | `hardening.test.ts` "the audit log…", plus `tests/matrix.ts` (can't plant rows in or rewrite another company's log) |
| 12 | **Sign-in flow abuse:** CSRF, open redirects, consent skipping. | Origin checks, registered redirect URIs only, a signed consent link, and consent required for self-registered clients. | `security.test.ts` |

## Secrets and how to rotate each one

| Secret | Where | Rotate |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Wrangler secret, shared by steps 14 to 20 because they share step 14's D1 (`~/.stockroom-step14-secret`) | Write a new value to the file, then `wrangler secret put` it on **every** step 14+ Worker. Existing sessions are signed out, and users sign in again. |
| `REQUEST_STATE_SECRET` | Wrangler secret, from step 16 (`~/.stockroom-request-state-secret`) | `wrangler secret put` a new value. Confirmations still pending (at most 5 minutes old) become invalid, and users are simply asked again. |
| The Hyperdrive connector strings | Hyperdrive configs | Change the `stockroom_app` password in Neon, then `wrangler hyperdrive update <id> --connection-string …` (typed into the terminal, never into a file). |
| The owner strings for migrations | git-ignored `.env.step-11*` and `.env.tenant-enterprise*` | Reset the owner password in the Neon console, then update the files. |
| A client's `whsec_` webhook secret | `CompanyEvents` (per company) | The client calls `events/subscribe` again with a new secret. |

## Known limits (written down rather than hidden)

- **No IP pinning:** a Worker can't pin a webhook connection to the IP it checked. Cloudflare's own blocking of private ranges covers the short window between the check and the connection.
- **Confirmations can be reused for 5 minutes:** a confirmation can be replayed **by the same user, for the same arguments,** within its 5 minutes. Every confirmed action here is idempotent, so a replay changes nothing more.
- **The `TOOL_SCOPES` escape hatch:** setting it to `"off"` in `wrangler.jsonc` turns the scope check off, for a client that can't step up to the new scopes. Role checks and row-level security stay on either way.
