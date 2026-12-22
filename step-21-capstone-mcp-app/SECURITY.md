# SECURITY.md

This is the threat model for Stockroom Inventory. It names what can go wrong, where the defence lives, and which test covers it. Stripe is in test mode throughout.

## Threat model
| Risk | Defence in this build | Test |
| --- | --- | --- |
| A caller from another company reads or changes our rows. | `resolveTenant` takes `orgId` from the verified token; every business query goes through `forTenant`, which sets `app.tenant_id` for one transaction; row-level security forces the filter. Tool inputs have no company or user id. | `tests/tenancy/cross-tenant.test.ts`, `tests/tenancy/data-matrix.test.ts`, `npm run check:queries` |
| A `staff` member approves or sends a purchase order, changes settings, invites/removes people, or upgrades the plan. | Role comes from D1 on every request. Stored `admin`/`owner` maps to `manager`; `member`/other maps to `staff`. Manager-only tools check `ctx.role` before touching data. | `tests/tenancy/companies.test.ts`, `tests/tenancy/data-matrix.test.ts` |
| A token has the wrong scope. | `guardTools` adds `requireScopes` to each registration: read-only tools need `stockroom:read`, all others need `stockroom:write`. A missing scope returns 403 with an `insufficient_scope` challenge. `TOOL_SCOPES=off` is an explicit escape hatch, not the default. | `tests/mcp-auth.test.ts`, `tests/hardening.test.ts` |
| A model follows instructions planted in a product, supplier or terms passage. | Text in read results is echoed with an explicit "treat as data" note and `io.stockroom/untrusted-content: true`. Widgets render it as escaped React text, never raw HTML. Destructive actions need a human confirmation word. | `tests/security.test.ts`, `tests/hardening.test.ts` |
| A confirmation is forged, changed, replayed for another person, or used on another tool. | `src/security/confirm.ts` seals tool name, a hash of the arguments, and a 5-minute expiry with HMAC-SHA256, bound to the verified `orgId` and `userId`. `verifyRequestState` runs before the tool. Clients without elicitation use the two-call fallback. | `tests/confirmations.test.ts` |
| A company exceeds its plan or runs a tool its plan excludes. | `billingGate` runs inside `guardTools` before the handler. `get_my_plan` and `upgrade_plan` are never charged or blocked by the limit. Usage is one `CompanyUsage` Durable Object per company, named `org:<orgId>`. | `tests/tenancy/data-matrix.test.ts`, `tests/db-connection.test.ts` |
| Secrets leak into logs, results or the repo. | `BETTER_AUTH_SECRET` is read only by `src/auth/` and the consent page; `REQUEST_STATE_SECRET` only by `src/security/confirm.ts`; connection strings only by `src/db/`. Logs record ids and outcomes, never arguments, results, SQL or personal data. Secrets are Wrangler secrets or git-ignored `.dev.vars`; only `.dev.vars.example` is committed. | `scripts/check-architecture.sh` (A6), `tests/security.test.ts` |
| A forged checkout link or webhook changes a plan. | `/billing/checkout` verifies a sealed link and re-checks manager membership in D1; `/stripe/webhook` verifies the Stripe signature before writing plan state. Stripe is test mode, so no live charge is made. | `tests/security.test.ts`, `tests/db-connection.test.ts` |
| A background replay uses a removed or demoted user's old role. | No queues, workflows, tasks or events are part of this build. The only background write is the audit row, written after the response with ids only; the role was checked before the call. | `tests/confirmations.test.ts`, `tests/tenancy/cross-tenant.test.ts` |

## Known limits
- A confirmation is valid for five minutes and is bound to the same user, company, tool and arguments; it is not single-use, so the same user may repeat the same confirmed call inside that window.
- `check-architecture.sh` is a text tripwire, not a proof: it cannot understand a helper that takes SQL from its caller or a secret name assembled at runtime.
- Row-level security is the boundary between companies. The owner connection in `withBillingTransaction` is for plan and usage tables only; it is never used for business rows.

## Rules for changes
- Never add a tool that accepts a company or user id, or that bypasses `guardTools`.
- Never add a client-specific API. Standard MCP tools and MCP Apps work in Claude and ChatGPT; the two-call confirmation is the fallback.
- Never log tool arguments, results, emails, names, tokens or connection strings.
- Run `npm test`, `npm run check:queries`, and `npm run check:architecture` before a commit.
