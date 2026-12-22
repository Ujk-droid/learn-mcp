# Manual eval pass — prompts (step 21)

One row per prompt in `evals/prompts.json`. Use a fresh chat in each client with only the step-21 connector added, signed in to a seeded company. Pass means the named tool ran with sensible arguments and the expected screen appeared. "First" is before any tool description changes; "final" is after them. No results are recorded yet.

| Id | Role | Prompt | Expected tool | Expected screen | Claude first | Claude final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| p01 | staff | Show me all the products in our stockroom. | `list_products` | `stock-table` | — | — | — | — |
| p02 | staff | Which products are at or below their reorder point? | `list_products` | `stock-table` | — | — | — | — |
| p03 | staff | Find the product with SKU STL-RBAR-12. | `list_products` | `stock-table` | — | — | — | — |
| p04 | staff | I have product id 1 from the stock table; show its stock level and recent movements. | `get_stock_level` | `reorder-form` | — | — | — | — |
| p05 | staff | We counted 50 Mild Steel Rebar 12mm lengths in; record that stock movement, reason: goods received. | `record_stock_movement` | none | — | — | — | — |
| p06 | staff | List our suppliers with their lead times. | `list_suppliers` | none | — | — | — | — |
| p07 | staff | Which supplier takes back unopened stainless sheet, and within how many days? | `search_supplier_terms` | none | — | — | — | — |
| p08 | staff | What is WeldPro Supplies' lead time for sealed welding consumables? | `search_supplier_terms` | none | — | — | — | — |
| p09 | staff | Open purchase order id 2 from the PO list. | `get_purchase_order` | `po-card` | — | — | — | — |
| p10 | staff | How is stock health overall: products, low-stock items, open POs and on-hand value? | `get_sales_and_stock_dashboard` | `dashboard` | — | — | — | — |
| p11 | staff | Give me just the five biggest reorder candidates. | `get_sales_and_stock_dashboard` | `dashboard` | — | — | — | — |
| p12 | staff | Which companies can I work in? | `list_my_companies` | none | — | — | — | — |
| p13 | staff | What currency and fiscal year does my company use? | `get_company_settings` | none | — | — | — | — |
| p14 | manager | Who is in my company and what role does each person have? | `list_company_members` | none | — | — | — | — |
| p15 | manager | Invite sana@example.com to join as staff. | `invite_member` | none | — | — | — | — |
| p16 | manager | Remove ahmed@example.com from the company. | `remove_member` | none | — | — | — | — |
| p17 | manager | Set our currency to USD. | `update_company_settings` | none | — | — | — | — |
| p18 | manager | Create a draft purchase order for Gulf Metals Trading: 20 stainless sheets at 260 each. | `create_purchase_order` | none | — | — | — | — |
| p19 | manager | Approve purchase order id 2. | `approve_purchase_order` | none | — | — | — | — |
| p20 | manager | Send purchase order id 1 to its supplier. | `send_purchase_order` | none | — | — | — | — |
| p21 | manager | What plan are we on and how many calls are left this month? | `get_my_plan` | `my-plan` | — | — | — | — |
| p22 | manager | Upgrade our company to the Team plan. | `upgrade_plan` | none | — | — | — | — |
| p23 | manager | Are we running low on anything this week? | `get_sales_and_stock_dashboard` | `dashboard` | — | — | — | — |
| p24 | manager | Record a stock adjustment: 12 rebar lengths counted, reason: cycle count. | `record_stock_movement` | none | — | — | — | — |
| p25 | manager | Search our supplier terms for net 30 payment terms. | `search_supplier_terms` | none | — | — | — | — |

Totals: first Claude __/25, final Claude __/25, first ChatGPT __/25, final ChatGPT __/25. Fill them only after running the pass; record dates and any client-specific notes in `NOTES.md`.
