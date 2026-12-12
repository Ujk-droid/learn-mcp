# Stockroom sales assistant: architecture boundaries (step 17)

When coding agents write most of the code, nobody reads every line, so the shape of the server is the control (book lesson 15.10). These are its boundaries. `scripts/check-architecture.sh` (`npm run check:architecture`, run in CI on every push) fails any change that crosses one, and names the rule, file and line.

> **Status: PROPOSED by Claude from what the code does today. You decide each rule.** Each one passes on today's code. For each rule, keep it, change it or drop it, and record your decision in NOTES.md. Change a rule and the code it governs in **separate** commits: an agent may propose a rule change, but never in the same change as the code it would allow.

## The modules

| Folder | Owns |
| --- | --- |
| `src/db/` | The database driver, connections through Hyperdrive, **transactions**, and **setting the tenant** (`forTenant` in `client.ts`). |
| `src/tenant/` | Who the caller is (`context.ts`), membership and roles (`members.ts`), the tenant envelope for background work, **every KV key and Durable Object name** (`keys.ts`), and per-company settings, the only KV user. |
| `src/auth/`, `src/pages/` | Better Auth, sign-in, consent and invite pages. The only readers of `BETTER_AUTH_SECRET`. |
| `src/security/` | Confirmations (the only reader of `REQUEST_STATE_SECRET`) and the per-tool guard: scopes, the untrusted-text note, the audit log, spans and the tool-call log line. |
| `src/observability/` | The log line and span helpers. Ids, names, numbers and error types only. |
| `src/tools/` | Tool definitions: schemas, descriptions and annotations. They call the other modules and never reach a store directly. |
| `src/events/`, `src/tasks/`, `src/reports/`, `src/imports/`, `src/state/`, `src/search/`, `src/skills/`, `src/sales/` | One feature each. They use `forTenant` for Neon and the tenant helpers for names. |
| `widgets/` | React screens bundled into `ui://` resources. They run in the host's sandboxed iframe and reach the server only through MCP Apps calls. |

## The rules

| # | Rule | Why | Checked by search? |
| --- | --- | --- | --- |
| A1 | **Only `src/db/` opens, commits or rolls back a transaction.** | All or nothing per tool call, with the tenant set inside it. A second place to open one is a second place to forget the tenant. | Yes: SQL `BEGIN`, `COMMIT` and `ROLLBACK` |
| A2 | **Only `src/db/client.ts` sets the tenant** (`set_config('app.tenant_id', …)`). | Row-level security is only as good as the one place that sets the company, from the verified context, per transaction. | Yes: `set_config` |
| A3 | **Only `src/db/` imports the database driver** (`pg`). Tools, resources and widgets never do. | A tool with its own client can skip `forTenant`, and with it the tenant and row-level security. | Yes: the import |
| A4 | **Durable Object names come only from `tenantObjectName`**, never from tool input, a random id or a string id. | `org:<orgId>:user:<userId>` from the verified context is what keeps one company's drafts and subscriptions away from another's. | Yes: `idFromName` and `getByName` need `tenantObjectName` on the line; `idFromString` and `newUniqueId` are refused |
| A5 | **Only `src/tenant/` uses the KV cache**, with keys from `tenantKey`. | KV keys start with the company. One owner means one key format. | Yes: `TENANT_CACHE.` |
| A6 | **Secrets are read only where they are used:** `BETTER_AUTH_SECRET` in `src/auth/` and the consent page; `REQUEST_STATE_SECRET` in `src/security/confirm.ts`; connection strings in `src/db/`. | Fewer readers, fewer places to leak one into a log or a result. | Yes: the names |
| A7 | **No tool input schema has a company or user id field** (`org_id`, `orgId`, `user_id`, `userId`, `organizationId`, `tenant_id`). | The company and user come only from the verified token (AGENTS.md, Multi-tenancy). A field for them invites the model to pick one. | Yes: such a field followed by `z.` in `src/tools/` |
| A8 | **Widgets never import server code from `src/`.** | They run in the browser, in the host's iframe: server code there would leak its logic and break the bundle. | Yes: a relative import reaching `src/` |
| A9 | **Logs and spans carry ids, names, numbers and error types only:** never SQL, arguments, results, emails, names or secrets. | Logs are kept 7 days and read by more people than the database. | **No.** Covered by `npm run check:queries` (log calls that look like rows or SQL) and the `hardening` and `observability` tests |
| A10 | **Every tool goes through the guard:** tools are registered only in `src/tools/`, and `createServer` calls `guardTools` before it registers any, so each one gets scopes, the untrusted note, the audit row, its span and its log line. | One place, so a new tool can't forget them. | Yes: where `registerTool` and `registerAppTool` appear, and the order of lines in `src/server.ts`. The `observability` test checks the log line of real calls |

## What the check cannot catch

It reads text: see the header of `scripts/check-architecture.sh`. A rule broken indirectly (a helper that takes SQL from its caller), a name or a key built at run time, a dynamic `import()`, or a mistake **inside** an allowed file all pass the check. Those are what the type checker, the tests and the cross-tenant suite are for.
