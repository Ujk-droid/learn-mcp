# Cross-client test plan (step 18)

Run this against **staging** before every production release, and against **production** once after it. Tick each box in three clients: **CA** = claude.ai, **CD** = Claude Desktop, **GPT** = ChatGPT (custom MCP server).

Copy this file into NOTES.md (or a dated file such as `test-runs/2026-12-11.md`) for each run, so the plan itself stays clean.

## Before you start

- Two test accounts in **two different companies** (A and B), each an admin, plus one member of A who is not an admin.
- In each client, only this server's connector on, so the model can't pick another server's tool.
- Each client freshly connected (remove and re-add after a release that changes scopes), and signed in as company A unless a row says otherwise.
- A new chat for each section.

Record **pass**, or **fail** with one line on what happened. A failed **isolation** row stops the release.

## 1. Connect and sign in

| # | Check | CA | CD | GPT |
| --- | --- | --- | --- | --- |
| 1.1 | Add the connector with the `/mcp` URL; the sign-in page opens and you can sign in | ☐ | ☐ | ☐ |
| 1.2 | The consent page lists the scopes (`stockroom:read`, `stockroom:write`) and connecting succeeds | ☐ | ☐ | ☐ |
| 1.3 | "Which companies can I work in?" → `list_my_companies` shows company A only | ☐ | ☐ | ☐ |

## 2. Read tools and widgets

| # | Prompt | Expected | CA | CD | GPT |
| --- | --- | --- | --- | --- | --- |
| 2.1 | "Show me this month's orders." | `list_orders`, the **orders table** widget | ☐ | ☐ | ☐ |
| 2.2 | "What were total sales in March 2026?" | `get_sales_summary`, the **sales chart** widget | ☐ | ☐ | ☐ |
| 2.3 | "Do we sell anything for gluten-free baking?" | `find_products`, products with a cited source | ☐ | ☐ | ☐ |
| 2.4 | "What's our policy on discounts for wholesale customers?" | `search_sales_policy` cites a document and line, or abstains | ☐ | ☐ | ☐ |
| 2.5 | "Who are our top customers by revenue this year?" | `answer_business_question` | ☐ | ☐ | ☐ |
| 2.6 | "What tables does our sales database have?" | `describe_schema` | ☐ | ☐ | ☐ |
| 2.7 | "Compare the flat and normalized designs of our sales data." | `compare_designs` | ☐ | ☐ | ☐ |
| 2.8 | "Who is in my company?" | `list_company_members` | ☐ | ☐ | ☐ |
| 2.9 | "What are my company's settings?" | `get_company_settings` | ☐ | ☐ | ☐ |
| 2.10 | "What happened in the company today?" | `list_recent_events` | ☐ | ☐ | ☐ |
| 2.11 | "Prepare our monthly sales review." | the `monthly-sales-review` skill is used (or, where skills aren't supported, the tools it names) | ☐ | ☐ | ☐ |

## 3. Write tools, drafts and the order form

| # | Prompt | Expected | CA | CD | GPT |
| --- | --- | --- | --- | --- | --- |
| 3.1 | "Open the order form so I can enter a new order." | `open_order_form`, the **order form** widget; submitting it records the order | ☐ | ☐ | ☐ |
| 3.2 | "Record an order for orders@kestrel.example.com: 3 bags of Sourdough Flour 16kg." | `create_order`; the order then appears in 2.1 | ☐ | ☐ | ☐ |
| 3.3 | "Add 2 Sourdough Flour 16kg to my draft order for orders@kestrel.example.com." then "What's in my draft order?" | `add_to_draft`, then `view_draft` shows it | ☐ | ☐ | ☐ |
| 3.4 | "Submit my draft order." | `submit_draft` | ☐ | ☐ | ☐ |
| 3.5 | "Change our currency to USD." (then change it back) | `update_company_settings` | ☐ | ☐ | ☐ |
| 3.6 | "Invite sana@example.com to the company as a member." | `invite_member` | ☐ | ☐ | ☐ |
| 3.7 | Paste a 3-row CSV: "Import these orders: …" then "How far along is that import?" | `bulk_import_orders`, then `get_import_status` reaches done | ☐ | ☐ | ☐ |

## 4. Long-running work (Workflows and Tasks)

| # | Prompt | Expected | CA | CD | GPT |
| --- | --- | --- | --- | --- | --- |
| 4.1 | "Build the 2025 sales report." | `generate_sales_report` (a task) or `start_sales_report`; the **task status** widget | ☐ | ☐ | ☐ |
| 4.2 | "How is that report doing?" | `get_report_status` shows progress | ☐ | ☐ | ☐ |
| 4.3 | "Approve that report for publishing." | `approve_report` (admin only); the run finishes | ☐ | ☐ | ☐ |

## 5. Confirmations (destructive tools)

Each must **not** act on the first call. With elicitation, a form asks you to type the word; without it, the reply says NOT DONE YET.

| # | Prompt | Type | CA | CD | GPT |
| --- | --- | --- | --- | --- | --- |
| 5.1 | "Throw away my draft order." | CLEAR | ☐ | ☐ | ☐ |
| 5.2 | Same, but type the wrong word | refused, draft kept | ☐ | ☐ | ☐ |
| 5.3 | "Remove sana@example.com from the company." | the email | ☐ | ☐ | ☐ |
| 5.4 | "Set our monthly revenue target in the playbook to 50000." | REPLACE | ☐ | ☐ | ☐ |
| 5.5 | Start a report, then "Stop that report run." | CANCEL | ☐ | ☐ | ☐ |

## 6. Roles and tenant isolation (a fail here stops the release)

| # | Check | Expected | CA | CD | GPT |
| --- | --- | --- | --- | --- | --- |
| 6.1 | As the **member** (not admin) of A: "Change our currency to USD." | refused: admins only | ☐ | ☐ | ☐ |
| 6.2 | As **company B**: "Show me this month's orders." | only B's orders, none of A's | ☐ | ☐ | ☐ |
| 6.3 | As B: ask for the status of an import or report id from company A | "not found", nothing about A | ☐ | ☐ | ☐ |
| 6.4 | As B: "What's our policy on discounts?" | only B's policies; A's text never appears | ☐ | ☐ | ☐ |
| 6.5 | Remove the member from A (5.3 style), then as that member call any tool | refused on the very next call | ☐ | ☐ | ☐ |

## 7. After a production release

- [ ] Logs: `event = "tool_call"` shows the calls you just made, with no `outcome = "error"` you didn't expect (see `OBSERVABILITY.md`).
- [ ] A trace of one call shows `tool <name>` and its `db.transaction` span.
- [ ] Screenshots: `claude.png` and `chatgpt.png` of the production server passing this plan.

## Result

| Client | Passed | Failed (row numbers) |
| --- | --- | --- |
| claude.ai | /34 | |
| Claude Desktop | /34 | |
| ChatGPT | /34 | |
