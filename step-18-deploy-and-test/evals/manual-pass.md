# Manual eval pass (step 18)

One row per prompt in `prompts.json`. Type each prompt into a new chat with only the step 18 connector on, and record **pass** (the expected tool ran, with sensible arguments, and the expected widget showed) or **fail** (write what happened instead).

First pass = before any description change. Final = after the changes you decided on (record them in NOTES.md).

| Id | Role | Prompt | Expected tool | Expected widget | Claude first | Claude final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| p01 | manager | Show me this month's orders. | `list_orders` | `orders-table.html` |  |  |  |  |
| p02 | manager | What were total sales in March 2026? | `get_sales_summary` | `sales-chart.html` |  |  |  |  |
| p03 | manager | Who are our top customers by revenue this year? | `answer_business_question` | none |  |  |  |  |
| p04 | staff | Find the orders for Kestrel Bakery Supplies. | `list_orders` | `orders-table.html` |  |  |  |  |
| p05 | staff | Do we sell anything for gluten-free baking? | `find_products` | none |  |  |  |  |
| p06 | staff | What's our policy on discounts for wholesale customers? | `search_sales_policy` | none |  |  |  |  |
| p07 | manager | What tables does our sales database have? | `describe_schema` | none |  |  |  |  |
| p08 | manager | What are my company's settings, like currency and the large-order threshold? | `get_company_settings` | none |  |  |  |  |
| p09 | manager | Who is in my company? | `list_company_members` | none |  |  |  |  |
| p10 | staff | Which companies can I work in? | `list_my_companies` | none |  |  |  |  |
| p11 | staff | What's in my draft order right now? | `view_draft` | none |  |  |  |  |
| p12 | manager | What happened in the company today? | `list_recent_events` | none |  |  |  |  |
| p13 | manager | Has any month passed our monthly sales threshold this week? | `list_recent_events` | none |  |  |  |  |
| p14 | staff | Open the order form so I can enter a new order. | `open_order_form` | `order-form.html` |  |  |  |  |
| p15 | manager | How is report run 3f1c2b9e-1111-4222-8333-944455556666 doing? | `get_report_status` | `task-status.html` |  |  |  |  |
| p16 | manager | How far along is import 0b6d6a8e-2222-4333-8444-955566667777? | `get_import_status` | none |  |  |  |  |
| p17 | manager | Compare the flat and normalized designs of our sales data. | `compare_designs` | none |  |  |  |  |
| p18 | staff | Record an order for orders@kestrel.example.com: 3 bags of Sourdough Flour 16kg. | `create_order` | none |  |  |  |  |
| p19 | staff | Add 2 Sourdough Flour 16kg to my draft order for orders@kestrel.example.com. | `add_to_draft` | none |  |  |  |  |
| p20 | staff | Submit my draft order. | `submit_draft` | none |  |  |  |  |
| p21 | staff | Throw away my draft order. | `clear_draft` | none |  |  |  |  |
| p22 | manager | Build the 2025 sales report. | `generate_sales_report` | `task-status.html` |  |  |  |  |
| p23 | manager | Approve report run 3f1c2b9e-1111-4222-8333-944455556666 for publishing. | `approve_report` | none |  |  |  |  |
| p24 | manager | Stop report run 3f1c2b9e-1111-4222-8333-944455556666, I don't need it. | `cancel_sales_report` | none |  |  |  |  |
| p25 | manager | Import these orders: order_ref,order_date,customer_email,product,quantity
IMP-9,2026-03-11,orders@kestrel.example.com,Sourdough Flour 16kg,4 | `bulk_import_orders` | none |  |  |  |  |
| p26 | manager | Invite sana@example.com to the company as a member. | `invite_member` | none |  |  |  |  |
| p27 | manager | Remove ahmed@example.com from the company. | `remove_member` | none |  |  |  |  |
| p28 | manager | Change our currency to USD. | `update_company_settings` | none |  |  |  |  |
| p29 | manager | Set our monthly revenue target in the playbook to 50000. | `update_company_playbook` | none |  |  |  |  |
| p30 | manager | Add a policy called returns: 1. Returns within 14 days. 2. Unopened goods only. | `add_policy_document` | none |  |  |  |  |

**Totals:** Claude first __/30, final __/30. ChatGPT first __/30, final __/30.
