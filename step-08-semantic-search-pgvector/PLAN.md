# Step 08 plan: search by meaning with pgvector

Written by Claude from the step README, as a plan only: **no code, no copy, no Neon or Cloudflare changes.** Step 08 starts after step 07 is deployed and its tests pass against `step-07-dev` and the dedicated database.

## 1. The shape of it

```
question ──► embed() ── AI binding: @cf/baai/bge-m3 (1,024 numbers)   [tests/CI: deterministic test embedder]
                │
                ▼
forTenant(tenant, readOnly) ─► router (shared or dedicated DB) ─► set_config(app.tenant_id)
                │
                ▼
SELECT … FROM policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2 LIMIT 3   (+ forced RLS)
                │
       top similarity ≥ threshold ?  ── yes ─► passages with document, line, similarity (cite them)
                                     └─ no ──► { passages: [], abstained: true, message }
```

Search by meaning is just more rows in the same tables, under the same row-level security and the same tenant router. There is no separate vector database (AGENTS.md).

## 2. Copy and branch (README prompt 1)

- **Copy:** step 07 into `step-08-semantic-search-pgvector/`. Skip README.md, NOTES.md, PLAN.md, TENANCY.md's results (keep the file), `.dev.vars`, `.env*`, node_modules, .wrangler and dist.
- **Renames:** Worker `learn-mcp-step-08`, D1 `learn-mcp-step-08-auth`, and scripts and env files to `step-08` / `step-08-dev`.
- **Neon, yours:** create branch `step-08` from `step-07`, and `step-08-dev` from `step-08`. On the `stockroom-enterprise` project, create branches for step 8 too, so step 07's dedicated database stays as graded. Name them, for example, `step-08` and `step-08-dev`, and point `.env.tenant-enterprise*` at them.
- **README note:** prompt 1 mentions a connection-string secret. As in steps 6 and 7, the Worker uses Hyperdrive bindings only.

## 3. Tables (migration 0009, README prompt 3)

```sql
CREATE SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS vector SCHEMA extensions;
```

- **`policy_documents`**
  - columns: `org_id`, `document_id` (identity), `slug` (e.g. `discounts`), `title`, `version`, `updated_at`, `updated_by`
  - PK `(org_id, document_id)`
  - `UNIQUE (org_id, slug)`
- **`policy_passages`**
  - columns: `org_id`, `document_id`, `line` (the rule number), `content` (a CHECK on length), `embedding extensions.vector(1024) NOT NULL`
  - PK `(org_id, document_id, line)`
  - FK `(org_id, document_id)` → documents `ON DELETE CASCADE`
- **`products`**
  - new columns: `description text` (CHECK length) and `description_embedding extensions.vector(1024)`, which stays null until embedded
- **Security on the new tables** (same as step 6):
  - `ENABLE` and `FORCE` row-level security
  - a `tenant_isolation` policy `TO stockroom_app` with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`
  - connector grants: `SELECT, INSERT, DELETE` on passages, and `SELECT, INSERT, UPDATE` on documents
  - `REVOKE TRUNCATE`
- **⚠️ Function rights (the risk to check first).** Step 06's migration 0007 runs `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`. So pgvector's functions, created by the owner, will probably **not** be executable by `stockroom_app`, and `<=>` will fail with `42501`. The plan:
  - put the extension in its own `extensions` schema
  - `GRANT USAGE ON SCHEMA extensions TO stockroom_app;`
  - `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions TO stockroom_app;`
  - pgvector's functions are plain C functions with no SECURITY DEFINER. `check:roles` already fails on any SECURITY DEFINER function.
  - Queries name the operator explicitly, e.g. `OPERATOR(extensions.<=>)`, or the connector role gets `search_path = public, extensions`. **Verify on step-08-dev first**, with one probe as the connector.
- **Every tenant database:** `npm run db:migrate:all` (step 07's script) applies it to the shared database and every dedicated one. On Neon, `CREATE EXTENSION vector` needs the owner role, which the migrations already use.
- **Static checks:** add the new tables to `BUSINESS_TABLES` (`check:queries`) and `MATRIX_TABLES` (the data matrix), so the RLS checks cover them automatically.

## 4. Embeddings (README prompt 4)

- **Binding:** `"ai": { "binding": "AI" }` in `wrangler.jsonc`. There's nothing to create: Workers AI comes with the account.
- **`src/search/embed.ts`:** `embed(texts: string[]): Promise<number[][]>`.
  - It calls `env.AI.run("@cf/baai/bge-m3", { text })` in batches.
  - It throws unless every vector has exactly 1,024 finite numbers. It logs only counts, never the text.
- **Test embedder** (`EMBEDDER=test`, set in vitest.config's bindings and in CI): deterministic and offline.
  - It hashes lower-cased word stems into 1,024 buckets, then normalises, so texts sharing words get high cosine similarity.
  - It's good enough to test plumbing, isolation and abstention, but **not** to judge real retrieval quality. The measured run uses bge-m3.
- **Same model for questions and passages:** an embedding only means something next to embeddings from the same model, with the same dimensions and training. If they differ, "nearest" is noise. Store the model name with each document (`embedding_model`), and refuse to search across a mismatch.
- **Policies** (`db/policies/<company>/*.md`): three short documents per company, discounts, returns and credit terms, each written as numbered rules.
  - Company A's maximum discount is 10% and company B's is 15%, so the same question has different correct answers.
  - Both companies are fictional and get fresh test orgs, as the tests already do.
- **`npm run embed`:** a Node script. It splits each document into one passage per numbered rule, embeds the passages, and loads them for a company: `-- --org <orgId>` for each database (shared or dedicated).
  - Embedding from Node needs the Workers AI REST API, so it needs an API token in a git-ignored `.env` (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` with *Workers AI: Read* only).
  - The alternative is a local-only `/admin/embed` route under `wrangler dev`, using the binding. The REST script is simpler to reason about, so I recommend it.
- **Product descriptions:** the demo products have no descriptions yet. Add a short description per product in the migration (for `demo`, copied by the seed) and embed them with `npm run embed -- --products`.
  - The README's example, "something for keeping vaccines cold", needs a cold-chain product. Add one or two, e.g. an insulated cool box and ice packs.
  - Adding products changes the demo totals in the step 5 to 7 tests, so put them in a new category and update `DEMO`.

## 5. Tools (README prompts 5 and 6)

- **`search_sales_policy`** (read-only):
  - input `{ question: string 3–500 chars }`
  - embeds the question **before** opening the transaction, so no connection is held during the network call
  - inside `forTenant(readOnly)`: `ORDER BY embedding <=> $2 LIMIT 3`, with `1 - distance` as similarity
  - returns `{ passages: [{ document, title, line, text, similarity }], abstained, message }`
  - below the threshold (starting at 0.55 for bge-m3, tuned by the eval), it returns no passages, `abstained: true`, and "the company's policies don't cover this; say so"
  - its description tells the model to quote and cite `document` and `line`
- **`find_products`** (read-only):
  - input `{ description: string, limit 1–10 }`
  - the same pattern on `products.description_embedding`, skipping nulls, with the same threshold and abstention
- **`add_policy_document`** (admin only, `destructiveHint: true`, because it replaces a version):
  - input `{ slug, title, text }`, with at most 50 rules and 20,000 characters, each rule at most 1,000 characters
  - splits the rules, embeds them all first, then **one transaction**: upsert the document (`version + 1`), delete its old passages, insert the new ones
  - members get a "Forbidden" tool error
- **None takes a company id.** The step 07 cross-tenant test (every tool refuses `org_id`) covers them automatically.

## 6. Isolation tests (README prompt 5; checklist "Tenant isolation")

- Two companies with **overlapping wording** (both have a "discount" rule):
  - company A's search returns only A's document ids
  - B's returns B's discount limit
  - the same question gets each company's own rule
- **Data matrix:** the new tables are added to `MATRIX_TABLES`, so reads with no `WHERE`, writes into another company, and `TRUNCATE` are all checked automatically.
- **Dedicated tier:** Enzo's company (step 07's test) gets its own policies in its own database. Searching from a shared company never returns them.
- **Planted bug:** drop the `WHERE org_id = $1` from the search SQL in a fixture. `check:queries` must fail, and RLS alone must still keep B's passages out.

## 7. Measuring retrieval (README prompt 7)

- **`evals/retrieval.json`:** 12 items, 6 per company (5 answerable, 1 off-topic). Each item is `{ company, question, expect: { document, line } | "abstain" }`, with questions in a user's own words, not copied from the rules.
- **`npm run eval:retrieval`:**
  - seeds two fresh companies, embeds their policies and asks each question through the same search function
  - reports **found-in-top-3** (answerable questions whose expected passage is in the top three) and **abstention** (off-topic questions that abstained, and answerable ones that wrongly abstained)
  - with `--embedder=bge-m3` it's the measured run, which tunes the threshold. Record the numbers and threshold in NOTES.md.
- **CI** (`.github/workflows/step-08.yml`, in the fork):
  - a `pgvector/pgvector:pg17` service container, with no Neon credentials in CI
  - runs the migrations, then the eval with `EMBEDDER=test`
  - compares the results with `evals/baseline-test-embedder.json` and fails if either number drops
- **Words vs meaning:** three product-code questions (e.g. "SKU GT-100"). Compare `to_tsvector` / `ILIKE` with vector search. Add hybrid search (reciprocal rank fusion) only if the question set shows a gain.

## 8. Indexes and cost (README prompt 8)

- **At this size** (tens of passages per company), `EXPLAIN ANALYZE` will show a sequential scan, which is exact and fast.
- **HNSW index:** `CREATE INDEX … USING hnsw (embedding extensions.vector_cosine_ops)`.
  - With the tenant filter, HNSW finds its nearest neighbours first and filters after. It can return **fewer than three** of the company's passages unless `hnsw.ef_search` is raised, or pgvector 0.8's `hnsw.iterative_scan` is on.
  - Show both in `EXPLAIN`, and explain when it starts to matter: thousands of passages per company.
- **Storage:** 1,024 float4 values ≈ 4 KB per passage, plus its text, so about 4–5 MB per 1,000 passages before indexes. HNSW roughly doubles that.
- **Workers AI:** check bge-m3's price per million input tokens on the Workers AI pricing page linked in the step (I haven't fetched it). 1,000 rules of about 40 tokens each is about 40,000 tokens, a tiny cost. Each search embeds one question.

## 9. What you'll run (when step 08 starts)

1. **Neon:** create the branches in section 2, then copy the owner strings into `.env.step-08-dev` / `.env.step-08` and the enterprise env files.
2. Run `npm run db:migrate:all`. Then, on step-08-dev as the connector, run `SELECT '[1,2,3]'::extensions.vector OPERATOR(extensions.<=>) '[1,2,4]'`. It must work, not return `42501`. Set the connector passwords on the new branches.
3. **Cloudflare:**
   - an API token for the eval and embed script (*Workers AI: Read*), in `.env`
   - two Hyperdrive configs for step 8, caching disabled
   - a KV namespace and D1 for step 8
   - a new `BETTER_AUTH_SECRET`
4. Run `npm run embed -- --org <each company>` for each database, then `npm run eval:retrieval -- --embedder=bge-m3` to tune the threshold, then `npm test`, then deploy.
5. Test in Claude and ChatGPT: a policy question in your own words, an off-topic question (it must abstain), a product search, and the same question from both companies. Take the screenshots and record the defence video (this step is a milestone).

## 10. Open questions for you

- Is a Cloudflare API token on your machine (Workers AI read-only) acceptable for `npm run embed` and the eval? The alternative is a local-only route under `wrangler dev`.
- Is it fine to add one or two cold-chain products to the demo catalog? That changes the demo totals the earlier tests use, in a new category.
- CI runs in your fork's GitHub Actions against a throwaway pgvector container, not Neon. OK?
