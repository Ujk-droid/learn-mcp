# Tenancy decision record: Stockroom sales assistant (step 07)

> **Status:** draft by Claude for review. The decision and design are written, and section 6 holds the test results from `step-07-dev` and the dedicated database's `dev` branch, plus a production check.

## 1. The ask

Stockroom is signing many small distributors on a shared plan, plus one large retailer that insists on its own database and its own sign-in. One deployment must serve them all, and a single leak between companies would end the business.

## 2. The three isolation models

| | Shared schema + RLS (pool) | Schema per tenant (bridge) | Database / Neon project per tenant (silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row carries `org_id`, and forced RLS filters every query to the company set for the transaction. A bug must break both the `WHERE org_id = $1` and the policy to leak. | Separate tables per company, still in one database. A wrong `search_path` reads the wrong company's tables. | Physical. Another company's rows aren't in the database at all. With its own Neon project, it also has its own roles and passwords. |
| **Cost** | Lowest: one database and compute for everyone. | Low, but the catalog grows with every company. | Highest: one compute, Hyperdrive config and set of credentials per company. |
| **Migrations** | Run once. | Run once per schema: N times, and they can drift. | Run once per database (`npm run db:migrate:all`), stopping on the first failure. |
| **Noisy neighbours** | One heavy company slows everyone. Handled with per-company limits. | Same compute, same problem. | None between tenants: each has its own compute. |
| **Backups and restore** | Restoring one company means a filtered copy. Neon branching helps. | Per-schema dumps are possible. | Per-company restore with Neon's point-in-time restore. |
| **Compliance** | Fine for most small customers. Hard to promise data residency per company. | Little better than pool. | Residency, separate keys and "our data is never next to anyone else's" are easy to promise. |
| **Onboarding** | Instant: a new company is just a new `org_id`. | Create a schema and migrate it. | Create a database, a Hyperdrive config and a binding, then migrate and register. |

## 3. Decision

- **Shared schema with row-level security for every company by default** (the *shared* tier). This is what steps 5 and 6 built. It's cheap, instant to onboard and run with one migration.
- **A dedicated Neon database for the enterprise tier** (the *dedicated* tier). It's a separate Neon project if the plan allows, so it has its own roles and passwords. It gets the **same numbered migrations**, RLS and connector role, and is reached through **its own Hyperdrive config** (`HYPERDRIVE_ENTERPRISE`).
- **No schema per tenant.** It costs nearly as much to run as the silo and isolates little better than the pool.

## 4. How it's built

- **Tenant context** (`src/tenant/context.ts`):
  - `{ orgId, userId, role, tier, database, requestId }` is resolved once per request, before MCP runs.
  - `orgId` and `userId` come only from the verified token. Membership, role and tier come from **one D1 query** on every request.
  - A removed member gets a 403 on their next call, and a demoted admin loses admin tools on their next call.
- **Tier registry:** the `tenant` table in D1 (`migrations/0002_tenant_tier.sql`).
  - **Why D1:** the tier is a fact about the organization, not business data, and it has to be known before choosing a business database.
  - **Default:** no row means shared.
  - **Dedicated:** a dedicated row must name a binding this deployment knows (`DEDICATED_DATABASES`). Any other value returns a 503 and **never** falls back to the shared database.
  - **Who writes it:** only the operator, by hand. No tool writes it.
- **Tenant router:** inside `forTenant` (`src/db/client.ts`).
  - It picks `HYPERDRIVE` or the company's dedicated binding, then runs the same transaction with `set_config('app.tenant_id', $1, true)` in both cases.
  - Tools never see the tier, and `npm run check:queries` keeps every connection in that one file.
- **Tenant-scoped names** (`src/tenant/keys.ts`):
  - `tenantKey(ctx, ...)` builds keys like `org:<orgId>:...`, and `tenantObjectName(ctx)` builds `org:<orgId>:user:<userId>`.
  - Key parts may not contain `:`, so a key can't be forged to look like another company's.
- **Tenant envelope** (`src/tenant/envelope.ts`): `{ orgId, userId, requestId }` for the queue messages, Workflow runs, tasks and events of steps 12 to 15.
  - It never carries a role.
  - `recheckEnvelope()` reads current membership, role and tier right before acting.
- **Per-company settings:** `company_settings` in Neon (migration 0008), with RLS forced and both `USING` and `WITH CHECK`.
  - Cached in KV under `org:<orgId>:settings` for 60 seconds, and deleted after each committed update.
  - Admin-only `update_company_settings`.
- **A company's life:**
  - `list_my_companies` (no ids shown).
  - Admin-only `invite_member`, which returns a link to `/invite`.
  - Admin-only `remove_member` (admins can't remove themselves).
  - To switch company, the user reconnects. No tool changes the company a token speaks for.

## 5. Known limits (written down on purpose)

- **Emails aren't verified yet** (there's no email sender). An invitation can only be accepted by a signed-in account with the invited email, but anyone can create an account with any email. So the link itself is the real secret: share it privately. Once a sender exists, turn on `requireEmailVerificationOnInvitation`.
- **No company chooser page yet.** A new sign-in session starts in the user's first company. An invited user lands in the new company because accepting sets it as active. Choosing between several companies when connecting needs a small `/choose-company` page (planned, see PLAN.md).
- **Settings cache:** KV can serve another location's old copy for up to a minute after an update.
- **Demo rows everywhere:** the same migrations put the `demo` company's spreadsheet rows into the dedicated database too. They belong to no real company, and RLS hides them.
- **Not covered by RLS** (book lesson 19.10, and steps 6 and 16): logs and error messages carry only codes; query timing; the owner role used for migrations.

## 6. Cross-tenant test results

`npm test` runs `tests/tenancy/` (with the data matrix and the step-06 isolation suite moved in).

| Attempt (as company A, against company B) | Must | Result |
| --- | --- | --- |
| Pass `org_id`, `orgId`, `user_id`, `company` or `tenant` to **every** tool | refused | ✅ passes locally |
| A tool's schema with a company or user field | none exist | ✅ passes locally |
| Resources, resource templates or prompts that name data | none offered | ✅ passes locally |
| Read B's cached settings (KV key `org:B:settings`) | never served | ✅ passes locally |
| A member calls `invite_member`, `remove_member` or `update_company_settings` | Forbidden | ✅ passes locally |
| Someone else accepts B's invitation link | refused | ✅ passes locally |
| A removed member's next call, with a valid token | 403 | ✅ passes locally |
| Background work after removal or demotion (`recheckEnvelope`) | stops, or sees the new role | ✅ passes locally |
| A tenant row naming an unknown database | 503, never shared | ✅ passes locally |
| A dedicated company's queries with its database unreachable | "unavailable", never shared data | ✅ passes locally (skipped in the full run below by design: it only runs when no dedicated database is set up) |
| Forged `list_orders` cursor holding B's order id | only A's orders | ✅ passes on step-07-dev |
| Real `nextCursor` copied from B's `list_orders` text | only A's orders | ✅ passes on step-07-dev |
| `create_order` for B's customer email | refused | ✅ passes on step-07-dev |
| Data matrix: every table with the `WHERE` clause removed (RLS alone) | nothing of B's | ✅ passes on step-07-dev |
| Data matrix: writes into B, `TRUNCATE`, pooled connection | refused / clean | ✅ passes on step-07-dev |
| Settings: B never sees A's changes | B keeps its own | ✅ passes on step-07-dev |
| Dedicated company reads its own database; the shared DB holds none of its rows | yes | ✅ passes on the dedicated `dev` branch; production check: the shared database holds 118 orders for the shared company and 0 for the dedicated company |

**Full suite** on `step-07-dev` and the dedicated database's `dev` branch: **186 passed, 1 skipped** (11 test files), run with `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npx vitest run --fileParallelism=false --maxWorkers=2`. The one skip is the expected one in the table above. After the `nextCursor` fix, `tests/orders.test.ts` and `tests/tenancy/cross-tenant.test.ts` were run again: 42 passed, 1 skipped (the same one).
