# Step 09 plan: generative UI with MCP Apps

**Status: done.** Claude wrote the code and tests; you ran every step in section 5. Step 09 is deployed at https://learn-mcp-step-09.uzma-mcp.workers.dev/mcp and tested in Claude and ChatGPT. Results are in NOTES.md.

## 1. The idea

Today every tool answers in text. Step 09 gives three of them a **screen**: an interactive React widget that the chat app (Claude, ChatGPT) draws inside the conversation. The model still chooses the tool; the tool's `_meta.ui.resourceUri` tells the host which screen to draw, and the tool's result fills it.

```
user asks ──► model picks a tool ──► tools/call list_orders ──► result: text + structuredContent
                                         │
                host sees _meta.ui.resourceUri = ui://stockroom/orders-table.html
                                         ▼
                resources/read ──► one self-contained HTML file (React + ext-apps inlined)
                                         ▼
                sandboxed iframe ◄── ontoolinput (the arguments) + ontoolresult (the data)
                      │
                      └── app.callServerTool(...) ──► the same /mcp, same token, same tenant checks
```

This is the **fixed screen** kind from book lesson 20.10: the model picks one of our screens and fills it with data. It never writes HTML.

## 2. What gets built

### Copied from step 08

- Everything from the finished step 08 (migrations 0001 to 0010, the connect-only retry, the query check, the `nextCursor` text fix, `find_products` with meaning + codes), except README.md, NOTES.md, PLAN.md, TENANCY.md, `.dev.vars`, `.env*`, node_modules, .wrangler and the screenshots.
- Renamed to step 09: Worker `learn-mcp-step-09`, package `learn-mcp-step-09` 0.9.0, D1 `learn-mcp-step-09-auth`, branches `step-09` / `step-09-dev`, env files `.env.step-09` / `.env.step-09-dev`, `BETTER_AUTH_URL`, `compatibility_date` 2026-12-03.
- The D1, Hyperdrive and KV ids in `wrangler.jsonc` go back to **placeholders**, so step 09 can never write to step 08's resources while step 08 is graded.
- Migrations 0009 and 0010 are copied **unchanged**: they are already applied on the step-08 branches, and the runner refuses an edited migration (checksum).

### Widgets (React, standard `@modelcontextprotocol/ext-apps` only)

| Widget | `ui://` resource | Linked tool | Calls back |
| --- | --- | --- | --- |
| **OrdersTable** | `ui://stockroom/orders-table.html` | `list_orders` | `list_orders` with `nextCursor` ("Load more") |
| **SalesChart** | `ui://stockroom/sales-chart.html` | `get_sales_summary` | `get_sales_summary` with another grouping (month / product / category / customer) |
| **OrderForm** | `ui://stockroom/order-form.html` | new `open_order_form` (read-only: the company's customers and products to choose from) | `create_order` on submit |

- **Only standard APIs:** `useApp` and `useHostStyles` from `@modelcontextprotocol/ext-apps/react`, `registerAppTool` and `registerAppResource` from `@modelcontextprotocol/ext-apps/server`. No `window.openai`, nothing Claude-only.
- **Text stays:** every tool keeps its text and `structuredContent`, so a host without MCP Apps (or the model itself) still gets the full answer. The widget reads `structuredContent`.
- **Self-contained bundles:** React, the ext-apps client and the CSS are inlined into one HTML file per widget. The iframe's default CSP blocks outside scripts, so nothing is fetched from a CDN, and no `csp` domains are declared.
- **Theming:** the host's theme and CSS variables (`--color-*`, `--font-*`, `--border-radius-*`), with `light-dark()` fallbacks for hosts that send none.
- **Payload:** results are already capped (50 orders, 50 groups); `open_order_form` caps customers and products at 200 each and says when it truncated.
- **Accessibility:** real `<table>`, `<label>`led form fields, buttons, a text summary next to the chart, `aria-live` for status.

### Build

- `scripts/build-widgets.ts` uses **esbuild** (already in the tree through Wrangler; pinned as a dev dependency) to bundle each `widgets/*.tsx` and write `widgets/dist/bundles.ts` (generated, git-ignored by `dist/`).
- `npm run build:widgets`, run automatically before `dev`, `deploy`, `test` and `typecheck`.
- `widgets/tsconfig.json` type-checks the widgets with the DOM library; the Worker's tsconfig stays DOM-free.

### Server

- `src/widgets/resources.ts` registers the three resources (`text/html;profile=mcp-app`).
- `list_orders` and `get_sales_summary` move to `registerAppTool` with `_meta.ui.resourceUri`; their descriptions say when a table or a chart fits.
- New `open_order_form` (read-only): `SELECT ... WHERE org_id = $1` through `forTenant`, like every other tool. No company or user in its input.
- **No migration** is planned: the widgets read through existing tools and tables. (If one turns out to be needed, it will force RLS and grant any new function explicitly.)

### Tenant isolation

- A widget never gets data any other way than a tool call on `/mcp`, with the user's token: the host makes the call, `requireMcpAuth` checks the token, `resolveTenant` re-checks membership, `forTenant` sets the company, RLS checks every row.
- The HTML resources hold no data at all (same bytes for every company), so they can be cached safely.

### Tests

- No database: tools/list links the right three tools to their `ui://` resources; resources/list and resources/read return the three widgets with the MCP Apps MIME type; each widget is self-contained (no outside `src=`/`href=`, the React root, the ext-apps client); `open_order_form` is read-only and refuses unknown arguments.
- Neon: `open_order_form` returns only the caller's company's customers and products; the tool list now has 16 tools.

## 3. What was built (and how it differs from the plan above)

- **One shared script, not three.** The ext-apps client brings zod and the MCP client with it (its own prebuilt bundle is 540 KB), so each widget page is about **880 KB (216 KB gzipped)** whatever we do. The three widgets therefore share ONE bundle (`widgets/main.tsx` picks the screen from `<html data-widget="...">`), so the Worker carries one copy instead of three. `scripts/build-widgets.ts` writes `widgets/dist/bundle.ts` (git-ignored).
- **Widget files:** `widgets/shared/app.tsx` (connect with `useApp`, theme with `useHostStyles`, `ontoolinput` / `ontoolresult` / `ontoolcancelled`, `callTool` through `app.callServerTool`, loading and error states), `widgets/shared/styles.css` (host CSS variables with `light-dark()` fallbacks), `widgets/orders-table.tsx`, `widgets/sales-chart.tsx` (plain SVG bars and a "Show the numbers" table), `widgets/order-form.tsx`, and `widgets/tsconfig.json` (DOM + JSX, type-check only).
- **Server:** `src/widgets/resources.ts` (`WIDGETS`, `widgetHtml`, `registerWidgetResources` with `registerAppResource`), `list_orders` and `get_sales_summary` now use `registerAppTool` with `_meta.ui.resourceUri` and say in their descriptions when a TABLE or a CHART fits, and the new `src/tools/order-form.ts` (`open_order_form`, read-only, pre-fill from `customer_email` and `items`). `create_order` now points the model at the form when the user wants to fill the order in themselves. 16 tools.
- **The form writes through `create_order`:** no new write path, so the company still comes from the token and prices from the catalog. After a successful save the form tells the model quietly with `updateModelContext`.
- **No migration, no new table, no new function, no new secret or API key.** `.dev.vars.example` is unchanged apart from the step 09 names.
- **Dependencies (pinned):** `@modelcontextprotocol/ext-apps` 2.0.4 (peer: `@modelcontextprotocol/server` ^2, so it fits SDK v2 and `createMcpHandler`), `react` / `react-dom` 19.3.1; dev: `esbuild` 0.28.2 (the version Wrangler already uses), `@types/react` 19.3.3, `@types/react-dom` 19.3.0.
- **Scripts:** `build:widgets`, run automatically before `dev`, `deploy`, `test` and `typecheck`; `typecheck` also checks `widgets/`.
- **CI:** `.github/workflows/step-09.yml` (at the repo root), the step 08 retrieval eval for this folder.
- **Tests:** `tests/widgets.test.ts` (no database, 10 tests) and `tests/tenancy/widgets-isolation.test.ts` (Neon, 4 tests: the form's lists hold only the caller's company, the pre-fill saves nothing, a form submitted for another company's customer is refused, "Load more" and regrouping stay inside the company). The data-matrix tool list now includes `open_order_form`.

## 4. Checked here, without Neon or Cloudflare

- `npm run typecheck` passes (Worker, tests and widgets) and `npm run check:queries` passes (38 source files, 10 migrations).
- `npm test` with no `.env` files (every Neon test skips): **154 passed, 86 skipped, 0 failed** across 15 files, including the 10 new widget tests.
  - One step 07 test changed on purpose: "offers no resources or prompts that could name another company's data" used to require NO resources at all. It now requires that the only resources are exactly the three `ui://` widget pages, still with no resource templates and no prompts. `widgets.test.ts` proves those pages are the same bytes for every company.
- `widgets/` type-checks with the DOM library, and the bundle builds: one script of 880 KB (216 KB gzipped).
- **Not checked here:** the 4 Neon tests in `widgets-isolation.test.ts`, how the widgets look in a real host, and the Worker's total upload size (`wrangler deploy --dry-run` wasn't run). Those are steps 9, 14 and 17 below.

## 5. What you run, in order: done

**All steps below are done.**

- **Tests on step-09-dev:** 239 passed, 1 skipped (the expected "dedicated database unreachable" test).
- **Size check:** 933 KiB gzipped, under the Workers Free limit of 3 MB.
- **Deployed.** Two companies were seeded and embedded, signing in one user at a time and checking the consent page.
- **Claude** (Uzmakhan, shared tier): the form created SR-20261203-001, and the chart then showed December 35.70 and 109 orders.
- **ChatGPT** (Enzo, dedicated tier): the table and the chart rendered.
- **NOTES.md** is drafted. Still to do: the defence video link, the "In my own words" section, and committing `claude.png` and `chatgpt.png`.

The list stays here as the record of what was run.

Run everything from `step-09-generative-ui-mcp-apps/`. Never paste a connection string, password or token into the chat.

**A. Neon branches and env files**

1. **Main project:** create branch `step-09` from `step-08`, and `step-09-dev` from `step-09`. Put each branch's **owner** string (connection pooling off) in `.env.step-09` and `.env.step-09-dev` as `DATABASE_URL=...`.
2. **`stockroom-enterprise` project:** create `step-09` from its `step-08` branch, and `step-09-dev` from `step-09`. Put their owner strings in `.env.tenant-enterprise` and `.env.tenant-enterprise-dev` (this folder's copies, pointing at the step-09 branches).
3. **Neon SQL Editor, on all four new branches:** give the connector a **new** password (new branches copy step 08's): `ALTER ROLE stockroom_app WITH LOGIN PASSWORD '<new>';`, then delete that query from the history.
4. `npm run db:migrate:all -- --status`. Step 09 adds no migration: expect 0001 to 0009 applied, and **0010** applied too if you applied it on step 08 first, otherwise pending.
5. If 0010 is pending: `npm run db:migrate:all` (dev), and later `npm run db:migrate:all:prod` (step C).
6. **`.env`:** the two connector strings for the dev branches, `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `..._HYPERDRIVE_ENTERPRISE` (see `.dev.vars.example`).
7. **`.env.workers-ai`:** copy step 08's file (same token, *Workers AI: Read* only) if you want to run the bge-m3 scripts here.
8. **Role checks:** `npm run check:roles` and `node --env-file=.env.tenant-enterprise-dev scripts/check-roles.ts`. Both must pass.

**B. Tests on the dev branches**

9. `NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npx vitest run --fileParallelism=false --maxWorkers=2` (the widgets are built first by `pretest`). All must pass; the only expected skip is the "dedicated database unreachable" test.
10. Optional, the local look: `npm run dev`, then connect the MCP Inspector to `http://localhost:8787/mcp`, call `list_orders`, `get_sales_summary` and `open_order_form`, and read `ui://stockroom/orders-table.html` under Resources.

**C. Cloudflare resources and production data**

11. **Production databases:** `npm run db:migrate:all:prod` if 0010 is pending there, then set **new** connector passwords on both `step-09` branches, then `npm run check:roles:prod` and `node --env-file=.env.tenant-enterprise scripts/check-roles.ts`.
12. Create the step 09 resources and replace the four placeholders in `wrangler.jsonc`:
    - `npx wrangler d1 create learn-mcp-step-09-auth`
    - `npx wrangler kv namespace create learn-mcp-step-09-tenant-cache` (binding name stays `TENANT_CACHE`)
    - `npx wrangler hyperdrive create learn-mcp-step-09 --connection-string="<step-09 CONNECTOR string>" --caching-disabled`
    - `npx wrangler hyperdrive create learn-mcp-step-09-enterprise --connection-string="<enterprise step-09 CONNECTOR string>" --caching-disabled`
    - then `npx wrangler d1 migrations apply learn-mcp-step-09-auth --remote`
13. `npx wrangler secret put BETTER_AUTH_SECRET`, with a **new** value.
14. **Size check before the first deploy:** `npx wrangler deploy --dry-run --outdir dist-check`, and read the "Total Upload … / gzip" line. The widgets add about 0.9 MB (about 0.22 MB gzipped); Workers Free allows 3 MB gzipped. Delete `dist-check` afterwards.
15. `npm run deploy` (builds the widgets first). Sign in as two users in two companies (**two browser profiles or a private window**, not two sign-ups in one browser: step 08's cookie lesson), and find the company ids: `npx wrangler d1 execute learn-mcp-step-09-auth --remote --command "SELECT id, name FROM organization"`.
16. **Load the data** for each company, as in step 08: `npm run db:seed:prod -- --org <id>`, then `npm run embed:prod -- --org <id> --policies fern-valley --products` (or `riverside`); for the dedicated company, its `tenant` row and the enterprise commands from step 08.
17. **Test in Claude (web and Desktop) and ChatGPT** as both companies. Prompts that should each produce a different widget:
    - "Show me our 10 most recent orders" → **orders table**; press **Load more**.
    - "Show me orders from <one of your customers> since March" → **orders table**, filtered.
    - "Chart our sales by month this year" → **sales chart**; press **Product**, **Category**, **Customer**.
    - "Which products sold best in Q1?" → **sales chart** by product.
    - "I want to place an order" → **order form**; pick a customer and two products, submit, and check the order then appears in "show our latest orders".
    - "Open an order form for 3 Dish Soap 750ml" → **order form**, pre-filled.
    - Switch the app to dark mode: the widgets follow it.
    - Error state: submit the form with a reference that already exists (e.g. the one you just used) → a clear message in the form, nothing saved.
    - Tenant check: the second company sees only its own customers in the form and its own orders in the table.
    Take `claude.png` and `chatgpt.png` showing a widget in each.
18. Ask Claude for NOTES.md (live URL first, what differs between Claude and ChatGPT, screenshots). **Done: drafted.**
