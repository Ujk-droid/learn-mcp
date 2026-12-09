**Live MCP URL:** https://learn-mcp-step-13.uzma-mcp.workers.dev/mcp

# Step 13 notes: Durable Jobs with Cloudflare Workflows

Stockroom's year-end sales reports take minutes to build and must wait for a manager's approval before they are published. The sales assistant now runs each report as a Cloudflare Workflow inside the same Worker that serves `/mcp`: every step's result is saved, a failed step is retried, the job survives crashes and redeploys, and the model can check on it at any time.

## What I built

| Piece | What it does |
| --- | --- |
| **`SalesReportWorkflow`** | The durable job (`learn-mcp-step-13-sales-report`), defined in this Worker and started by its tools. Every step's result is saved, and database steps are retried 3 times with growing delays |
| **`start_sales_report`** | Records the run in Neon, starts a Workflow instance with the same id, and returns the **run ID at once**, before the report is ready. The run carries the tenant envelope (company, user, request) from the verified token |
| **`get_report_status`** | The run's state, the step it is on, why it ended if it did, and once the report is saved a short summary (revenue, orders, best month, top products and customers) |
| **`approve_report`** | **Company admins only.** Sends the approval event the run is waiting for. The approver is the signed-in user, never a tool input |
| **Migration `0014_sales_reports.sql`** | **Additive only**: one new table, `sales_reports`, under forced row-level security |

The Workflow's steps, in order:

1. **Check access:** the user who started the report is still a member of the company.
2. **Read orders, in pages of 200:** each page is saved as a small summary, never the raw rows.
3. **Compute summary:** totals, the twelve months, the best month, and the top products and customers.
4. **Save report:** stored in Neon; the run now waits for approval.
5. **Wait for approval, up to 7 days:** the instance sleeps (no CPU, no cost) until an admin approves, or ends as expired.
6. **Publish, with a re-check:** right before publishing, the server re-reads in D1 that the approver is **still an admin** and the starter is **still a member**. If either right is gone, nothing is published and the run ends as refused, with a reason.

- **Safe to retry.** Reading only reads, saving writes the same report again, and publishing only changes a run that is still waiting, so a step that runs twice changes nothing twice.
- **A run is looked up in Neon first.** Under row-level security, another company's run ID is "not found" (the same as a made-up one) before the Workflow is ever touched.

## Resources

- **Own:** D1 **`learn-mcp-step-13-auth`** (its own users, companies, signing keys and `BETTER_AUTH_SECRET`), KV `learn-mcp-step-13-tenant-cache`, and queues `learn-mcp-step-13-order-imports` and `-dlq` (for the bulk import copied from step 12).
- **Shared with steps 11 and 12** because my free-plan limits are full (Hyperdrive 10/10, Neon branches 10/10): both Hyperdrive configs and the Neon branches `step-11` and `step-11-dev`. That is why migration 0014 only adds a table.

## Tests

The full run: **334 passed, 1 skipped, 4 failed**, plus **2 test files whose setup or cleanup hooks failed**. All of them were Neon network failures ("proxy request failed, cannot connect", timeouts), or a knock-on lock timeout left behind by a timed-out test.

- One cleanup hook was too slow for Vitest's default 10 seconds (it deletes rows from 16 tables, one round trip each), so I raised the hook timeout to 60 seconds.
- The re-runs then passed: **70/70** (the five affected files) and **15/15** (the file with the slow hook).
- The skipped test only runs when the enterprise (dedicated) database can't be reached.

New tests cover:
- the full flow through the tools: start, wait, approve, publish;
- two pages of orders;
- a step that fails twice and is retried;
- a step that always fails (the run ends as failed, with a reason);
- an approval that never comes (expired);
- approve_report refused for a member;
- the approver **demoted between approval and publish** (not published);
- the starter removed (refused);
- an approval from another company's admin (refused);
- another company's run ID ("not found");
- a dedicated-tier company's report, which uses its own database.

## Live test results

| Client | User | What happened |
| --- | --- | --- |
| **Claude** | uzma13@test.com | Run `e50d1412…` reached **awaiting_approval**: revenue **1,084.15** from **10 orders**, best month **December**, top product **Arabica Coffee Beans 1kg**. Approved and **published** |
| **ChatGPT** | enzo13@test.com | Run `3bb34e53…`: the same flow, **published** at 18:01:29 UTC |

- **Tenant isolation:** Enzo asking for Uzma's run ID got **"No report run … in your company"**, the same answer as a made-up ID.

## In my own words

- Why each workflow step is saved: In the same way, when we are doing a task, like a video game, it has steps. When one step is done, we move to the second. And if we start the game the next day, we continue from the steps ahead.
- Why admin approval before publishing: When our school issues students' report cards, or when we ask the bank for a statement on hard copy, the principal's approval is required.
- Why the role is checked again at publish: This happens because if a super admin has disabled an admin, then when the report goes out, it is checked at that moment whether they are disabled or active.
- Why Enzo can't see Uzma's report: Because their companies are different. The server looks for the report only inside the signed-in user's own company, so Enzo's company can't find Uzma's report.

## Screenshots

- `claude.png`: starting a report in Claude, checking it until it is ready, and approving it
- `chatgpt.png`: the same flow in ChatGPT, through to published

## Reflection

- What I learned: In this, I learned how a workflow is designed: after one piece of work is done, the second one starts.
- What was hard and how I solved it: Everything in this went very well, and nothing felt hard.
- What I'll learn next: The next steps, in sha Allah, will go very well.
