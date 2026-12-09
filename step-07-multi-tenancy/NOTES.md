**Live MCP URL:** https://learn-mcp-step-07.uzma-mcp.workers.dev/mcp

# Step 07 notes: multi-tenant MCP server and databases

The full decision record (the three isolation models, my decision, how it's built, known limits and the cross-tenant results) is in [TENANCY.md](TENANCY.md). This page is the short version.

## Two tiers

### Shared tier: the `step-07` branch with row-level security

- Most companies (the small distributors) share one Neon database: the `step-07` branch of my main project, with `step-07-dev` for tests.
- Every business row carries `org_id`. Row-level security is enabled and forced on every business table, with one policy for the connector role (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`).
- The Worker connects as the connector role `stockroom_app` through the `HYPERDRIVE` binding (Hyperdrive config `learn-mcp-step-07`, query caching off).

### Dedicated tier: a separate Neon project, `stockroom-enterprise`

- The enterprise customer gets its own Neon project, `stockroom-enterprise` (default branch for production, `dev` for tests), in the same region.
- Because it is a separate project, it has **its own `stockroom_app` login with its own password**. The shared tier's connector can't reach it, and its connector can't reach the shared database.
- It runs the **same numbered migrations** (`npm run db:migrate:all`), with the same RLS policies and the same connector role, so the second lock still holds even though only one company's rows live there.
- The Worker reaches it through its own binding, `HYPERDRIVE_ENTERPRISE` (Hyperdrive config `learn-mcp-step-07-enterprise`, also with query caching off).

## The tenant table and the fail-closed router

- **Tenant context:** on every request, before MCP runs, `src/tenant/context.ts` resolves `{ orgId, userId, role, tier, database, requestId }`.
  - `orgId` and `userId` come only from the verified token.
  - Membership, role and tier come from one D1 query, every request.
- **The `tenant` table in D1** (`migrations/0002_tenant_tier.sql`) records each company's tier.
  - No row means shared.
  - A dedicated row names its database binding, for example `HYPERDRIVE_ENTERPRISE`.
  - Only the operator writes it, by hand. No tool can change a company's tier.
- **The router** lives in `forTenant` (`src/db/client.ts`). `databaseFor()` picks `HYPERDRIVE` for a shared company, or the dedicated binding named in the tenant row. It **fails closed**:
  - A dedicated row naming a binding this deployment doesn't know is refused with a 503. It never falls back to the shared database.
  - If a dedicated company's database can't be reached, the tool says "unavailable". It never falls back to the shared database either.
  - The connect-only retry from step 06 always retries the **same** binding the router chose, and never retries a query.
- Tools never see the tier. They call `forTenant(tenant, ...)` either way, and `npm run check:queries` keeps every connection in that one file.

## Per-company settings, cached in KV

- Settings live in Neon in `company_settings` (migration 0008), with RLS forced and both `USING` and `WITH CHECK`.
- They are cached in Workers KV (`TENANT_CACHE`) under the key **`org:<orgId>:settings`**, built by `tenantKey()` in `src/tenant/keys.ts`.
  - Every key starts with the company, so two companies can never share a cache entry.
  - Key parts may not contain `:`, so a key can't be forged to look like another company's.
- An entry lives for 60 seconds and is deleted after every committed update. Neon stays the source of truth.

## Inviting and removing members

- **`invite_member`** (admins only) creates an invitation for an email address and returns a link to `/invite`. Only a signed-in account with the invited email can accept it.
- **`remove_member`** (admins only) removes someone from the company. Admins can't remove themselves.
- Because membership is re-checked against D1 on every request, a removed member's **next call gets a 403**, even with a token that hasn't expired yet. A demoted admin loses the admin tools on their next call too.

## The 5 new tools

| Tool | Who | What it does |
| --- | --- | --- |
| `list_my_companies` | everyone | The companies the user belongs to and their role in each, with no ids shown |
| `get_company_settings` | everyone | The current company's settings |
| `update_company_settings` | admins | Changes the current company's settings and clears its cache entry |
| `invite_member` | admins | Invites someone by email and returns the invitation link |
| `remove_member` | admins | Removes a member from the current company |

With step 06's 7 tools, the server now has 12. None of them takes a company or user ID as input. To switch company, the user reconnects.

## Bug found in Claude.ai testing: `nextCursor` missing from the text

- **What happened:** Claude.ai called `list_orders`. The text said "More orders match: call again with nextCursor for the next page", but it didn't contain the cursor's value. The value was only in `structuredContent`, so Claude couldn't page.
- **The fix** (`src/tools/list-orders.ts`): the text now ends with `More orders match. nextCursor: <the exact value>` and a one-line instruction. The same value stays in `structuredContent.nextCursor`, and the last page has no cursor line.
- **Still per company:** the cursor is only a position (an order date and id). It is applied inside the caller's own transaction, under `WHERE org_id = $1` and RLS, so a cursor copied from another company only pages through the caller's own orders.
- **New tests:**
  - the text contains the exact cursor, and the last page has none;
  - paging with only the cursor read from the text returns all 118 demo orders exactly once;
  - a real cursor taken from another company's text shows only the caller's own orders.

## Tests

Full suite on the dev databases (`step-07-dev` and the `dev` branch of `stockroom-enterprise`):

```
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npx vitest run --fileParallelism=false --maxWorkers=2
```

**186 passed, 1 skipped** (11 test files). The skip is expected: "a dedicated company's queries go to ITS database (unreachable here)" only runs when no enterprise database is set up. Mine is set up, so the real dedicated-database tests ran instead.

After the `nextCursor` fix, `tests/orders.test.ts` and `tests/tenancy/cross-tenant.test.ts` were run again: 42 passed, 1 skipped (the same expected skip). `npm run check:queries` and the typecheck pass.

## Production check

On the production shared database (the `step-07` branch), counting orders per company:

| Company | Orders in the shared database |
| --- | --- |
| The shared company | 118 |
| The dedicated company | 0 |

The dedicated company's orders live only in `stockroom-enterprise`. The shared database holds none of them.

## Screenshots

The dedicated company, in Claude:

![Claude, dedicated company](claude.png)

The shared company, in ChatGPT:

![ChatGPT, shared company](chatgpt.png)

## In my own words

### Shared vs dedicated

If a mall has many shops and each one has its own door, that means the data is in one place, it's one mall, and it's cheap. In the same way, if a company says "I want my own building", that is safe: its data is separate, and its data can't reach another company.

### Fail closed

A simple example: if someone's flat number isn't in that building, the guard doesn't send them into someone else's home, saying "go into that house". He stops them at the gate, and only lets them in once it's confirmed that this really is their flat number.

### Cache key

The settings are named with the company's (org's) name. If it were just "settings", there would be no security left. Obviously, because the org isn't in the name and both companies' keys would have the same name, there would be a problem: the data would get shared.

### Removing a member

No, it doesn't work like that. The guard has the current list, so if an employee has left, they can't get in, because the list is checked against D1 every time.

## Reflection

- What I learned: Every company has its own building.
- What was hard and how I solved it: Nothing was hard; every step is clearing my concepts.
- What I'll learn next: Next, I want to learn how logout, two-factor authentication and forgot password are added to a connector. Every other step is clearing my concepts.
