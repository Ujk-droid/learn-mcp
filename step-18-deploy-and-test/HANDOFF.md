# Step 18 handoff: deploy and test

- **Production:** https://learn-mcp-step-18.uzma-mcp.workers.dev/mcp
- **Staging:** https://learn-mcp-step-18-staging.uzma-mcp.workers.dev/mcp

## What was built

- **Two environments** in `wrangler.jsonc`: the top level is production, and `env.staging` is staging. The table at the top of the file shows which database each one uses.
  - **Staging borrows from graded steps** (your choice):
    - step 13's D1 (`learn-mcp-step-13-auth`) for sign-in;
    - step 10's Hyperdrive and Neon branch (`step-10`) for shared data;
    - step 09's enterprise Hyperdrive and database for dedicated data.
  - **No database is shared with production.** I checked by hashing the hosts, never printing them: step 10's Hyperdrive points at a different database than production's, and the same is true of the enterprise pair. The borrowed owner files point at the same databases as their Hyperdrive configs.
- **New Cloudflare resources** (KV and Queues, which aren't near their limits):
  - KV `learn-mcp-step-18-tenant-cache` (production) and `learn-mcp-step-18-staging-tenant-cache` (staging);
  - 8 queues: `learn-mcp-step-18-{events,order-imports}` and `learn-mcp-step-18-staging-{events,order-imports}`, each with its `-dlq`.
  - Workflows and Durable Objects are created by the first deploy of each environment.
- **Owner env files for staging migrations and seeds:** `.env.staging` (copied from step 10's `.env.step-10`) and `.env.staging-tenant-enterprise` (from step 09's `.env.tenant-enterprise`). Both were copied with `cp` and never opened, and both are git-ignored.
- **Scripts:**
  - `deploy:staging`, `deploy:production`;
  - `db:migrate:all:staging`, `db:migrate:d1:staging`;
  - `db:seed:staging`, `embed:staging`.
- **Code change:** the queue consumers now recognise a queue by the end of its name (`-events`, `-dlq`), so one build serves both environments. It's tested in `tests/environments.test.ts`.
- **The eval gate:** `npm run evals -- --min-pass-rate 0.9` exits 1 when fewer than 90% of prompts pick the right tool.
- **CI/CD:** `.github/workflows/step-18.yml`.
  - The order: test, then deploy staging (from `main` only), then the eval gate, then production after **your approval**.
  - **The deploy jobs are off** until you set the repository variable `STEP18_DEPLOY` to `true`, so pushing deploys nothing.
- **Documents:**
  - `TEST-PLAN.md`: the cross-client plan, 34 checks across claude.ai, Claude Desktop and ChatGPT;
  - `RELEASE.md`: versioning, gradual rollout, rollback and what to watch, plus the practice rollback;
  - `CHANGELOG.md`.
- A fresh `.dev.vars` with newly generated local secrets.

## Test results

- RESULTS_PLACEHOLDER
- Typecheck, architecture check and `check:queries` pass.
- `tests/environments.test.ts`: 3/3.
- Not run: `wrangler deploy --dry-run --env staging` (the permission check blocked it, as it looks like a deploy). Your first `npm run deploy:staging` is the real check of the staging config.

## Deploy block (run from `step-18-deploy-and-test`)

### Staging first

```bash
# 1. Bring the borrowed databases up to date (additive only, so steps 09 and 10 keep working)
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:migrate:all:staging

# 2. Staging's OWN secrets: made once into private files, never printed, never production's
[ -s ~/.stockroom-step18-staging-auth-secret ] || (umask 077; openssl rand -base64 48 | tr -d '\n' > ~/.stockroom-step18-staging-auth-secret)
[ -s ~/.stockroom-step18-staging-request-state-secret ] || (umask 077; openssl rand -base64 48 | tr -d '\n' > ~/.stockroom-step18-staging-request-state-secret)
npx wrangler secret put BETTER_AUTH_SECRET --env staging < ~/.stockroom-step18-staging-auth-secret
npx wrangler secret put REQUEST_STATE_SECRET --env staging < ~/.stockroom-step18-staging-request-state-secret

# 3. Deploy staging
npm run deploy:staging

# 4. The company ids for seeding: step 13's companies (sign in with your step 13 accounts)
npx wrangler d1 execute learn-mcp-step-13-auth --remote --command "SELECT id, name FROM organization"

# 5. Seed and embed each staging company
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:seed:staging -- --org <orgId>
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run embed:staging -- --org <orgId> --policies fern-valley --products
```

Use `riverside` instead of `fern-valley` for the second company.

### Then production (the same accounts and data as steps 14 to 17)

```bash
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:migrate:all:prod
npx wrangler secret put BETTER_AUTH_SECRET < ~/.stockroom-step14-secret
npx wrangler secret put REQUEST_STATE_SECRET < ~/.stockroom-request-state-secret
npm run deploy:production
```

## After deploy

1. **Add both connectors**, staging and production, in Claude and in ChatGPT:
   - staging: sign in with a **step 13** account;
   - production: sign in with a **step 14** account.
2. **Run `TEST-PLAN.md` against staging**, section 6 (isolation) included. Then run it against production, and take the screenshots for the checklist.
3. **Practice rollback** on staging (`RELEASE.md` section 6), and write the version ids in NOTES.md.
4. **Turn on CI/CD** (optional, for the checklist's "manual approval" item), in GitHub settings for your fork:
   - **Environments → New environment** called `production`, with yourself as a required reviewer;
   - **Secrets:**
     - `CLOUDFLARE_API_TOKEN`: a new token from the "Edit Cloudflare Workers" template, for your account only;
     - `CLOUDFLARE_ACCOUNT_ID`;
     - `ANTHROPIC_API_KEY`;
     - `STAGING_EVAL_TOKEN`;
   - **Variable:** `STEP18_DEPLOY` = `true`.
5. **The defence video:** step 18 is a milestone.

## Needs your decision

1. **A custom domain:** the brief asks for one, but it needs a domain you own, added to Cloudflare. If you have one, add a `routes` entry with `custom_domain: true` to the production section of `wrangler.jsonc` and set `BETTER_AUTH_URL` to it. Without one, the workers.dev URL is used. Write down which in NOTES.md.
2. **The eval gate in CI** needs Claude API credit and a fresh `STAGING_EVAL_TOKEN` before each release. Without credit, leave `STEP18_DEPLOY` off, deploy by hand with `RELEASE.md`, and record that in NOTES.md (the zero-cost workflow).
3. **The cross-tenant suite against staging:** CI runs the full cross-tenant suite on the exact commit it deploys, against a throwaway database. Against staging's real data, isolation is checked by `TEST-PLAN.md` section 6. Running the Vitest suite against staging's Neon branch would write test companies into step 10's branch, so I didn't wire that. Tell me if you want it.
4. **After grading** (after 13 Dec): give staging its own D1 and Hyperdrive, then update the ids in `env.staging`.

## Commit

Commit `step-18-deploy-and-test/` and `.github/workflows/step-18.yml` (the workflow from GitHub Desktop). The `.env.staging*` files and `.dev.vars` are git-ignored: check that they don't appear in the change list.
