https://learn-mcp-step-19.uzma-mcp.workers.dev/mcp

## Deployment & Testing Notes
- Deployed `learn-mcp-step-19` to Cloudflare Workers and seeded demo sales data into the target companies on Neon (`step-11`).
- Verified `show_sales_dashboard` across views (`overview`, `compare`, `trend`, `products`, `customers`, `categories`) with interactive in-widget view switching and tenant isolation across companies, plus captured `claude.png` and `chatgpt.png`.
- Automated `npm run evals:dashboard` was not run because it requires Claude API credits; manual verification was used instead.

## Generative UI vs. Fixed UI
- **Where generative UI worked well:** Open-ended analytical questions (such as quarterly performance or month-over-month comparisons) mapped cleanly to `show_sales_dashboard` panels without forcing users through fixed menus, and adding views stayed largely server-side.
- **Where a fixed UI is better:** Dedicated data-entry flows (like the order form), single-number lookups (`get_sales_summary`), and repetitive daily workflows are faster and clearer with a fixed layout.
- **Risks & trade-offs:** Models can pick a different view or date range than expected, so showing the resolved date range in the dashboard subtitle helps users verify what they are seeing, and keeping `get_sales_summary` for simple single-metric queries avoids dashboard bloat.

Practice: 1 C, 2 D, 3 A, 4 D, 5 C, 6 B, 7 A, 8 B, 9 D, 10 A

I learned how to combine a shared widget library with intent-driven MCP tools and multi-tenant data isolation.
Connecting clients and triggering the right view consistently took careful verification, which I handled by checking live responses and seeding demo data properly.
Next on my own, I will explore billing and distribution patterns in Step 20 and refine how prompts trigger tools across clients.