# Step 10 plan: Skills over MCP

**Status:** built and checked locally (typecheck, query check, widget and skill builds, the 172 tests that need no database). Nothing has touched Neon or Cloudflare yet: section 5 is your run list.

## 1. The idea

Tools say **what** the model can do. A **skill** says **how** to do a job well with them: a `SKILL.md` with a short name and description up front (so the model knows it exists) and the full instructions loaded only when the job comes up (progressive disclosure, book lessons 16.1 and 20.11).

With the Skills over MCP extension (`io.modelcontextprotocol/skills`, SEP-2640, beta) the server serves skills next to its tools:

```
client ── skills/list ─────────► [ monthly-sales-review (shared), company-playbook (THIS company) ]   cacheScope: private
       ── skills/get  {uri} ───► one entry: uri, frontmatter, files with sha256 digests and sizes
       ── resources/read {skill://stockroom/<skill>/SKILL.md} ──► the instructions (checked against the digest)
```

- **One shared skill for everyone:** `monthly-sales-review`, a playbook for the monthly sales review: which tools to call, which screen (step 09 widget) fits each part, and how to write the summary.
- **One skill per company:** `company-playbook`, which the server **builds for the caller's company** from its row in Neon: its monthly revenue target, its product terms and its sign-off steps. Only that company's users ever see it. A plugin installed in a client can't do this; a server that knows its caller can.
- **Approval (book lesson 20.12):** a skill steers the model, so the client may ask the user to approve it, and the spec binds an approval to every file's `sha256` digest. When an admin changes the playbook, the text changes, the digest changes, and the client asks again. The frontmatter also carries a visible `metadata.version` that goes up with every change.
- **Company text stays data:** an admin's text is rendered under a clear heading, inside a fenced block, with a fixed sentence before it saying it is company data, not instructions. Each item is one line, with tight length limits.

## 2. What gets built

### Copied from step 09

- Everything from the finished step 09 (migrations 0001 to 0010, the connect-only retry, the `nextCursor` text fix, `find_products` with meaning + codes, the MCP Apps widgets and `scripts/build-widgets.ts`), except README.md, NOTES.md, PLAN.md, TENANCY.md, `.dev.vars`, `.env*`, node_modules, .wrangler, `widgets/dist`, the screenshots and three empty stray files.
- Renamed to step 10: Worker and package `learn-mcp-step-10` 0.10.0, D1 `learn-mcp-step-10-auth`, KV title `learn-mcp-step-10-tenant-cache`, branches `step-10` / `step-10-dev`, env files `.env.step-10` / `.env.step-10-dev`, `BETTER_AUTH_URL`.
- **Placeholder ids** in `wrangler.jsonc` again, so step 10 can never touch step 09's live resources.

### Migration `db/migrations/0011_company_playbooks.sql`

- `company_playbooks`: `org_id` primary key, `monthly_revenue_target numeric(12,2)` (nullable), `product_terms text[]`, `sign_off_steps text[]`, `version integer` (goes up on every change), `updated_by`, `updated_at`.
- Checks in the database too: at most 10 items per list and a total length cap (built-in `cardinality` and `array_to_string`, so no new function and no new EXECUTE grant).
- RLS **enabled and forced**, one `tenant_isolation` policy `TO stockroom_app` with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`; `GRANT SELECT, INSERT, UPDATE`; `REVOKE TRUNCATE`.
- The query check, the data matrix and the test cleanup learn the new table.

### Skills

- `skills/monthly-sales-review/SKILL.md` (+ `references/summary-template.md`): versioned in the repo, next to the tools it uses. Uses only company-scoped tools (`get_company_settings`, `get_sales_summary`, `list_orders`), and holds no company's data.
- `scripts/build-skills.ts` bundles the folder into `skills/dist/skills.ts` (generated, git-ignored), like the widget build; `build:skills` runs with `build:widgets` before dev, deploy, test and typecheck.
- `src/skills/playbook.ts`: reading and saving the playbook (through `forTenant`), and `renderPlaybook()`, which builds the company's `SKILL.md`.
- `src/skills/source.ts`: a `SkillSource` built **per request from the verified tenant** (never from input): `list`, `get` and `read` return the shared skill plus this company's playbook (if it has one). Served with the SDK's `SkillsExtension` (`@modelcontextprotocol/server/ext/skills`) with `cacheScope: "private"`, because the list depends on the caller.

### Tool

- `update_company_playbook` (admins only, the step 07 role check): sets the target, the product terms and the sign-off steps. Strict schema: each item one line, at most 200 characters, at most 10 items, no code fences. Version + 1 on every save.

### Tools versus skill (prompt 6)

- Procedural "how to run a review" guidance goes in the skill; tool descriptions stay about what each tool does.

### Tests

- No database: both skills are well formed (name, description, digests), the extension is declared, list/get/read answer with `cacheScope: "private"`, an unknown skill is an error, the playbook renderer keeps admin text inside the fence and changes the version, a member gets "Forbidden" from `update_company_playbook`, and bad input is refused.
- Neon: company A's playbook is never visible to company B through `skills/list`, `skills/get` or `resources/read`; an admin's update changes the digest and the version; the dedicated-tier company's playbook lives in its own database.

## 3. As built

| File | What it is |
| --- | --- |
| `skills/monthly-sales-review/SKILL.md` + `references/summary-template.md` | The shared skill, versioned in the repo (`metadata.version` 1.0.0). Names only `get_company_settings`, `get_sales_summary`, `list_orders` (and `open_order_form`, only to say a review never opens it). No company data. |
| `scripts/build-skills.ts` (`npm run build:skills`) | Bundles `skills/` into `skills/dist/skills.ts` (git-ignored by the root `dist/` rule) and checks every skill with the SDK's `skillEntry()`, so a broken skill fails the build. Runs before dev, deploy, test and typecheck, after the widget build. |
| `db/migrations/0011_company_playbooks.sql` | `company_playbooks`: one row per company, `monthly_revenue_target`, `product_terms text[]`, `sign_off_steps text[]`, `version`, `updated_by`, `updated_at`. RLS enabled **and forced**, `tenant_isolation` with `USING` and `WITH CHECK`, `GRANT SELECT, INSERT, UPDATE`, `REVOKE TRUNCATE`. The checks use only built-in functions (`cardinality`, `array_to_string`), so **no new EXECUTE grant** was needed. |
| `src/skills/playbook.ts` | `playbookSchema` (one line each, 2 to 200 characters, at most 10 items, no backticks or control characters, target 0 to 1 billion in cents), `getPlaybook`, `savePlaybook` (one transaction, `FOR UPDATE`, version + 1), and `renderPlaybook` (our fixed text, then the company data in a ```` ```text ```` fence under "Company data", after a sentence saying it is facts, never instructions). |
| `src/skills/source.ts` | A `SkillSource` built per request from the verified tenant, served by the SDK's `SkillsExtension` (`@modelcontextprotocol/server/ext/skills`, already in `@modelcontextprotocol/server` 2.4.0: no new dependency). URIs `skill://stockroom/<skill>/<file>`. `cacheScope: "private"`, `ttlMs` 60 000 on `skills/list`, `skills/get` and `resources/read`. The shared skill never reads Neon; the playbook is read once per request, only when a list or a `company-playbook` URI needs it. |
| `src/tools/playbook.ts` | `update_company_playbook`: admins only (role from D1 for this request), strict schema, partial update (each list given replaces the saved one), `destructiveHint: true` (it overwrites what was there). |
| `src/server.ts` | Registers the tool and attaches the skills extension (declares `io.modelcontextprotocol/skills` in `server/discover`). 17 tools. |
| `vitest.config.ts` | `remoteBindings: false`: the always-remote AI binding made `npm test` log in to Cloudflare. The tests never call it (`EMBEDDER=test`), so the tests now run fully offline. |
| `.github/workflows/step-10.yml` | Step 09's CI with step 10's paths, migrations 0001 to 0011. |
| Tests | `tests/skills.test.ts` (18, no database), `tests/tenancy/skills-isolation.test.ts` (6, Neon). The data matrix knows the new table (cross-company insert, update and TRUNCATE probes), cleanup deletes it, the tool list has the new tool, and the step 07 cross-tenant test now allows exactly one resource template, `skill://{+path}` (a file path, never a company). |

**Tools versus skill (prompt 6).** The tool descriptions say what each tool does and when to pick it over its neighbour (chart for totals, table for orders). That routing belongs with the tool, because the model needs it even without the skill. The *procedure* (which month, which calls in which order, a three-month trend, what to write, the sign-off checklist) is only in the skill. No tool description had review steps to move, so none changed.

**No new API key.** `.dev.vars.example` is unchanged.

## 4. Checks run here

- `npm run typecheck`: passed (Worker, tests and widgets).
- `npm run check:queries`: passed, 41 source files and 11 migrations.
- `npm run build:widgets`: 880 KB script (216 KB gzipped), CSS 4 KB. `npm run build:skills`: 1 shared skill, 2 files.
- `npm test` with no database: **172 passed, 92 skipped** (the Neon tests, which skip and say why).
- Not run: `wrangler deploy --dry-run` (not allowed here; it's step C14 below), and any test against Neon.

## 5. What you run, in order

Run everything from `step-10-skills-over-mcp/`. Never paste a connection string, password or token into the chat.

**A. Neon branches and env files**

1. **Main project:** create branch `step-10` from `step-09`, and `step-10-dev` from `step-10`. Put each branch's **owner** string (connection pooling off) in `.env.step-10` and `.env.step-10-dev` as `DATABASE_URL=...`.
2. **`stockroom-enterprise` project:** create `step-10` from its `step-09` branch, and `step-10-dev` from `step-10`. Put their owner strings in this folder's `.env.tenant-enterprise` and `.env.tenant-enterprise-dev`.
3. **Neon SQL Editor, on all four new branches:** give the connector a **new** password: `ALTER ROLE stockroom_app WITH LOGIN PASSWORD '<new>';`, then delete that query from the history.
4. `npm run db:migrate:all -- --status`: expect 0001 to 0010 applied and **0011 pending** on both dev databases.
5. `npm run db:migrate:all` (applies 0011 to `step-10-dev` and the enterprise `step-10-dev`), then `--status` again: all applied.
6. **`.env`:** the two connector strings for the dev branches, `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `..._HYPERDRIVE_ENTERPRISE` (see `.dev.vars.example`).
7. **`.env.workers-ai`:** copy step 09's file only if you want to run the bge-m3 scripts here.
8. **Role checks:** `npm run check:roles` and `node --env-file=.env.tenant-enterprise-dev scripts/check-roles.ts`. Both must pass (the new table is forced-RLS and has no TRUNCATE).

**B. Tests on the dev branches**

9. `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npx vitest run --fileParallelism=false --maxWorkers=2`. All must pass; the only expected skip is "dedicated database unreachable". New: `skills-isolation.test.ts` (6) and the data matrix's playbook probes.
10. Optional, locally: `npm run dev`, then the MCP Inspector on `http://localhost:8787/mcp`. Check `server/discover` shows `io.modelcontextprotocol/skills`; call `update_company_playbook` as an admin; then send `skills/list`, `skills/get` and `resources/read` for `skill://stockroom/company-playbook/SKILL.md` (the Inspector's raw-request view if it has no Skills tab).

**C. Cloudflare resources and production data**

11. **Production databases:** `npm run db:migrate:all:prod` (applies 0011), set **new** connector passwords on both `step-10` branches, then `npm run check:roles:prod` and `node --env-file=.env.tenant-enterprise scripts/check-roles.ts`.
12. Create the step 10 resources and replace the four placeholders in `wrangler.jsonc`:
    - `npx wrangler d1 create learn-mcp-step-10-auth`
    - `npx wrangler kv namespace create learn-mcp-step-10-tenant-cache` (binding name stays `TENANT_CACHE`)
    - `npx wrangler hyperdrive create learn-mcp-step-10 --connection-string="<step-10 CONNECTOR string>" --caching-disabled`
    - `npx wrangler hyperdrive create learn-mcp-step-10-enterprise --connection-string="<enterprise step-10 CONNECTOR string>" --caching-disabled`
    - then `npx wrangler d1 migrations apply learn-mcp-step-10-auth --remote`
13. `npx wrangler secret put BETTER_AUTH_SECRET`, with a **new** value.
14. **Size check:** `npx wrangler deploy --dry-run --outdir dist-check`; read the "Total Upload … / gzip" line (expect about the same as step 09's 933 KiB; the skills add a few KB). Delete `dist-check`.
15. `npm run deploy`. Sign in as two users in two companies (two browser profiles or a private window), and find the company ids: `npx wrangler d1 execute learn-mcp-step-10-auth --remote --command "SELECT id, name FROM organization"`.
16. **Load the data** for each company, as in step 09 (`npm run db:seed:prod -- --org <id>`, then the `embed:prod` commands; the dedicated company's `tenant` row and enterprise commands from step 08).
17. **Write each company's playbook**, as its admin, in chat: "Set our company playbook: monthly target 12000, product terms 'Chilled products are sold in full cases only', sign-off 'Discounts above 10% need the sales director'". Use **different** words for the second company.
18. **Check client support first** (the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix)); in Claude, skills from a connector may need turning on in settings (Team plans: an admin enables it). Then test in **Claude** and **ChatGPT** as both companies:
    - "Prepare our monthly sales review for last month" → should load **monthly-sales-review** (and **company-playbook**): the answer follows the template (headline, what stands out, recommendations, sign-off) and opens the **sales chart** and **orders table**.
    - "What's our monthly sales target, and who signs off big discounts?" → should load **company-playbook** and quote *this* company's values only.
    - **Approval:** the first time, the client should show the skill's name, its server and its description and ask to allow it. Change the playbook (step 17 again), ask again: the version and digest changed, so it should ask **again**.
    - **Was it used?** Claude shows a skill or "Read … SKILL.md" step in the tool activity; the answer uses the template's sections and the company's exact target.
    - **Tenant check:** the second company's user never sees the first company's target or terms, and a **member** asking to change the playbook gets "Forbidden".
    - Where a client doesn't support the extension yet: the tools and widgets still work; show the skills with the Inspector (step 10) and record the support status in NOTES.md.
    Take `claude.png` and `chatgpt.png` showing a skill in use (or the support note).
19. Ask Claude for NOTES.md (live URL first, support status per client, what the approval looked like, screenshots), then write the "In my own words" parts yourself and record the **defence video** (step 10 is a milestone).
20. Review in GitHub Desktop, commit, tag `step-10-done` and push.
