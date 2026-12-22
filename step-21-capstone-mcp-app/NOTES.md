# NOTES — TechExa Stockroom (Step 21 Capstone)

## Product
**TechExa Stockroom** is a real, portfolio- and client-demo-ready multi-tenant inventory and purchasing MCP app, owned and positioned by **TechExa Vision** (https://techexavision.com). It is Stockroom's next product after the sales assistant: staff run the stockroom by asking Claude or ChatGPT, and the right screen appears in the chat.

## Users & roles (per company)
- Roles: `staff` and `manager` (per company, via Better Auth organization plugin).
- **Fresh role verification on every call**: membership/role is re-checked against D1 on every request (never cached in the token and never trusted from tool input). Removal or demotion takes effect on the next call.
- Tenant identity (`orgId`, `userId`, `role`, tier) is resolved once per request from the verified token and carried as the tenant context; no tool/resource/prompt accepts a company or user id.

## Seeded demo tenants (RLS isolation proof)
Two sample companies seeded in the same Neon data set (shared tables, `org_id` on every business row, RLS enforced per transaction):
1. **Apex Steel & Fabrication Supplies** — a steel/metal fabrication & materials distributor (steel bar, sheet, welding consumables, fabrication hardware; suppliers and POs reflect metal trade).
2. **Corner Cart Retail** — an SME/retail stockroom (packaged goods and everyday supplies; smaller reorder quantities and retail suppliers).

A cross-tenant test suite proves neither company can read or mutate the other's data (shared tables with RLS).

## Core requirements (capstone core)
- Remote MCP server on Cloudflare Workers (Streamable HTTP `/mcp`, stateless `createMcpHandler`, MCP SDK v2).
- Multi-tenant sign-in: Better Auth + D1 (auth only), companies + roles (`staff`/`manager`) via organization plugin; fresh role check every call.
- Business data in Neon Postgres, normalized to 3NF, every business row carries `org_id`; row-level security (`USING`/`WITH CHECK` on `current_setting('app.tenant_id', true)`, set per transaction via `set_config(..., $1, true)`, connector role without `BYPASSRLS`, Hyperdrive with query caching off).
- 4 intent-based MCP Apps widgets (React): **stock table**, **reorder form**, **purchase-order card**, **KPI dashboard** (model picks the screen from intent).
- Security: `SECURITY.md` with threat model + a test per risk; token audience checks; least-privilege tools; elicitation confirmations before destructive actions; injection test on supplier/order notes; no secrets committed.
- 25-prompt eval set (stockroom worker + manager) covering tool + screen choice, defined in `evals/prompts.json`; run and results per client are pending.
- Pending: staging/prod environments, CI/CD and a release checklist with rollback.
- `CLIENT.md` draft with pricing and cost reasoning; discovery notes, demo feedback and acceptance results are pending.

## Architecture (Mermaid)
```mermaid
flowchart LR
  subgraph Clients["AI clients"]
    C1["Claude / Claude Desktop"]
    C2["ChatGPT (custom MCP)"]
  end

  C1 -->|MCP Streamable HTTP /mcp + OAuth| W
  C2 -->|MCP Streamable HTTP /mcp + OAuth| W

  subgraph CF["Cloudflare Worker (learn-mcp-step-21)"]
    W["MCP server\n(createMcpHandler, stateless)\n+ widget resources"]
    G["Tenant guard\n(resolveTenant per request)\nrole re-checked in D1 every call"]
    T["Tools (Zod-validated)\nstock / suppliers / POs / search / billing"]
    UI["4 React widgets\nstock table · reorder form\nPO card · KPI dashboard"]
    W --> G --> T
    W --> UI
  end

  subgraph Auth["Auth (D1, auth only)"]
    D1[(D1: users, sessions,\norgs, members, OAuth)]
  end

  subgraph Data["Business data (Neon, 3NF + RLS)"]
    HD["Hyperdrive\n(query caching OFF)\nconnector role (no BYPASSRLS)"]
    N[(Neon Postgres\nproducts, stock_movements,\nsuppliers, purchase_orders\n+ pgvector passages)]
  end

  subgraph Extras["Chosen extras"]
    PV["pgvector semantic search\n(bge-m3 embeddings, cite/abstain)"]
    ST["Stripe (test mode)\nself-serve plans + usage limits\ncheckout outside chat"]
  end

  G <-->|fresh role/membership| D1
  T -->|set_config(app.tenant_id, LOCAL)\nper-transaction RLS| HD --> N
  T --> PV --> N
  T -->|usage gate per company| ST
```

## Chosen extras (2) — justified

### (a) `pgvector` semantic search for supplier terms (`search_supplier_terms`, citing supplier + line, or abstaining)
- **Client need:** Stockroom staff ask in natural language ("which supplier takes back unopened stainless sheet?", "lead time for MIG wire?") where keyword/SQL filters miss paraphrases across supplier terms, return rules and catalog notes.
- **Why simpler isn't enough:** Exact `LIKE`/enum filters fail on wording variation and multi-field questions; a static FAQ can't stay tied to the tenant's own supplier records. Semantic retrieval over the company's own passages returns the right clause.
- **Design:** Passages + embeddings in Neon under the same RLS (`org_id`), `bge-m3` (1024-dim) via Workers AI; `search_supplier_terms` cites supplier + line (source) or abstains below a similarity threshold. A fixed retrieval question set runs in CI.
- **Running cost:** Neon storage for vectors/index (small, within free/launch tier for demo scale) + Workers AI embedding calls (billed per request; pennies at demo volume, scales with passages indexed). No separate vector DB to run.

### (b) Stripe self-serve billing reusing Step 20 (per-company usage limits; client-owned third-party API/account costs separated)
- **Client need:** TechExa Vision sells Stockroom to many small companies; each company needs its own plan and a clear limit so one tenant can't run up shared costs. Managers self-serve upgrades without a sales call.
- **Why simpler isn't enough:** A single flat deployment with no limits leaks cost across tenants and can't be sold as a product; manual invoicing doesn't scale for many small SME tenants and blocks self-serve onboarding.
- **Design:** Reuse Step 20 billing (per-company plan in D1/tenant settings, usage counted per company in a Durable Object `CompanyUsage` with `org:<orgId>` name, limit checked on every tool call by the guard, Stripe test-mode checkout outside chat via sealed link + webhook). Fresh role check: only a manager of that company may start checkout.
- **Running cost:** Stripe test mode is free; live Stripe fees are % per transaction (client-owned Stripe account). Durable Object usage counter is pennies at this scale on Workers paid/free limits. **Third-party API/account costs (Stripe account/fees, Workers AI, Neon beyond free tier, domain) are separated and borne by the client/TechExa account as drafted in CLIENT.md — never hidden in app logic.**

## Skipped extras — 1-line justifications (v1 scope discipline; future TechExa Vision add-ons)
- **SSO (enterprise IdP):** No pilot customer requires their own IdP in v1; org+password/magic-link sign-in ships faster, and SSO is a packaged add-on when an enterprise buyer asks.
- **Dedicated enterprise DB (per-tenant Neon project):** Both demo tenants fit shared tables + RLS; a dedicated DB adds routing/migration cost and is justified only for a contracted enterprise-isolation SLA (router already supported).
- **Durable Objects for drafts/rate limits (beyond usage counter):** v1 flows (lookup, reorder, PO create) complete in single/short calls; draft-order state can wait until multi-turn drafting is a proven need (usage counter DO kept only because billing requires it).
- **Queues:** No bulk import/async fan-out in v1 scope; CSV price-list import is a v1.1 add-on once a client brings real volume.
- **Workflows:** No multi-step waiting approval/delivery job in v1; PO approval is a synchronous manager action for now, promoted to a Workflow when delivery tracking is required.
- **Tasks:** No long-running report in v1; stock/KPI queries return within a tool call, so Tasks would add surface area without a long job to track.
- **Events:** No external subscriber/webhook consumer in v1; in-app state is the source of truth, and `stock.low`/PO events become an add-on when a client integrates downstream systems.
- **Directory listing:** Product is a client-demo/portfolio build first; directory submission (Claude/ChatGPT) is a distribution add-on once v1 is validated with a pilot.

## Scope lock
This NOTES.md is the agreed v1 scope. Only core + the two justified extras above are in scope; anything else requires an explicit need, cost note, and NOTES.md update before building.

## Tenant scoping name (PRD alignment)
PRD language uses `company_id`; the existing tenant/auth plumbing uses `orgId`/`org_id` (Better Auth organization id). **Adapter rule:** `org_id` IS the company id (`company_id == org_id`) end-to-end. Every DB row uses `org_id`; every tenant key uses `org:<orgId>:...`; RLS uses `current_setting('app.tenant_id', true)` set per transaction from the verified `tenant.orgId`. No tool accepts company/user ids. New inventory tables follow the same `org_id` convention for consistency and RLS enforcement.
