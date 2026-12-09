**Live MCP URL:** https://learn-mcp-step-12.uzma-mcp.workers.dev/mcp

# Step 12 notes: Background Work with Queues

Stockroom's customers arrive with years of orders in a CSV file. The sales assistant can now import them in the background: a tool queues the rows and answers at once, the same Worker that serves `/mcp` writes the orders later, retries what fails because of the infrastructure, and reports bad rows with a reason, while the chat keeps answering.

## What I built

| Piece | What it does |
| --- | --- |
| **`bulk_import_orders`** | Company admins only. Checks the CSV header and size limits, records the import in Neon, puts the rows on the **`learn-mcp-step-12-order-imports`** queue in batches (whole orders, at most 50 rows each), and returns an **`import_id` at once**, before any order is saved. Every message carries the tenant envelope (company, user, request) from the verified token |
| **Queue consumer** | The Worker's `queue()` handler. Before each batch it re-checks in D1 that the user who started the import is still a member and still an admin; if not, the import is stopped with a reason. **Bad rows become failed rows with a reason** (unknown customer or product, bad date or quantity, an order reference that already exists) and are never retried. **Only infrastructure errors retry** (the database unavailable, two copies of a message racing), with a growing delay |
| **Dead-letter queue** | `learn-mcp-step-12-order-imports-dlq`, with its own consumer. A batch that failed every retry has its rows marked failed ("Import it again"), so the import still finishes instead of showing "in progress" forever |
| **`get_import_status`** | Rows imported, rows failed (the first 10 with line number, order reference and reason, then a count of the rest), rows pending, and the state. Shows **only the caller's own imports**: another user's or another company's ID gets the **same "not found" as a made-up one** |
| **Migration `0013_order_imports.sql`** | **Additive only**: two new tables (`imports`, `import_row_results`) under forced row-level security, and two new nullable columns on `orders` (`import_id`, `import_row`) with a unique index |

- **Safe to deliver twice.** A queue delivers each message at least once, so a message can arrive again. Each batch's orders and one result per row are saved in ONE transaction, and a row that already has a result is skipped, so a redelivered batch changes nothing. The unique index on `orders (org_id, import_id, import_row)` is a second lock.
- **The company comes only from the envelope.** No CSV column can choose the company, and prices come from the catalog, never from the file.

## Tests

`npm test`: **320 passed, 1 skipped, 3 failed** on the first full run.

- 1 failure was the data-matrix test that checks the tool list: its expected list didn't include the two new tools yet. Fixed by adding `bulk_import_orders` and `get_import_status`.
- 2 failures were Neon network timeouts ("proxy request failed, cannot connect").
- The re-run of those two files passed **27/27**.
- The skipped test only runs when the enterprise (dedicated) database can't be reached.

New tests cover: a duplicate delivery, two copies of a message at once, the database unreachable (retry), the dead-letter queue, a user **removed** mid-import and a user **demoted** mid-import (the remaining batches are refused), a forged or tampered envelope, another company's import ID, and a dedicated-tier company importing into its own database.

## Shared resources (free-plan limits)

My free-plan limits are full (Hyperdrive 10/10, Neon branches 10/10), so step 12 **reuses step 11's** Hyperdrive configs, Neon branches (`step-11`, `step-11-dev`), D1 (`learn-mcp-step-11-auth`) and KV. Only the Worker and the two queues are new. That is why migration 0013 had to be additive only: step 11's live Worker uses the same branches.

Better Auth encrypts the signing keys it keeps in D1 with `BETTER_AUTH_SECRET`, so both Workers need the same secret. Both got **one new `BETTER_AUTH_SECRET`**, and the shared D1's sessions, tokens and signing keys were reset, so everyone signed in and reconnected again.

## Live test results

The same CSV in both apps: 8 rows in 6 orders, with 2 deliberately bad rows.

| Client | User and company | What happened |
| --- | --- | --- |
| **Claude** | uzma12@test.com (uzmajamshed's company) | Import `5570b593…`: 8 rows, **6 imported, 2 failed**. Orders **IMP-1201 to IMP-1204** created, total **285.05** |
| **ChatGPT** | enzo@test.com (Enzo's company) | Same CSV: **6 imported, 2 failed**, orders **IMP-1201 to IMP-1204** created |

The two failed rows, in both apps:

| Line | Order | Reason |
| --- | --- | --- |
| 8 | IMP-1205 | "Mango Tea 50 bags" is not in the catalog |
| 9 | IMP-1206 | quantity "two" is not a whole number |

- **Each company has its own IMP-1201 to IMP-1204**, because order references are unique per company.
- **Tenant isolation:** Enzo asking for Uzma's import ID got **"No import … started by you"**, the same answer as a made-up ID.

## Problem I found

**Sign-in kept saying "That didn't work".** DevTools showed that `/api/auth/sign-up/email` returned **400 `{"error":"invalid_signature"}`**. The sign-in page's link is signed and expires, and my page had been open too long. **Starting the connection again** from the app gave a fresh link and fixed it.

I had also forgotten my passwords, and the auth I built has no "forgot password" yet, so I reset them with a one-off script (`scripts/reset-password.mjs`, git-ignored, never committed). I also made a new account, **uzma12@test.com**.

## In my own words

- When we go to a clinic or a bank, we first get a token, then we wait, and after that our check-up happens. It means we get a response that our turn will come.
- When a teacher checks copies, she puts a red mark only on the mistakes, and checks the rest that are correct.
- If we ask about anything in someone else's account, the bank won't tell us. In the same way, when we gave someone else's ID and asked from our own account, no answer came.
- How bulk_import_orders would change with file uploads: Right now we paste the CSV text into the chat. With a bulk file upload, even if there are many rows, we can upload it at one time and the server will read it at once. I have also built 3 projects with bulk file upload, so we don't have to add products manually one by one. Both methods are fine, but I found the bulk one easier.

## Screenshots

- `claude.png`: starting the bulk import in Claude and its status, with the two failed rows
- `chatgpt.png`: the same import and status in ChatGPT, with the two failed rows

## Reflection

- What I learned: I learned how we can make our work easier by building a custom connector.
- What was hard and how I solved it: I hadn't added logout to the sign-up, I forgot my password, and I hadn't added "forgot password" either, so I was very disturbed. I went into DevTools and checked.
- What I'll learn next: Next, in sha Allah, I will add forgot password and logout too.
