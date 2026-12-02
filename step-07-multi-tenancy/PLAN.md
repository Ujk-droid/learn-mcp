# Step 07 plan: multi-tenant MCP server and databases

Written by Claude while you were away. **Nothing here touched Neon or Cloudflare:** no migrations, no deploys, no secrets, and nothing created. All the database work below is yours, in section 6.

## 1. The shape of it

```
token (verified) ─► resolveTenant ─► one D1 query: member + role + tenant tier
                                     │
                    tools ──► forTenant(tenant, …) ──► tenant router
                                                        ├─ shared    → HYPERDRIVE            → Neon step-07 (RLS)
                                                        └─ dedicated → HYPERDRIVE_ENTERPRISE → its own Neon project (same migrations, RLS)
settings ──► KV  org:<orgId>:settings  (cache) ──► Neon company_settings (truth)
members / invitations ──► Better Auth organization adapter (D1)
```

TENANCY.md has the comparison of isolation models, the decision, known limits and the test results table.

## 2. What was copied and changed

- **Copied:** step 06's source and config. Left out: README.md, NOTES.md, PLAN.md, .dev.vars, .env*, node_modules, .wrangler, dist and the screenshots. Step 07's README was untouched.
- **Renames:**
  - Worker `learn-mcp-step-07`, with `BETTER_AUTH_URL` to match
  - package `learn-mcp-step-07` 0.7.0
  - auth database `learn-mcp-step-07-auth`
  - branch names in scripts and comments `step-07` / `step-07-dev`
  - env files `.env.step-07-dev` / `.env.step-07`
- `npm install` is done.
- **`test/` is now `tests/`**, so the suite lives at `tests/tenancy/`, as the README and checklist say. The data matrix and the step-06 isolation suite moved into `tests/tenancy/` too.
- **README note:** prompt 1 mentions a connection string "in .dev.vars and as a secret". Since step 06, the Worker reaches Neon only through Hyperdrive, so there is no `DATABASE_URL` secret. Only the local `.env` files hold strings.

## 3. Code written (no database needed to build it)

| Area | Files |
| --- | --- |
| Tenant context (replaces `identity.ts`): `{orgId, userId, role, tier, database, clientId, requestId}`, one D1 query, fails closed (403 removed, 503 unknown database) | `src/tenant/context.ts`, `src/index.ts` |
| Helpers: `tenantKey`, `tenantObjectName`, `TenantEnvelope` + `parseEnvelope` + `recheckEnvelope` | `src/tenant/keys.ts`, `src/tenant/envelope.ts` |
| Tier registry (D1) | `migrations/0002_tenant_tier.sql` |
| Tenant router inside `forTenant`; `DEDICATED_DATABASES`, `databaseFor` | `src/db/client.ts` |
| Settings table with RLS forced, USING + WITH CHECK, no TRUNCATE | `db/migrations/0008_company_settings.sql` |
| Settings with KV cache (60 s, deleted after commit) | `src/tenant/settings.ts` |
| Members via Better Auth's org adapter | `src/tenant/members.ts`, `ORGANIZATION_OPTIONS` in `src/auth/options.ts` (invitations last 7 days) |
| Tools: `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` | `src/tools/company.ts`, `src/server.ts` (v0.7.0) |
| Invitation page `/invite` (accept or decline with the user's session; Better Auth checks the email, status and expiry) | `src/pages/invite.ts` |
| `list_company_members` now refuses unknown arguments (strict schema), found by the new cross-tenant test | `src/tools/list-company-members.ts` |
| Bindings with **placeholder ids**: `HYPERDRIVE_ENTERPRISE`, KV `TENANT_CACHE` | `wrangler.jsonc` |
| Migrations across every tenant database: `db:migrate:all`, `db:migrate:all:prod` | `scripts/migrate-all.ts`, `package.json` |
| Query check now covers `company_settings`; the data matrix too | `scripts/lib/query-check.ts`, `tests/matrix.ts` |
| Tests: `helpers.test.ts` (unit), `companies.test.ts`, `cross-tenant.test.ts`, plus the moved `data-matrix` and `tenant-isolation` | `tests/tenancy/` |
| Decision record | `TENANCY.md` |

**Results:**

- `npm run typecheck` passes.
- `npm run check:queries` passes (32 source files and 8 migrations).
- `npm test`: 121 passed and 66 skipped. The skipped ones are the Neon tests, which have no `.env` files yet.

## 4. Decisions to review

1. **The tier lives in D1** (a `tenant` table), not in Neon. It has to be known before choosing which Neon database to open, and it's read in the same query as membership. The alternative is a `tenants` table in the shared Neon database, which costs a Neon round trip per request and puts the dedicated tier's routing inside the shared database.
2. **A missing tenant row means shared.** A dedicated row naming an unknown binding means 503, never shared.
3. **The dedicated database is a separate Neon project** (`stockroom-enterprise`), so it has its own `stockroom_app` login. A second database on the same branch would also work with these migrations, but the same connector login would then reach both databases.
4. **Invitations return a link and send no email.** Better Auth accepts only for a signed-in account with the invited email. Emails aren't verified yet, so the link is the secret (see TENANCY.md section 5).
5. **The member tools use Better Auth's organization adapter**, not its HTTP endpoints. Those endpoints need a browser session, and `/mcp` has a bearer token. The tools check the admin role themselves first.

## 5. Not built yet (next prompts)

- **A `/choose-company` page.** Today a new session starts in the user's first company, and accepting an invitation switches to the new one. To pick among several companies when connecting, add a page listing their memberships that calls `/api/auth/organization/set-active` (the tests already use that endpoint) before consent.
- **Optional SSO** (README prompt 6): `@better-auth/sso` with one company's OIDC provider.
- **Deploy, screenshots, NOTES.md** (README prompt 8).

## 6. What you run, in order

Do **step 06's section 7 first**: step 07's branches are copied from step 06's, which must already have migrations 0005 to 0007 and the connector role. Paste connection strings into files in your editor, never in a terminal.

**A. Neon branches** (Project → Branches → *Create branch*)
1. Create `step-07` with parent `step-06` and *Current data*.
2. Create `step-07-dev` with parent `step-07` and *Current data*.

**B. Owner strings** (*Connect*, role `neondb_owner`, **pooling off**)
3. Put step-07-dev's string in `.env.step-07-dev` and step-07's in `.env.step-07`, each as `DATABASE_URL=...`.

**C. Check the owner bypasses RLS** on step-07-dev, as in step 06:

```sql
SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = current_user;
```

Expect `t`.

**D. Migrate the shared dev branch**

```bash
cd step-07-multi-tenancy
npm run db:migrate:status     # expect 0001-0007 applied, 0008 pending
npm run db:migrate
```

**E. Connector on step-07-dev.** The branch copied the role from step 06, so give it a new password:
4. In the SQL Editor on step-07-dev, run `ALTER ROLE stockroom_app WITH LOGIN PASSWORD '<new random value>';`. Generate the value with `node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"`.
5. Add this line to `.env`: `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgresql://stockroom_app:<pw>@<step-07-dev direct host>/neondb?sslmode=require`

**F. The dedicated (enterprise) database**
6. In the Neon console, create a **new project** `stockroom-enterprise` in the same region as your main project. Then create a branch `dev` from its default branch.
7. Put the owner strings (pooling off) in `.env.tenant-enterprise-dev` (dev branch) and `.env.tenant-enterprise` (default branch), each as `DATABASE_URL=...`. Both are git-ignored by `.env.*`.
8. Migrate both dev databases. This runs the shared dev branch first (already up to date), then enterprise dev with 0001 to 0008:

   ```bash
   npm run db:migrate:all
   ```

9. In the SQL Editor on enterprise `dev`, set a connector password (a **different** value), then add a line to `.env`: `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE=postgresql://stockroom_app:<pw>@<enterprise dev host>/neondb?sslmode=require`

   Check the roles on the enterprise database:

   ```bash
   node --env-file=.env.tenant-enterprise-dev scripts/check-roles.ts
   ```

**G. Prove it on dev**

```bash
npm run check:queries
npm run check:roles
npm run typecheck
npm test        # now runs the Neon tests, the data matrix and the dedicated-tier tests
```

Then fill the ⏳ rows in TENANCY.md section 6.

**H. Run locally**
10. Copy `.dev.vars.example` to `.dev.vars` with a **new** `BETTER_AUTH_SECRET`.

    ```bash
    npm run db:migrate:local      # D1 auth tables + the tenant table
    npm run dev                   # MCP Inspector → http://localhost:8787/mcp, sign in as two users
    npx wrangler d1 execute learn-mcp-step-07-auth --local --command "SELECT id, name FROM organization"
    npm run db:seed -- --org <shared company id>
    # make the second company dedicated, then seed it in its own database:
    npx wrangler d1 execute learn-mcp-step-07-auth --local --command "INSERT INTO tenant (orgId, tier, database) VALUES ('<org id>', 'dedicated', 'HYPERDRIVE_ENTERPRISE')"
    node --env-file=.env.tenant-enterprise-dev scripts/seed-company.ts --org <that org id>
    ```

**I. Production databases**

```bash
npm run db:migrate:all:prod -- --status
npm run db:migrate:all:prod
```

11. Set connector passwords (new values) on `step-07` and on the enterprise default branch.

    ```bash
    npm run check:roles:prod
    node --env-file=.env.tenant-enterprise scripts/check-roles.ts
    ```

**J. Cloudflare.** In the dashboard or the CLI, with caching **disabled** on both Hyperdrive configs:

```bash
npx wrangler hyperdrive create learn-mcp-step-07 --connection-string="postgresql://stockroom_app:<pw>@<step-07 host>/neondb?sslmode=require" --caching-disabled
npx wrangler hyperdrive create learn-mcp-step-07-enterprise --connection-string="postgresql://stockroom_app:<pw>@<enterprise host>/neondb?sslmode=require" --caching-disabled
npx wrangler kv namespace create TENANT_CACHE
npx wrangler d1 create learn-mcp-step-07-auth
```

12. Put the four ids in `wrangler.jsonc`, replacing the placeholders `000…` and `111…`.

```bash
npx wrangler d1 migrations apply learn-mcp-step-07-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET     # a new value
```

**K. Deploy and register the tenants**

```bash
npm run typecheck && npm test && npm run deploy
# connect https://learn-mcp-step-07.uzma-mcp.workers.dev/mcp as two users, then:
npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization"
npm run db:seed:prod -- --org <shared company id>
npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "INSERT INTO tenant (orgId, tier, database) VALUES ('<org id>', 'dedicated', 'HYPERDRIVE_ENTERPRISE')"
node --env-file=.env.tenant-enterprise scripts/seed-company.ts --org <that org id>
```

**L. Confirm which database each company reached**
- **Hyperdrive metrics:** Dashboard → Hyperdrive. `learn-mcp-step-07` rises when the shared user calls tools, and `learn-mcp-step-07-enterprise` rises for the dedicated user.
- **Neon:** in each project's SQL Editor, run `SELECT usename, client_addr, state FROM pg_stat_activity WHERE usename = 'stockroom_app';` while that user calls tools.
- **Row counts:** in the shared project, `SELECT count(*) FROM orders WHERE org_id = '<dedicated org id>'` must be 0.

## 7. Risks

- **The SQL hasn't run anywhere yet.** That includes migration 0008, the D1 `tenant` migration on remote D1, and the dedicated project. Each Neon migration runs in one transaction, so a failure leaves no trace.
- **`acceptInvitation` behaviour is only tested locally** (Miniflare D1). It's Better Auth's own code, version 1.7.29.
- **The demo spreadsheet lands in the dedicated database too** (migrations 0001 to 0004). It's harmless and hidden by RLS, but it uses some storage.
- **A tenant row added on one D1 doesn't exist on the other.** Local and remote D1 are separate, so register the dedicated company in each.
