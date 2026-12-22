# Dashboard eval: manual pass (step 19)

One row per prompt in `dashboard-prompts.json`. Use a new chat with only the step 20 connector on, signed in to a company with the demo data. **Pass** = the expected tool ran with sensible arguments AND the expected widget showed. Otherwise write what happened.

| Id | Role | Prompt | Expected tool | Expected view or args | Widget | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| d01 | manager | How did we do last quarter? | `show_sales_dashboard` | `{"view":"overview"}` | `dashboard.html` |  |  |
| d02 | manager | Give me a sales overview for 2026 so far. | `show_sales_dashboard` | `{"view":"overview","from":"2026-01-01"}` | `dashboard.html` |  |  |
| d03 | manager | Compare October 2026 with September 2026. | `show_sales_dashboard` | `{"view":"compare","from":"2026-10-01","to":"2026-10-31"}` | `dashboard.html` |  |  |
| d04 | manager | Are we doing better this month than last month? | `show_sales_dashboard` | `{"view":"compare"}` | `dashboard.html` |  |  |
| d05 | manager | Compare Q3 2026 with Q2 2026. | `show_sales_dashboard` | `{"view":"compare","from":"2026-07-01","to":"2026-09-30"}` | `dashboard.html` |  |  |
| d06 | manager | Show me the sales trend month by month this year. | `show_sales_dashboard` | `{"view":"trend"}` | `dashboard.html` |  |  |
| d07 | manager | Is revenue growing or shrinking since March 2026? | `show_sales_dashboard` | `{"view":"trend","from":"2026-03-01"}` | `dashboard.html` |  |  |
| d08 | manager | Which products are our best sellers in 2026? | `show_sales_dashboard` | `{"view":"products"}` | `dashboard.html` |  |  |
| d09 | staff | What sold best last month? | `show_sales_dashboard` | `{"view":"products"}` | `dashboard.html` |  |  |
| d10 | manager | Who are our top 10 customers this year? | `show_sales_dashboard` | `{"view":"customers","top":10}` | `dashboard.html` |  |  |
| d11 | manager | Which customers bought the most in Q2 2026? | `show_sales_dashboard` | `{"view":"customers","from":"2026-04-01","to":"2026-06-30"}` | `dashboard.html` |  |  |
| d12 | manager | How is each product category doing? | `show_sales_dashboard` | `{"view":"categories"}` | `dashboard.html` |  |  |
| d13 | manager | Build me a dashboard for November 2026. | `show_sales_dashboard` | `{"view":"overview","from":"2026-11-01","to":"2026-11-30"}` | `dashboard.html` |  |  |
| d14 | staff | What was total revenue in March 2026, just the number? | `get_sales_summary` | `{"by":"month","from":"2026-03-01","to":"2026-03-31"}` | `sales-chart.html` |  |  |
| d15 | staff | Sales by category for January 2026. | `get_sales_summary` | `{"by":"category","from":"2026-01-01","to":"2026-01-31"}` | `sales-chart.html` |  |  |
| d16 | staff | Show me the orders from last week. | `list_orders` | `{}` | `orders-table.html` |  |  |
| d17 | staff | List the orders for Kestrel Bakery Supplies. | `list_orders` | `{"customer":"Kestrel"}` | `orders-table.html` |  |  |
| d18 | staff | I need to enter a new order. | `open_order_form` | `{}` | `order-form.html` |  |  |
| d19 | manager | Prepare the full 2025 sales report for the board. | `generate_sales_report` | `{"from_year":2025}` | `task-status.html` |  |  |
| d20 | manager | Prepare our monthly sales review for October 2026. | `show_sales_dashboard` | `{"view":"compare","from":"2026-10-01","to":"2026-10-31"}` | `dashboard.html` |  |  |

**Totals:** Claude __/20, ChatGPT __/20.
