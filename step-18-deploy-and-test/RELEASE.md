# Release checklist (step 18)

Every production release follows this list, top to bottom. Copy it into the release's entry in `CHANGELOG.md` and tick it there.

## 1. Version and changelog

- [ ] Pick the version (`major.minor.patch`):
  - **patch:** a fix, no change to any tool's name, schema or behaviour the model sees;
  - **minor:** a new tool, a new optional field, a new widget;
  - **major:** a tool removed or renamed, a required field added, a scope changed (clients must reconnect).
- [ ] Set it in `package.json` and in `src/server.ts` (the server's `version`).
- [ ] Add a `CHANGELOG.md` entry: the date, the version, what changed for the **user**, any migration, and whether clients must reconnect.

## 2. Before the release (on staging)

- [ ] CI is green on `main`: tests, the cross-tenant suite, the architecture check, the query check and the typecheck.
- [ ] Any Neon migration is **additive only** (new tables, nullable columns, indexes), because the code before and after the release must both work on it, and a Worker rollback never rolls back the database.
- [ ] Migration applied to staging and checked there.
- [ ] Staging deployed; `TEST-PLAN.md` passed in at least one Claude client and ChatGPT, and **every isolation row (section 6) passed**.
- [ ] The automated eval passed on staging at or above the last release's pass rate (`npm run evals`; in CI, the gate before the production approval).
- [ ] Write down the **current production version id**, the one to roll back to:

  ```bash
  npx wrangler deployments list
  ```

## 3. The release (gradual)

1. Migrate production first (additive, so the old code keeps working):

   ```bash
   NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:migrate:all:prod
   ```

2. Upload the new version **without** sending it traffic:

   ```bash
   npx wrangler versions upload --message "v0.18.1: <one line>"
   ```

3. Send it 10% of requests, keeping 90% on the old version:

   ```bash
   npx wrangler versions deploy <new-version-id>@10% <old-version-id>@90%
   ```

4. Watch for 15 minutes (section 5). If all is well, go to 100%:

   ```bash
   npx wrangler versions deploy <new-version-id>@100%
   ```

For a small project, `npm run deploy:production` (all at once) is acceptable for a **patch**, as long as you still note the old version id first.

## 4. Rollback

Roll back when a section 5 signal goes red, and **always** after any sign of one company seeing another's data.

```bash
npx wrangler rollback <old-version-id> --message "rollback: <why>"
```

- The rollback takes effect within seconds and needs no build.
- It rolls back **code only**. Secrets, D1, Neon, KV, queues and Durable Object storage stay as they are, which is why migrations must be additive.
- If the release changed scopes, clients that reconnected keep working: the old version simply asks for less.
- Then: write what happened in `CHANGELOG.md`, add a test that would have caught it, and release the fix through this list again.

## 5. What to watch after each release

In **Workers & Pages → learn-mcp-step-18 → Observability** (see `OBSERVABILITY.md`):

| Signal | Query or place | Red when |
| --- | --- | --- |
| Tool errors | Logs: `event = "tool_call"` and `outcome = "error"`, grouped by `tool` | Any tool erroring that didn't before |
| Refusals | Logs: `outcome = "refused"` | A jump (a scope or role change gone wrong) |
| Latency | Traces: `tool <name>` duration; `db.transaction` | Clearly slower than before the release |
| Worker errors | Metrics: errors and exceptions | Above the usual level |
| Background work | Queue dashboards (backlog, dead-letter queue); the Workflow's instances | Backlog growing, messages reaching a dead-letter queue, runs failing |
| Sign-in | Logs on `/api/auth/*` | Errors, or users reporting they were signed out |

## 6. Practice rollback (once, for this step)

On **staging**, never production, unless production has only test data:

1. Note the current version id (`npx wrangler deployments list --env staging`).
2. Change something visible and harmless (for example the server `version` string), then `npm run deploy:staging`.
3. Confirm the new version answers.
4. `npx wrangler rollback <old-version-id> --env staging --message "practice rollback"`.
5. Confirm the old version answers again, and record the version ids and times in NOTES.md.
