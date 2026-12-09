**Live MCP URL:** https://learn-mcp-step-09.uzma-mcp.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

Stockroom's sales assistant now has screens. When a user asks for orders, a chart or a new order, Claude and ChatGPT draw an interactive React widget right in the chat, filled with that company's data. The model chooses the tool, and the tool's link to its screen tells the chat app which screen to draw. These are **fixed screens** (book lesson 20.10): the model picks one of ours and fills it with data. It never writes HTML.

**Project defence video:** _(link to add)_

## The three screens

| Screen | Opened by | What the user can do in it | Tool it calls back |
| --- | --- | --- | --- |
| **Orders table** (`ui://stockroom/orders-table.html`) | `list_orders` | Read the orders, then press **Load more** for the next page with the same filters | `list_orders` with `nextCursor` |
| **Sales chart** (`ui://stockroom/sales-chart.html`) | `get_sales_summary` | Read the bars, switch between **Month / Product / Category / Customer** for the same date range, and open "Show the numbers" for a table | `get_sales_summary` with another grouping |
| **Order form** (`ui://stockroom/order-form.html`) | `open_order_form` (new) | Pick a customer, products and quantities, see an estimated total, then press **Create order** | `create_order` |

- **New tool: `open_order_form`.** It is read-only and returns the company's customers and products for the form's two lists, plus anything the model already knew as a pre-fill. It saves nothing. The server now has **16 tools**.
- **Only the standard MCP Apps APIs** (`@modelcontextprotocol/ext-apps`): `registerAppTool` and `registerAppResource` on the server, and `useApp` and `useHostStyles` in the widgets. Nothing Claude-only or ChatGPT-only.
- **Every tool keeps its text answer**, so a chat app without MCP Apps, and the model itself, still get the full result.
- **The screens follow the host's theme** (light or dark, colours and fonts) through the host's CSS variables.

## How the screens stay safe

- **Screens are `ui://` resources with no data in them.** Each one is a single self-contained HTML page: React, the ext-apps client and the CSS, all inlined. It is the **same bytes for every company and every user**, and a test checks that. Nothing is loaded from outside, and no outside domains are allowed.
- **All data arrives as tool results.** The chat app passes the tool's arguments and result into the screen. When the screen needs more (Load more, regroup, submit), it calls our tool **through the chat app**, which sends the call to `/mcp` with **the user's own token**. The server then does exactly what it does for the model's calls:
  - checks the token;
  - re-checks the user's membership and company;
  - sets the company for the transaction;
  - lets row-level security check every row.
- **The form doesn't write by itself.** It submits through `create_order`, so the company still comes from the login and every price comes from the catalog. Pressing **Create order** is the user's own confirmation. After saving, the form tells the model quietly (`updateModelContext`), so it knows the order exists.

## Tests and size

- **Tests:** **239 passed, 1 skipped**. The skip is the expected "dedicated database unreachable" test.
  - The no-database tests cover which tools link to which screen, the three resources and their MIME type, and that each page is self-contained and identical for every company.
  - The Neon tests check that the form lists only the caller's company's customers and products, that a form submitted for another company's customer is refused, and that "Load more" and regrouping stay inside the company.
- **Worker size: 933 KiB gzipped.** Most of it is the widget script: about 880 KB (216 KB gzipped), shared by all three screens, so the Worker carries one copy instead of three.

## Production demo

| Where | Who | Company (tier) | What happened |
| --- | --- | --- | --- |
| **Claude** | Uzmakhan | shared | The **order form** created order **SR-20261203-001** for **Fresh Fields Co-op**: 17 x Oat Biscuits 300g at 2.10 = **35.70**. The **sales chart** then showed **December 35.70** and **109 orders** |
| **ChatGPT** | Enzo | dedicated | The same **orders table** and **sales chart** rendered |

**Signing in safely:** we signed in **one user at a time** and checked the consent page (it shows the user and the company) before approving. This is because of the step 08 issue: two sign-ups seconds apart in one browser left both apps connected as the second user.

### Screenshots

- `claude.png`: Uzmakhan (shared tier) in Claude.
- `chatgpt.png`: Enzo (dedicated tier) in ChatGPT.

## In my own words

### Screens hold no data

Every company has its own database and its own building.

### The screen uses the user's own login

If the screen had another door, the data would not stay secure.

### The user confirms the order

When an order is placed, we are the ones who know what we need, so the AI can't do this job for us.

## Reflection

- What I learned: I had implemented the steps I've done so far before, but I implemented many things without knowing why. Now the reasons for implementing them have become clear, and every step clears my concepts.
- What was hard and how I solved it: I learned that branches have a limit on the free plan. My limit was crossed, so I deleted the old dev branches.
- What I'll learn next: Next, I want to learn how logout, two-factor authentication and forgot password are added to a connector. Every other step is clearing my concepts.
