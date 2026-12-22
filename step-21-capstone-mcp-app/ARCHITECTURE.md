# ARCHITECTURE.md

Stockroom Inventory is one Worker, `learn-mcp-step-21`, serving MCP at `/mcp`. `createMcpHandler` is created once per isolate; `createServer(tenant)` builds a new `McpServer` for each verified request, so no request data lives in Worker memory. Business data lives in Neon, auth data in D1, and small caches and settings in KV.

## Request path
1. `src/index.ts` routes `/api/auth/` and `/.well-known/` to Better Auth, the sign-in/consent/invite pages to `src/pages/`, and Stripe test-mode callbacks to `src/billing/`.
2. `requireMcpAuth` verifies the bearer token; `resolveTenant` in `src/tenant/context.ts` reads membership and role from D1 on every request and maps stored `admin`/`owner` to `manager` and everything else to `staff`.
3. `tenantFrom(authInfo)` carries the verified `orgId`, `userId`, role and tier into `createServer`. Tool inputs never name a company or user.
4. `src/server.ts` installs `verifyRequestState`, calls `guardTools(server, tenant)` first, then registers the inventory, supplier, purchase-order, dashboard, company and billing tools.
5. `src/security/guard.ts` applies scopes (read tools need `stockroom:read`; write tools need `stockroom:write`), the plan gate, the untrusted-text note, one log line, one span, and one audit row per call.
6. `src/db/client.ts` is the only way into Neon: the connector role, one transaction per call, `app.tenant_id` set with `set_config(..., true)` from the verified tenant, and row-level security enforced on every business table.

## Boundaries
| Rule | Boundary | Enforced by |
| --- | --- | --- |
| A1 | Only `src/db/` opens, commits or rolls back a transaction. | `scripts/check-architecture.sh` |
| A2 | Only `src/db/client.ts` sets the tenant with `set_config`. | `scripts/check-architecture.sh` |
| A3 | Only `src/db/` imports a database driver. | `scripts/check-architecture.sh` |
| A4 | Durable Object names come only from `tenantObjectName` in `src/tenant/keys.ts`; the only object is `CompanyUsage`, named `org:<orgId>`. | `scripts/check-architecture.sh` |
| A5 | Only `src/tenant/` reads or writes the KV cache, with keys from `tenantKey`. | `scripts/check-architecture.sh` |
| A6 | `BETTER_AUTH_SECRET` is read only by `src/auth/` and the consent page; `REQUEST_STATE_SECRET` only by `src/security/confirm.ts`; connection strings only by `src/db/`. | `scripts/check-architecture.sh` |
| A7 | No tool input has an `org_id`, `orgId`, `tenant_id`, `userId` or equivalent field. | `scripts/check-architecture.sh` |
| A8 | Widgets never import server code; they render `structuredContent` in a sandboxed iframe. | `scripts/check-architecture.sh` |
| A9 | Every business row carries `org_id`; shared-tier companies use row-level security. | `npm run check:queries` and the cross-tenant tests |
| A10 | Tools are registered only from `src/tools/`, after `guardTools(server, tenant)` runs. | `scripts/check-architecture.sh` |

## Module map
- `src/tenant/`: context, tier, key helpers and settings cache. The company comes from the token, never from a tool argument.
- `src/db/`: `forTenant` and `withTransaction` for business data; `withBillingTransaction` uses the owner connection only for plan/usage tables.
- `src/auth/` and `src/pages/`: Better Auth sign-in, OAuth consent, scopes and invites.
- `src/security/`: `guardTools` and sealed, single-company `requestState` confirmations.
- `src/tools/`: Zod-validated tool definitions with short text plus structured content.
- `src/search/`: supplier-terms passages and `bge-m3` embeddings in Neon, queried under the same row-level security.
- `src/billing/`: plan cache, usage gate, `CompanyUsage` Durable Object and Stripe test-mode checkout/webhook.
- `src/widgets/resources.ts` and `widgets/`: `ui://` MCP Apps resources and their React screens: stock table, reorder form, PO card, dashboard and my plan.
- `src/observability/trace.ts`: structured logs and spans; never arguments, results or personal data.

`npm run check:architecture` fails a change that crosses one of these boundaries. Change a rule and the code it governs in separate commits.
