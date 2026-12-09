**Live MCP URL:** https://learn-mcp-step-08.uzma-mcp.workers.dev/mcp

# Step 08 notes: search by meaning with pgvector

Stockroom's sales assistant now answers policy questions from each company's own sales policies, cites the rule it used, and says so when the policies don't cover a question. Passages and embeddings live in the same Neon databases, under the same forced row-level security and the same tenant router as step 7. There is no separate vector database.

**Project defence video:** _(link to add)_

## Retrieval eval: bge-m3 versus the test embedder

`npm run eval:retrieval` uses 12 questions (`evals/retrieval.json`), six per company: five the policies answer and one off-topic question. It runs in one transaction that is always rolled back.

| Embedder | Threshold | Found in top 3 | Correct abstentions | Notes |
| --- | --- | --- | --- | --- |
| **bge-m3** (`@cf/baai/bge-m3`, the real model) | **0.55** | **10/10** | **2/2** | Perfect at every threshold from 0.50 to 0.65 |
| test embedder (`test-hash-v1`, offline, CI) | 0.30 | 6/10 | 2/2 | 3 answerable questions wrongly abstained |

- **Threshold chosen: 0.55.** It is in the middle of the range that scored perfectly (0.50 to 0.65), so a small shift in scores doesn't change the result. Set in `EMBEDDERS["bge-m3"].threshold` (`src/search/embedders.ts`).
- The test embedder matches words, not meaning, so 6/10 is expected. CI runs it against `evals/baseline-test-embedder.json` and fails if either score drops.

## Tests

- **221 passed, 1 skipped** before deploying. The one skip is expected: the "dedicated database unreachable" test.
- After adding product-code search (below): **225 passed, 1 skipped** (4 new tests).

## Production demo

Both companies asked the same question: whether a customer can have a **12% discount**.

| Who | Company (tier) | Policies | Answer |
| --- | --- | --- | --- |
| Uzmakhan | shared tier | Fern Valley | **Never allowed above 10%**, citing **discounts, rules 1 and 2** (up to 10% without asking; never above 10%) |
| Enzo | dedicated tier | Riverside | **Allowed up to 15%** without approval, citing **discounts, rule 1** (up to 15% without approval) |

- Each answer cited its own company's rules (document and rule number). Neither company ever saw the other's policy.
- **Abstention:** an off-topic question got "the policies don't cover this", not a guess.
- **`find_products`:** found dish soap from a description of what it is for, and **abstained** on a vaccine cooler, which the catalog doesn't sell.

### Screenshots

- `claude.png`: Uzmakhan (shared tier, Fern Valley) in Claude.
- `chatgpt.png`: Enzo (dedicated tier, Riverside) in ChatGPT.

## Issue found in testing: two sign-ups in one browser

- **What happened:** I signed up two users in the same browser a few seconds apart, one for each app. Both apps ended up connected as the **second** user.
- **Why:** the browser keeps **one session cookie per site**. The second sign-in replaced the first user's session, so the first app's consent step ran as the second user.
- **How to catch it:** the consent page shows which user and which company are signing in. Read it before approving. To test two users, use two browser profiles or a private window, or sign out between connections.

## Search by words versus search by meaning (prompt 7)

`npm run compare:search` runs on **step-08-dev only**, as the connector for the `demo` company, inside one transaction that is always rolled back. It uses 9 product questions (`evals/products.json`):

- 3 that name a product code. This catalog has no SKU column, so the codes are the size and pack codes in product names, such as "750ml", "1kg" and "100ml".
- 4 in a user's own words.
- 2 off-topic questions that must abstain.

Results with bge-m3 at threshold 0.55:

| Method | Code | Meaning | Off-topic | Total |
| --- | --- | --- | --- | --- |
| words, full text (`to_tsvector`, any word may match) | 2/3 | 4/4 | 1/2 | 7/9 |
| words, `ILIKE` on code-like words in the name | 3/3 | 0/4 | 2/2 | 5/9 |
| meaning (what `find_products` did) | 1/3 | 4/4 | 2/2 | 7/9 |
| hybrid: full text + meaning, reciprocal rank fusion (RRF) | 2/3 | 4/4 | 1/2 | 7/9 |
| hybrid: codes + full text + meaning, RRF | 3/3 | 4/4 | 1/2 | 8/9 |
| **meaning + codes, RRF (what `find_products` does now)** | **3/3** | **4/4** | **2/2** | **9/9** |

What I learned:

- **Meaning alone misses codes.** "750ml" means almost nothing to an embedding: the best similarity was 0.467, below the threshold, so the search abstained. "1kg" only worked because the coffee's description says "one kilogram".
- **Classic hybrid (full text + meaning) showed no net gain.** It fixed one code question but broke an abstention. "Can I bring my dog to the office on Fridays?" matched "offices" in the coffee description, so the search returned coffee instead of abstaining.
- **Full text also split "100ml" into "100" and "ml"**, so it matched "Green Tea 100 bags" and missed the toothpaste.
- **Meaning + codes gained without losing.** I added it to `find_products`:
  - when the request has a code (a word with both a digit and a letter, so "12% off" isn't one), the tool also matches product names with `ILIKE`;
  - the two lists are merged by RRF;
  - a product is kept if it clears the threshold or matched a code, so off-topic questions still abstain.
- The code is `productCodes` and `searchProducts` in `src/search/policies.ts`. A new `matched_code` field tells the model why a product was returned.
- **Tests:** a code search finds Dish Soap with `matched_code: true`, and the other company gets nothing for the same code.
- This was added **after** the production demo, so the live server doesn't have it until the next deploy.

## Indexes and `EXPLAIN` (prompt 8)

`npm run explain:hnsw` runs on **step-08-dev only**, inside one transaction that is always rolled back (the passages, the statistics and the index are all thrown away). As the connector, it loads 10,000 synthetic passages with random 1,024-number embeddings: one big company with 8,000 and twenty small companies with 100 each. Then it runs `EXPLAIN ANALYZE` on the search query.

| Case | Plan | Rows | Time |
| --- | --- | --- | --- |
| Big company (8,000), no index | Seq scan + top-N sort over all 8,000 | 3/3 | ~56 ms |
| Small company (100), no index | Primary key (`org_id` first) + sort over 100 | 3/3 | ~0.7 ms |
| Big company, HNSW index | **Index Scan using `policy_passages_embedding_hnsw`** | 3/3 | **~1.8 ms** |
| Small company, HNSW index | Planner **keeps the primary key path** | 3/3 | ~0.7 ms |
| Small company, index forced, iterative scan off | HNSW, then 40 rows filtered out | **0/3** | ~1.9 ms |
| Small company, index forced, `hnsw.ef_search = 400` | HNSW, 398 rows filtered out | **2/3** | ~9 ms |
| Small company, index forced, `hnsw.iterative_scan = strict_order` | HNSW, keeps scanning until 3 rows match | 3/3 | ~13 ms |

The index took 13.3 s to build for 10,000 passages. Every plan shows the row-level security policy as a `One-Time Filter` on `app.tenant_id`.

What it means:

- **At today's size the index isn't used.** Each company has tens of passages. The primary key starts with `org_id`, so Postgres reads one company's rows and sorts them exactly, in under a millisecond.
- **It starts to matter at thousands of passages per company.** At 8,000 it took the search from about 56 ms to about 2 ms.
- **The trap is the tenant filter.** HNSW finds about `ef_search` (40) nearest passages from all companies, and only then filters to the signed-in company. For a small company that can leave fewer than 3 rows, or none, which is a **wrong abstention with no error**.
  - A bigger `ef_search` only makes it less likely (2/3 at 400).
  - **Iterative scan** (pgvector 0.8, here 0.8.7) fixes it: the index keeps searching until the `LIMIT` is met, and `strict_order` keeps the results exactly in distance order.
- **Migration `db/migrations/0010_passages_hnsw_index.sql`** adds the HNSW index on `policy_passages.embedding` and sets `hnsw.iterative_scan = strict_order` on the `stockroom_app` role. That way every Worker session gets it, with no extra round trip and no change to `forTenant`.
  - I checked it in a rolled-back transaction on step-08-dev, but it is **not applied** anywhere yet.
  - Products get no index: tens of rows per company.

## Cost per 1,000 passages

| | Estimate | How |
| --- | --- | --- |
| **Storage, table** | ~5.4 MB | Measured: 54 MB for 10,000 rows. An embedding is 4,100 bytes (1,024 four-byte numbers plus a header) and a row about 4,184 bytes. |
| **Storage, HNSW index** | ~7.8 MB | Measured: 78 MB for 10,000. The index is bigger than the vectors. |
| **Neon cost** | ~13 MB ≈ **$0.005 a month** | $0.35/GB-month on Launch and Scale ([Neon pricing](https://neon.com/pricing), checked 2026-12-03). The Free plan's 1 GB per project holds roughly 75,000 passages with the index, before any other data. |
| **Workers AI, embedding** | ~25,000 tokens ≈ **$0.0003** (about 27 neurons) | Our rules average 81 characters (about 15 words), roughly 25 tokens each. bge-m3 costs $0.012 per million input tokens (1,075 neurons per million) ([Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/), checked 2026-12-03). |
| Worst case | ≈ $0.003 | Every rule at the 1,000-character limit, roughly 250 tokens each. |
| **Free allowance** | 10,000 neurons a day | About 9 million tokens, enough to embed hundreds of thousands of rules a day. |
| **Searches** | 1,000 searches ≈ 15,000 tokens ≈ $0.0002 | Each search also embeds the question. |

The token counts are estimates from word counts, not from bge-m3's tokenizer. The storage numbers are measured.

## In my own words

### Embeddings, pgvector and the chat app

The embedding model turns the text into numbers. pgvector gives back the most likely answers. Claude or ChatGPT then makes those answers easy for us to read; in other words, it makes the answer simple for the user to read.

### Threshold and abstention

The system doesn't answer every question. If even the closest answer scores below 0.55, the system says "I don't know" instead of giving a wrong answer. If the system had answered this question anyway, it would have been a hallucination.

### Citations

When we have the document and the rule number, checking the answer is easy. Here's an example: I bought a suit and I had its receipt. My sister didn't like the suit, so we went back to the shop. They checked their record using the receipt and exchanged the suit.

### One company's policy never reaches another

Each company gets the right answer to its own questions, and the system never touches another company's data. If someone asks the same question at the same time, the second question, just like the first, is answered from fresh data. After giving the answer it becomes stateless. In this way one company's data never reaches another.

### The pgvector grant

pgvector picks out answers according to our query and gives us the most likely answer. All the keys were taken back from the cashier, and only this one key was given, because the cashier's only job is to create slips.

## Reflection

- What I learned: I had implemented the steps I've done so far before, but I implemented many things without knowing why. Now the reasons for implementing them have become clear, and every step clears my concepts.
- What was hard and how I solved it: We used pgvector. I have done this before with Qdrant, so this wasn't hard either.
- What I'll learn next: Next, I want to learn how logout, two-factor authentication and forgot password are added to a connector. Every other step is clearing my concepts.
