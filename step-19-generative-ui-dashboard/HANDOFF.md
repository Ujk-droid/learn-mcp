# Step 19 handoff: generative UI dashboard

Live URL after deploy: https://learn-mcp-step-19.uzma-mcp.workers.dev/mcp

## What was built

The details are in **`DASHBOARD.md`**: the pieces, plus the ten example intents mapped to tools, skills and widgets.

- **A new tool, `show_sales_dashboard`** (read-only):
  - six views: overview, compare, trend, products, customers and categories;
  - for a date range; compare defaults to the period of the same length just before;
  - it answers with **panels** (KPI cards with changes, a bar chart, tables, notes), plus the same numbers as text for the model;
  - it reuses `get_sales_summary`'s SQL, all inside one read-only `forTenant` transaction.
- **A widget library in `widgets/lib/`:**
  - `KpiCard`/`KpiRow`, `BarChart`, `DataTable`, `ReportSection`/`ReportNote` and `PanelView`;
  - one `Format` for money, counts and percentages, and the host's theme through the existing CSS variables;
  - the sales chart now uses the library's `BarChart` and `DataTable`;
  - the form piece stays the order form, and the report piece is the task-status screen.
- **A new widget,** `ui://stockroom/dashboard.html`, which draws whatever panels arrive. Its buttons switch to another view of the same period, through the host, with the user's own token.
- **`monthly-sales-review` skill 1.1.0:** the review now opens the dashboard (compare, then trend) before the product and customer rankings.
- **The eval:**
  - `evals/dashboard-prompts.json`: 20 prompts. 14 should pick the dashboard; 6 should NOT (one number, orders, the order form, the year-end report);
  - `npm run evals:dashboard`: the automated run, written to `evals/dashboard-results.md`;
  - `evals/dashboard-manual-pass.md`: the table for Claude and ChatGPT.
- **Staging isn't carried over** from step 18 (the release process lives there). Step 19 deploys as one Worker, like steps 15 to 17.
- **Own resources:** KV `learn-mcp-step-19-tenant-cache` and 4 queues (`learn-mcp-step-19-{events,order-imports}` and their `-dlq`), created. A fresh `.dev.vars`.

## Test results

- **New tests:**
  - `tests/dashboard.test.ts`: **40/40** (every view against the demo data; it agrees with `get_sales_summary`; 11 bad inputs refused);
  - `tests/tenancy/dashboard-isolation.test.ts`: **7/7** (every view, two companies, nothing crosses; an empty company sees an empty dashboard).
- **Full run:** RESULTS_PLACEHOLDER
- Typecheck, the architecture check and `check:queries` pass.

## Deploy block (run from `step-19-generative-ui-dashboard`)

Same accounts and data as steps 14 to 18 (step 14's D1, the `step-11` branch).

```bash
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:migrate:all:prod
npx wrangler secret put BETTER_AUTH_SECRET < ~/.stockroom-step14-secret
npx wrangler secret put REQUEST_STATE_SECRET < ~/.stockroom-request-state-secret
npm run deploy
```

## Trying it (prompts)

Try these in a company with the demo data, in Claude and in ChatGPT. Each should open the **dashboard** with a different set of panels:

1. "How did we do last quarter?" opens the overview.
2. "Are we doing better this month than last month?" opens compare, with ▲/▼ on each KPI.
3. "Show me the sales trend this year" opens trend.
4. "Who are our top 10 customers?" opens customers.
5. "Just the total for March 2026" should pick `get_sales_summary` (the sales chart), NOT the dashboard.

Then click the view buttons inside the dashboard. The screenshots for the checklist need **two different intents producing two different dashboards**, in Claude and in ChatGPT. Prompts 1 and 2 are the clearest pair.

**Isolation check:** ask the same question signed in to the second company. You should see only its own numbers.

## For NOTES.md (your words; these are only facts to draw on)

The README's last prompt asks for a write-up of where generative UI worked well and where a fixed UI would have been better. What the build showed:

- **Where it worked well:**
  - open questions ("how did we do?", "are we better than last month?") became the right screen with no menu;
  - the same panels serve six views, so a new view is server code only.
- **Where a fixed UI is better:**
  - data entry: the order form is a fixed screen on purpose;
  - a single number: a dashboard is too much for "what was March's total?";
  - anything the user does every day the same way, where a known layout is faster than asking.
- **The risk:** the model may pick the wrong view, or turn "last quarter" into the wrong dates. The eval measures this, and the dates are shown in the dashboard's subtitle so the user can check them.

## Needs your decision

1. **Overlap with `get_sales_summary`:** both can answer "sales by product". The descriptions send simple single groupings to `get_sales_summary` and open questions to the dashboard. If the eval shows the model mixing them up, you can keep both, or make `get_sales_summary` text-only. I haven't changed it.
2. **The automated eval:** it needs Claude API credit (as in step 17). Otherwise use the manual pass, and write the reason in NOTES.md.

## Commit

Commit `step-19-generative-ui-dashboard/` and `.github/workflows/step-19.yml` (the workflow from GitHub Desktop).
