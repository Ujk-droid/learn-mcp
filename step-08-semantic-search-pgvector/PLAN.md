# Step 08 plan: search by meaning with pgvector

**Status:** the code, migration and tests are written by Claude. **Nothing has touched Neon or Cloudflare yet:** no migration has run against a real database, nothing is deployed, and no secret or branch was created. Section 5 is the list of what you run, in order.

## 1. The shape of it

```
question ──► embed() ── AI binding: @cf/baai/bge-m3 (1,024 numbers)   [tests and CI: EMBEDDER=test, offline]
                │
                ▼
forTenant(tenant, readOnly) ─► router (shared or dedicated DB) ─► set_config(app.tenant_id)
                │
                ▼
SELECT … FROM policy_passages WHERE org_id = $1 AND model = <same model>
 ORDER BY embedding <=> $2 LIMIT 3                                   (+ forced RLS)
                │
       similarity ≥ threshold ?  ── yes ─► passages with document, rule number, similarity (cite them)
                                 └─ no ──► { passages: [], abstained: true, message }
```

Search by meaning is more rows in the same databases, under the same row-level security and the same tenant router. There is no separate vector database.

## 2. What was built

### Copied from step 07

- Everything except README.md, NOTES.md, PLAN.md, TENANCY.md, `.dev.vars`, `.env*`, node_modules, .wrangler and the screenshots.
- **Renamed:** Worker `learn-mcp-step-08`, D1 `learn-mcp-step-08-auth`, env files `.env.step-08` and `.env.step-08-dev`, and `compatibility_date` 2026-12-02.
- **Placeholders again:** the D1, KV and two Hyperdrive ids in `wrangler.jsonc` are placeholders (`000…`, `111…`, `222…`), so step 08 can never write to step 07's resources.
- `npm install` has run. Step 07's connect-only retry, the `nextCursor` text fix and the tenant router came across unchanged.

### Migration `db/migrations/0009_policy_passages.sql`

- **pgvector in its own schema:** `CREATE SCHEMA extensions` and `CREATE EXTENSION vector WITH SCHEMA extensions`. If vector was already installed in another schema, the migration stops and tells you the one command that fixes it.
- **Function rights:** 0007 revoked the default `EXECUTE` on functions, so this migration grants `USAGE ON SCHEMA extensions` and `EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions` to `stockroom_app`. pgvector's functions are plain C functions, none `SECURITY DEFINER`.
  - The migration then **checks** that the connector may call `extensions.cosine_distance`, and rolls back if not. So a `42501` would show up at migration time, not in a tool call.
  - Queries name the operator with its schema, `OPERATOR(extensions.<=>)`, so nothing depends on `search_path`.
- **`policy_documents`:** `(org_id, document_id)` key, `UNIQUE (org_id, slug)`, `version`, `embedding_model`, `updated_by`.
- **`policy_passages`:** `(org_id, document_id, line)` key, `content` of at most 1,000 characters, `embedding extensions.vector(1024) NOT NULL`. The foreign key includes `org_id`, with `ON DELETE CASCADE`.
- **`products`:** adds `description`, `description_embedding` and `description_embedding_model`, with a check that an embedding always names its model.
- **Security, exactly like step 6:** RLS **enabled and forced** on both new tables, with a `tenant_isolation` policy `TO stockroom_app` with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, and `REVOKE TRUNCATE`.
- **Connector grants:** `SELECT, INSERT, UPDATE` on documents and `SELECT, INSERT, DELETE` on passages.

### Embeddings

- **`src/search/embedders.ts`** (shared by the Worker, the scripts and the tests):
  - the two embedders, each with its model name and threshold: bge-m3 starts at **0.55** (to be tuned in section 5), and the test embedder uses 0.30;
  - the check that every vector has exactly 1,024 finite numbers;
  - the deterministic test embedder: word stems hashed into 1,024 buckets, then normalised.
- **`src/search/embed.ts`** (the Worker): calls `@cf/baai/bge-m3` through the new `AI` binding in batches, or the test embedder when `EMBEDDER=test`. It logs counts, never texts.
- **The same model for questions and passages:** every stored embedding records its model, and every search reads only rows made by the model it used for the question. A test proves that a passage labelled with another model is never returned.

### Search and the tools

- **`src/search/policies.ts`:** `splitRules` (one passage per numbered rule, with limits of 50 rules, 1,000 characters per rule and 20,000 in all), `replaceDocument`, `searchPolicies`, `searchProducts` and `setProductDescription`.
  - It takes a company-bound query, so the Worker (through `forTenant`) and the scripts (as the connector) run the **same** SQL.
  - Every statement says `org_id = $1`.
- **`src/tools/search.ts`**, three new tools (15 in all):
  - **`search_sales_policy`** (read-only): embeds the question **before** opening the transaction, returns up to 3 passages with document, rule number and similarity, and the text tells the model to cite them as (document, rule N). Below the threshold it returns `abstained: true`, with a message to say the policies don't cover it.
  - **`find_products`** (read-only): the same pattern over product descriptions, with `limit` from 1 to 10.
  - **`add_policy_document`** (admins only, `destructiveHint: true`): splits and embeds first, then replaces the document in one transaction (version + 1, old passages deleted). Members get "Forbidden", and documents that are too large get a clear error.
- **Data:**
  - `db/policies/fern-valley/` (discount limit **10%**) and `db/policies/riverside/` (limit **15%**), each with discounts, returns and credit terms as numbered rules;
  - `db/policies/product-descriptions.json`, with descriptions for the 16 demo products;
  - `src/db/seed.ts` now copies the descriptions and their embeddings too.

### Scripts

- **`npm run embed -- --org <id> --policies <folder> --products`:** loads policies and/or product descriptions for one company, written **as the connector for that company** (`SET LOCAL ROLE` plus `set_config`), so RLS checks every row. There is also `embed:prod`, and the dedicated database is reached with `--env-file` (section 5).
- **`npm run eval:retrieval`:** loads both companies' policies under fresh company ids inside **one transaction that is always rolled back**, then asks each question through `searchPolicies`, the same function the tool uses. It reports **found in top 3**, **correct abstentions** and **wrongly abstained**.
  - `--sweep` prints the scores at every threshold from 0.20 to 0.85.
  - `--baseline` fails if a score drops; `--write-baseline` records today's scores.
- **`evals/retrieval.json`:** 12 questions, 6 per company (5 answerable and 1 off-topic), in a user's own words.
- **The Workers AI token** for the scripts lives in **`.env.workers-ai`** (`WORKERS_AI_ACCOUNT_ID`, `WORKERS_AI_API_TOKEN`), not `.env`, because Wrangler loads `.env` and would use a `CLOUDFLARE_API_TOKEN` there for deploys. The names are documented in `.dev.vars.example`.
- **`src/db/connection-string.ts`:** one narrow exception, allowing `sslmode=disable` only for `localhost` and `127.0.0.1`, for CI's throwaway container. Every other host still gets `verify-full`.

### CI: `.github/workflows/step-08.yml`

- It is at the **repo root**, because GitHub only runs workflows from there.
- On pushes that touch step 08, it starts `pgvector/pgvector:pg17` (no Neon or Cloudflare, no secrets), runs `check:queries`, migrations 0001 to 0009, and the eval with the test embedder against `evals/baseline-test-embedder.json`.
- **The baseline file doesn't exist yet:** you create it in section 5, step 8. Until then CI fails with a message saying how.

### Tests

- **`tests/search.test.ts`** (no database): rule splitting and its limits, the embedders, the tools' annotations, "Forbidden" for a member, and input refusals.
- **`tests/tenancy/search-isolation.test.ts`** (Neon):
  - the same question gets each company's own discounts rule (10% vs 15%);
  - five questions, and **no passage ever comes from the other company**;
  - citations, abstention, and a company with no policies abstaining;
  - replacing a document removes its old rules and bumps the version;
  - a passage from another model is never returned;
  - `find_products` finds dish soap by purpose, abstains on "vaccine cold box", and another company sees none of the products;
  - the **dedicated tier**: Hana's policy lives only in her own database, and no shared company finds it.
- **Data matrix:** `policy_documents` and `policy_passages` are added to `MATRIX_TABLES` and `BUSINESS_TABLES`, with new write probes (a document for another company, deleting another company's passages, `TRUNCATE policy_passages`). The expected tool list is now 15.

### Checked here, without Neon

- `npm run typecheck` passes, and `npm run check:queries` passes (36 source files, 9 migrations).
- The suite with no `.env` files: **141 passed, 81 skipped** (every Neon test skips), 0 failed, including the 20 new no-database tests.
- **Offline simulation with the test embedder** (same embedder and splitter, cosine in JavaScript):
  - every search-isolation question gives the expected result;
  - on `evals/retrieval.json` it finds about **6 of 10**, with 3 answerable questions wrongly abstained and **2 of 2** correct abstentions, at threshold 0.30. That's expected from an embedder that matches words, not meaning; the real numbers come from bge-m3 in section 5.

## 3. Choices made on the open questions

| Question | What I did | Change it if… |
| --- | --- | --- |
| API token on your machine, or a local-only route? | Token, in `.env.workers-ai`, *Workers AI: Read* only | you'd rather not keep a token locally |
| Add cold-chain products to the demo? | **No.** New products would change the step 5 to 7 totals (`products` = 16, `slow_movers`). The 16 existing products got descriptions instead. "Something for keeping vaccines cold" therefore **abstains**, which is correct for this catalog and a good abstention demo. | you want the README's example to find a product |
| CI against a throwaway pgvector container? | Yes | — |

## 4. Prompts 7 and 8: done

- **Prompt 7, second half: done.** `npm run compare:search` (step-08-dev, rolled back) compared search by words and by meaning on 9 product questions, 3 of them product codes. Classic hybrid (full text + meaning) showed no net gain, because full text broke an abstention. **Meaning + codes** scored 9/9, so `find_products` now also matches size and pack codes in product names, merged by reciprocal rank fusion (`productCodes` and `searchProducts` in `src/search/policies.ts`, with tests).
- **Prompt 8: done.** `npm run explain:hnsw` (step-08-dev, rolled back) ran `EXPLAIN ANALYZE` before and after an HNSW index, with `hnsw.ef_search` and iterative scan for the tenant filter. Migration `0010_passages_hnsw_index.sql` adds the index and `hnsw.iterative_scan = strict_order` on the connector role. The storage and Workers AI cost estimate is in NOTES.md. Deployed, and tested in Claude and ChatGPT.
- **NOTES.md: drafted.** It has the URL, scores, threshold, demo, screenshots, prompts 7 and 8 and the cost. Still to do: the defence video link and the "In my own words" section.
- **Still to apply:** migration 0010 (`npm run db:migrate:all`, then `npm run db:migrate:all:prod`), then redeploy, so the live server gets 0010 and product-code search.

## 5. What you run, in order

Run everything from `step-08-semantic-search-pgvector/`. Never paste a connection string, password or token into the chat.

**A. Neon branches and env files**

1. **Main project:**
   - create branch `step-08` from `step-07`, and `step-08-dev` from `step-08`;
   - put each branch's **owner** string (connection pooling off) in `.env.step-08` and `.env.step-08-dev` as `DATABASE_URL=...`.
2. **`stockroom-enterprise` project:**
   - create `step-08` from the branch step 07 uses in production, and `step-08-dev` from `step-08`;
   - put their owner strings in `.env.tenant-enterprise` and `.env.tenant-enterprise-dev`.
3. `npm run db:migrate:all -- --status`: expect 0001 to 0008 applied and **0009 pending** on both dev databases.
4. `npm run db:migrate:all`: applies 0009 to step-08-dev, then enterprise `step-08-dev`. If it stops on "installed in another schema", follow the message.
5. **Neon SQL Editor, on each dev branch:** give the connector a **new** password (new branches copy step 07's), `ALTER ROLE stockroom_app WITH LOGIN PASSWORD '<new>';`, then delete that query from the history.
6. **`.env`:** the two connector strings for the dev branches, `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `..._HYPERDRIVE_ENTERPRISE` (see `.dev.vars.example`).
7. **Role checks:** `npm run check:roles` and `node --env-file=.env.tenant-enterprise-dev scripts/check-roles.ts`. Both must pass.
   - Optional probe, in the SQL Editor on step-08-dev: `SET ROLE stockroom_app; SELECT '[1,2,3]'::extensions.vector OPERATOR(extensions.<=>) '[1,2,4]'::extensions.vector; RESET ROLE;`. It must return a number, not `42501`.

**B. Baseline, tests and the measured run**

8. `npm run eval:retrieval -- --write-baseline evals/baseline-test-embedder.json`: the test embedder, on step-08-dev, rolled back. Commit the file; CI compares against it.
9. `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npx vitest run --fileParallelism=false --maxWorkers=2`. All must pass; the only expected skip is the "dedicated database unreachable" test.
10. **Cloudflare dashboard:** create an API token with **only** *Workers AI: Read*. Put `WORKERS_AI_ACCOUNT_ID` and `WORKERS_AI_API_TOKEN` in `.env.workers-ai`, a new git-ignored file (not `.env`).
11. `npm run eval:retrieval -- --embedder=bge-m3 --sweep`: choose the threshold with the most found-in-top-3 **and** 2 of 2 correct abstentions. If it isn't 0.55, change `EMBEDDERS["bge-m3"].threshold` in `src/search/embedders.ts`. Record the numbers and the threshold for NOTES.md.

**C. Cloudflare resources and production data**

12. **Production databases** (first, because the Hyperdrive configs need the new connector passwords):
    - `npm run db:migrate:all:prod`;
    - set **new** connector passwords on both `step-08` branches;
    - `npm run check:roles:prod` and `node --env-file=.env.tenant-enterprise scripts/check-roles.ts`.
13. Create the step 08 resources and replace the placeholders in `wrangler.jsonc`:
    - `npx wrangler d1 create learn-mcp-step-08-auth`
    - `npx wrangler kv namespace create TENANT_CACHE`
    - `npx wrangler hyperdrive create learn-mcp-step-08 --connection-string="<step-08 CONNECTOR string>" --caching-disabled`
    - `npx wrangler hyperdrive create learn-mcp-step-08-enterprise --connection-string="<enterprise step-08 CONNECTOR string>" --caching-disabled`
    - then `npx wrangler d1 migrations apply learn-mcp-step-08-auth --remote`
14. `npx wrangler secret put BETTER_AUTH_SECRET`, with a **new** value.
15. Deploy (`npm run deploy`), sign in as two users in two companies, and find the company ids:
    - `npx wrangler d1 execute learn-mcp-step-08-auth --remote --command "SELECT id, name FROM organization"`
16. **Load the data**, for each company:
    - `npm run db:seed:prod -- --org <id>`
    - `npm run embed:prod -- --org <first id> --policies fern-valley --products`
    - `npm run embed:prod -- --org <second id> --policies riverside --products`
    - **Dedicated company:** add its `tenant` row (as in step 07), then `node --env-file=.env.tenant-enterprise --env-file-if-exists=.env.workers-ai scripts/embed.ts --org <id> --policies fern-valley --products` (after seeding it as step 07 did).
17. **Test in Claude and ChatGPT** as both companies:
    - a policy question in your own words (cited);
    - an off-topic question (it must abstain);
    - a product search by meaning;
    - the same discount question from each company (10% vs 15%).
    Take `claude.png` and `chatgpt.png`, and record the defence video (this step is a milestone).
18. Ask Claude for the rest: prompt 7's words-vs-meaning comparison, prompt 8's `EXPLAIN` and HNSW index, and NOTES.md.
