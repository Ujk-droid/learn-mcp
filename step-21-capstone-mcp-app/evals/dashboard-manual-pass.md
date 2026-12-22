# Manual dashboard pass (step 21)

A focused pass for `get_sales_and_stock_dashboard` and the `dashboard` screen, with negative cases that must choose another tool. Use a fresh chat in each client with only the step-21 connector added, signed in to a seeded company. Pass means the named tool ran, the expected args were sensible, and the expected screen appeared. No results are recorded yet.

| Id | Role | Prompt | Expected tool | Expected args | Expected screen | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| d01 | staff | How is stock health overall: products, low-stock items, open POs and on-hand value? | `get_sales_and_stock_dashboard` | `{}` | `dashboard` | — | — |
| d02 | manager | Are we running low on anything this week? | `get_sales_and_stock_dashboard` | `{}` | `dashboard` | — | — |
| d03 | manager | Give me just the five biggest reorder candidates. | `get_sales_and_stock_dashboard` | `{"low_stock_limit": 5}` | `dashboard` | — | — |
| d04 | manager | Show the top three low-stock items. | `get_sales_and_stock_dashboard` | `{"low_stock_limit": 3}` | `dashboard` | — | — |
| d05 | staff | Which products are at or below their reorder point? | `list_products` | `{"low_stock_only": true}` | `stock-table` | — | — |
| d06 | staff | Show me all the products in our stockroom. | `list_products` | `{}` | `stock-table` | — | — |
| d07 | staff | I have product id 1 from the stock table; show its stock level and recent movements. | `get_stock_level` | `{}` | `reorder-form` | — | — |
| d08 | staff | Open purchase order id 2 from the PO list. | `get_purchase_order` | `{}` | `po-card` | — | — |
| d09 | manager | What plan are we on and how many calls are left this month? | `get_my_plan` | `{}` | `my-plan` | — | — |
| d10 | staff | Find the product with SKU STL-RBAR-12. | `list_products` | `{"query": "STL-RBAR-12"}` | `stock-table` | — | — |

Totals: Claude __/10, ChatGPT __/10. The dashboard screen is `ui://stockroom/dashboard.html`; the other screen names come from `src/widgets/resources.ts`. Fill the totals only after running the pass; record dates and client notes in `NOTES.md`.
