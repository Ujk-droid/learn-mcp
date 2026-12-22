# CLIENT.md — Stockroom Inventory handover draft

> Draft. Nothing here has been sent to a client. Discovery notes and demo feedback are placeholders until an interview and demo happen; acceptance tests are pending.

## Client and discovery notes
- Client in the brief: Stockroom, a startup selling AI-native back-office software to small distributors and retailers. The real pilot client is to be named.
- Discovery interview: not yet held. Questions for a 30-minute call: how stock is counted today, who may approve a reorder, which supplier terms cause disputes, how many products and purchase orders are handled each month, and which chat clients the team uses.
- Working assumptions from the brief, not client-confirmed: staff need to find stock quickly; managers approve and send purchase orders; supplier return and lead-time terms are asked about often.

## Proposal
Build Stockroom Inventory as a remote MCP app on Cloudflare Workers. The required core is stock listing, stock-level detail, stock movements, suppliers, purchase orders, team management with `staff` and `manager` roles, company settings, and the intent-driven dashboard tool `get_sales_and_stock_dashboard`.

The two justified extras are supplier-terms search with pgvector and Stripe test-mode self-serve billing. Everything uses standard MCP tools and MCP Apps widgets. Clients without elicitation use the two-call confirmation fallback; no client-specific APIs are used.

Out of scope: SSO, a dedicated database per enterprise customer, skills, Tasks, Events, Queues, Workflows, and per-user draft state in Durable Objects. The Durable Object in this build counts company billing usage only.

## Price and cost reasoning
| Plan | Price per month | Tool calls per month per company |
| --- | --- | --- |
| Free | $0 | 300 |
| Team | $29 | 3,000 |
| Business | $99 | 20,000 |

Prices come from `src/tenant/plan.ts`. Stripe is in test mode, so no live charge is made today. The limits are sized to cover the steady cost of one Worker, KV, one usage Durable Object per company, a shared Neon branch, Workers AI embeddings for supplier-term search, and Stripe test mode. These are catalogue figures, not measured client costs. The owner pays the account costs until a client account is set up.

## Demo feedback
Pending — no live demo has been run. Record here afterwards: date, who attended, what they liked, and what they asked to change.

## Acceptance tests (pending)
1. As a staff member, I can say "which products are low?" and see the stock table with only those products. — Pending (not run).
2. As a manager, I can create a draft purchase order, approve it, and see its status on the PO card. — Pending (not run).
3. As a staff member, I can ask about returns of unopened stainless sheet and get the supplier's answer from the terms index. — Pending (not run).
4. As a manager, I can ask "how is stock health?" and see the dashboard with product count, low-stock count, open POs, and on-hand value. — Pending (not run).
5. As a manager, I can see my plan and remaining calls, and the upgrade link opens a Stripe test-mode checkout. — Pending (not run).
