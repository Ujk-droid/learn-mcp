# Step 21 Capstone MCP App — Notes & Verification Log

- **Project:** `learn-mcp-step-21` (`step-21-capstone-mcp-app`)
- **Live Worker URL:** `https://learn-mcp-step-21.uzma-mcp.workers.dev`
- **Last Verified Version ID:** `2c656aa5-5f90-41e0-a93f-ed5aa0497017`
- **Tenant / Org Verified:** Apex Steel (`org_apex_steel`) synced to personal account (`uzma21@test.com`, org ID `uQ2gzC2LWEu4OCCpEUmn9sE1ZLWXbA0B`) and also synced to `F8SSn09uF6gHr4VLinWxH1gCGOpQlSCz` for parity
## Defence Video
- [Step 21 Capstone Defence Video](https://youtu.be/QnnC_aTMn20)


## Key Fixes & Features
1. **PostgreSQL `bigint` ID Coercion (`src/tools/*`)**
   - `node-postgres` returns `bigint` IDs as strings, which previously failed Zod `z.number().int()` validation.
   - Coerced IDs with `Number(...)` and widened row ID types to `number | string` in:
     - `src/tools/inventory.ts` (`list_products`, `get_stock_level`, `record_stock_movement`)
     - `src/tools/purchase-orders.ts` (create, approve, send, get PO handlers + line `product_id`)
     - `src/tools/suppliers.ts` (`list_suppliers`)
     - `src/tools/dashboard.ts` (`low_stock_items`)
2. **Stockroom Dashboard Inline SVG Chart (`widgets/dashboard.tsx`, `widgets/shared/styles.css`)**
   - Added a lightweight `StockCompareChart` comparing **On hand** vs **Reorder point** per SKU with legend, responsive `viewBox`, and `0`-value handling.
   - Built widgets (`widgets/dist/bundle.ts`) and passed `npm run typecheck`.
3. **Opening Stock Sync (`stock_movements`)**
   - Synced opening movements so live KPIs reflect real inventory instead of `0.00`:
     - Products: `6`
     - Low / out: `2` (`WLD-MIG-ER70S6` 9 vs 10, `SS-SHT-304-2` 6 vs 8)
     - Open POs: `0`
     - On-hand value: `7,304.00`

## Live Verification (Claude)
- **Stockroom Dashboard & `list_products`:** Rendered KPIs, 6 SKUs, and comparison chart with no schema errors.
- **Supplier Return Policies (RAG):** Verified terms for Prime Steel Distributors (Net 15), Gulf Metals Trading (Net 30), and WeldPro Supplies (Net 30).
- **Abstention Check:** Properly refused/abstained on unrecorded warehouse chemical/pet rules.
- **Billing / Subscription:** Verified Free plan (`20/300` calls, resets `2027-01-01`), Team (`$29/mo`), Business (`$99/mo`), and Stripe Checkout upgrade flow.

## Architecture Note
- This is an MCP App (`@modelcontextprotocol/ext-apps`), so UI renders inside the AI host via registered tools and widget resources rather than standalone multi-page frontend web routes.

## My Own Words & Reflection
Working through this capstone taught me how differently an MCP App behaves compared to a traditional full-stack web app. At first, I kept looking for standard frontend routes and dashboard charts—until I realized the AI host itself *is* the interface, and our job is to feed it clean, strongly typed tool outputs and lightweight widgets.

The biggest hands-on lesson was debugging real data end-to-end:
- Even when migrations and seeding succeed, a subtle type mismatch like PostgreSQL `bigint` returning as a string can break Zod validation at runtime. Fixing that cleanly across `inventory`, `suppliers`, `purchase-orders`, and `dashboard` tools made everything click.
- Seeing `On-hand value: 0.00` reminded me how important it is to verify *all* related tables (`stock_movements`, not just products and suppliers) before trusting a dashboard.
- Once I synced the opening steel stock and added a pure inline SVG bar chart, watching Apex Steel's real inventory, return policies, abstention guardrail, and Stripe billing plans render seamlessly inside Claude felt like putting a production SaaS product right inside a chat window.

If I take this further for real client work at TechExa Vision, I'd keep the same incremental discipline: separate tenant orgs, strict schema validation, human-in-the-loop approvals for destructive actions, and lightweight visual widgets that give business owners instant clarity without bloating the bundle.
