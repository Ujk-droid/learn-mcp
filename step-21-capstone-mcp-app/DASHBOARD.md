# DASHBOARD.md

The intent-driven inventory dashboard for Stockroom Inventory is the tool `get_sales_and_stock_dashboard` and the MCP Apps widget `ui://stockroom/dashboard.html` (widget name `dashboard`). A user asks "how are we doing?" or "what needs reordering?" and the model chooses this tool; there is no navigation menu and no client-specific code.

## What the tool returns
`get_sales_and_stock_dashboard` is read-only and tenant-scoped. Its only input is `low_stock_limit`, an integer from 1 to 20 that defaults to 5. It returns a short text summary and `structuredContent`:

- `kpis.products`: active products in the signed-in company.
- `kpis.low_stock`: active products at or below their reorder point.
- `kpis.open_pos`: purchase orders with status `draft`, `approved` or `sent`.
- `kpis.on_hand_value`: sum of on-hand quantity times unit cost.
- `low_stock_items`: up to `low_stock_limit` reorder candidates, each with `id`, `sku`, `name`, `on_hand`, `reorder_point` and `reorder_qty`, sorted by how far below the reorder point they are.

On-hand quantity is summed from `stock_movements` per company: `in` adds, `out` subtracts, and `adjustment` adds its signed quantity. Only the verified company's rows are read, through `forTenant` and row-level security.

## What the screen shows
`widgets/dashboard.tsx` renders `structuredContent` in the sandboxed iframe. It shows a "Stock health" heading, four KPI cards (Products, Low / out, Open POs, On-hand value) and a "Reorder candidates" table with SKU, Product, On hand, Point and Reorder qty. The widget receives data through MCP Apps; it does not import server code.

## Choosing this screen
| User intent | Tool | Screen |
| --- | --- | --- |
| "How is stock health?" | `get_sales_and_stock_dashboard` | `dashboard` |
| "What needs reordering?" | `get_sales_and_stock_dashboard` | `dashboard` |
| "Show just the top three low-stock items." | `get_sales_and_stock_dashboard` with `low_stock_limit: 3` | `dashboard` |
| "List all products in the stockroom." | `list_products` | `stock-table` |
| "Which products are low?" | `list_products` with `low_stock_only: true` | `stock-table` |
| "Show product id 1 and its movements." | `get_stock_level` | `reorder-form` |
| "Open purchase order id 2." | `get_purchase_order` | `po-card` |
| "What plan are we on?" | `get_my_plan` | `my-plan` |

There is no date-range or view argument: this is a current-stock snapshot, not a time-series report. No skills, tasks or events are involved.

## Checking it
- Automated tool and screen choice: `npm run evals` reads `evals/prompts.json`; the dashboard rows use `get_sales_and_stock_dashboard` and `ui://stockroom/dashboard.html`.
- Manual pass in Claude and ChatGPT: `evals/dashboard-manual-pass.md`. Results are pending; none are recorded yet.
- Tenant isolation: `tests/tenancy/dashboard-isolation.test.ts` and the other cross-tenant suites.
- Typecheck and tests: `npm run typecheck` and `npm test`.
