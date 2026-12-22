# The intent-driven sales dashboard (step 19)

A manager asks in plain language. The model turns the question into a **view** and a **date range**, then calls `show_sales_dashboard`. The tool reads the numbers from Neon (scoped to the caller's company) and answers with **panels**. The dashboard widget draws them with the widget library in `widgets/lib/`. Nobody has to learn a fixed dashboard: the screen fits the question.

## The pieces

| Piece | Where | Role |
| --- | --- | --- |
| `show_sales_dashboard` | `src/tools/sales-dashboard.ts` | Six views: overview, compare, trend, products, customers, categories. It answers with panels, plus the same numbers as text for the model |
| Panels | the schema in the same file; `widgets/lib/types.ts` | `kpis`, `chart`, `table` and `note`: the contract between the server and the screens |
| The widget library | `widgets/lib/` | `KpiCard`/`KpiRow`, `BarChart`, `DataTable`, `ReportSection`/`ReportNote` and `PanelView`. The form piece is the order form, and the long report is the task-status screen |
| The dashboard screen | `widgets/dashboard.tsx` (`ui://stockroom/dashboard.html`) | Draws the panels, with buttons for another view of the same period |
| The skill | `skills/monthly-sales-review` (1.1.0) | The monthly review now opens the dashboard's compare and trend views |

## Ten example intents

| # | The manager asks | Tool and arguments the model should choose | Skill | Widget |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_sales_dashboard` `view: overview`, the last quarter's dates | none | Dashboard: KPIs, months, top products and customers |
| 2 | "Are we doing better than last month?" | `show_sales_dashboard` `view: compare`, this month (the month before is the default comparison) | none | Dashboard: KPIs with changes, categories side by side |
| 3 | "Show me the trend this year" | `show_sales_dashboard` `view: trend`, from 1 January | none | Dashboard: months chart, month-on-month table |
| 4 | "What sold best last month?" | `show_sales_dashboard` `view: products` | none | Dashboard: products chart and table |
| 5 | "Who are our top 10 customers?" | `show_sales_dashboard` `view: customers`, `top: 10` | none | Dashboard: customers chart and table |
| 6 | "How is each category doing?" | `show_sales_dashboard` `view: categories` | none | Dashboard: categories |
| 7 | "Prepare our monthly sales review" | `show_sales_dashboard` (compare, then trend), `get_sales_summary` (product, customer), `list_orders` | `monthly-sales-review` (+ `company-playbook`) | Dashboard, sales chart, orders table |
| 8 | "Just the total for March" | `get_sales_summary` `by: month`, March | none | Sales chart |
| 9 | "Show me last week's orders" | `list_orders` with the dates | none | Orders table |
| 10 | "I need to enter a new order" | `open_order_form` | none | Order form |

Intents 8 to 10 deliberately go to other tools: a single number, individual orders and data entry don't need a dashboard. The tool descriptions say so, and the eval checks that the model keeps them apart.

## Checking it

- **Tests:**
  - `tests/dashboard.test.ts`: every view against the demo data; it agrees with `get_sales_summary`; inputs are refused before any query;
  - `tests/tenancy/dashboard-isolation.test.ts`: every view, two companies, nothing crosses.
- **The eval:** `evals/dashboard-prompts.json` holds 20 prompts with the expected tool, arguments and widget.
  - Automated: `npm run evals:dashboard`, which writes `evals/dashboard-results.md`.
  - By hand: `evals/dashboard-manual-pass.md`.
