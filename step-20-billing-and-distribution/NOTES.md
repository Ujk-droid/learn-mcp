# Step 20 Notes — Billing and Distribution (`learn-mcp-step-20`)

## Deployment & MCP Endpoint
- **Worker URL:** `https://learn-mcp-step-20.uzma-mcp.workers.dev`
- **MCP Endpoint:** `https://learn-mcp-step-20.uzma-mcp.workers.dev/mcp`

## Auth & OAuth 2.1
- **Provider:** Better Auth OAuth 2.1 enforced on `/mcp` (`requireMcpAuth`).
- **Routes & Pages:** `/api/auth/*`, `/.well-known/oauth-protected-resource`, `/sign-in`, `/consent`.

## Billing & UI Architecture
- **Tools:** `get_my_plan`, `show_sales_dashboard`, `upgrade_plan`.
- **Widget:** `widgets/my-plan.tsx` (plan usage & comparison view; no checkout form inside the widget).
- **Checkout Flow:** Browser-based Stripe Checkout via `/billing/checkout` (sealed link) with webhook-driven plan updates; **no standalone `/pricing` page**.

## Seeded Data & Recent Test/Commit
- **Seeded Company:** `uzma1919's company` (`2ABI7fhSot6b0KFL14yJfS4ho4UFOsq3`) verified across dev/prod sales data.
- **Recent Commit:** `cb51e11` (`tests/tenancy/data-matrix.test.ts` updated for Step 20 billing and dashboard tools).

## In My Own Words (Step 20 & Architecture)
`learn-mcp-step-20` (`https://learn-mcp-step-20.uzma-mcp.workers.dev/mcp`) aik multi-tenant MCP server hai jo Cloudflare Workers par chalta hai aur Better Auth ke zariye OAuth 2.1 enforce karta hai. Is step mein billing aur monetization chat ke andar kisi standalone `/pricing` cards page ke bajaye server-side plan checks, `get_my_plan`, `show_sales_dashboard`, `upgrade_plan`, `widgets/my-plan.tsx` (plan usage/comparison view), aur browser-based Stripe Checkout (`/billing/checkout` sealed link + webhooks) ke zariye handle hoti hai. Dev/prod verification ke liye `uzma1919's company` (`2ABI7fhSot6b0KFL14yJfS4ho4UFOsq3`) ka data seeded hai, aur `tests/tenancy/data-matrix.test.ts` ki update commit `cb51e11` mein record hui.

## Reflection (3 Lines)
- **What I learned:** Multi-tenant MCP servers mein billing enforcement server aur webhooks ke haath mein rehti hai, aur test matrix ko naye tools ke saath sync rakhna zaroori hai.
- **What was hard and how I got past it:** Repo root boundary, untracked files, aur pricing UI expectations ke darmiyan clarity lena mushkil tha; maine `git show --stat HEAD`, `src/billing/*` checks, aur read-only audits se confirm kiya ke koi extra `/pricing` route zaroori nahi.
- **What I will learn next on my own:** Step 21 capstone ke brief se inventory/purchasing MCP app design karna, aur live OAuth flows mein edge-case token/webhook debugging ko mazeed mazboot karna.

## Capstone Pitch Draft (`step-21-capstone-mcp-app`)
- **Service to sell first:** Inventory, stock-reorder, aur quotation/purchasing MCP App (with plan limits and human-in-the-loop approvals).
- **Target buyers:** GCC SMEs (retailers, clinics, salons, bakeries) aur custom fabrication/steel workshops jo WhatsApp/manual sheets se MCP-driven workflows par shift karna chahte hain.
- **Price per result:** Draft benchmark — monthly base retainer plus per-reconciled-PO / per-automated-quote outcome tier (finalize after client pilot margins).

## Claude.ai & ChatGPT Connection Checklist
- [ ] Configure MCP server URL as `https://learn-mcp-step-20.uzma-mcp.workers.dev/mcp`.
- [ ] Complete OAuth 2.1 sign-in and consent flow; verify `BETTER_AUTH_URL` redirect alignment.
- [ ] Run smoke tests: `get_my_plan`, `show_sales_dashboard`, and `upgrade_plan` (test-mode Stripe checkout).
- [ ] **OpenAI Guideline 5.1 Reminder:** For a listed ChatGPT plugin/connector setting, keep server-side plan limits enforced while omitting plan promos or checkout links inside the listing experience.
