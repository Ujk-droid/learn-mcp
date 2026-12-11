# Step 15 handoff: Events

Live URL after deploy: https://learn-mcp-step-15.uzma-mcp.workers.dev/mcp

## What was built

- **The Events extension** (`io.modelcontextprotocol/events`, Beta; see `PLAN-NOTES.md` for the spec summary and the design):
  - It's advertised in `server/discover` and offers `events/list`, `events/poll`, `events/subscribe` and `events/unsubscribe`.
  - Delivery is **poll** and **webhook**. Push isn't offered, because a stateless Worker doesn't hold long-lived streams.
- **Two events (`src/events/catalog.ts`):**
  - `order.created`: `{order_ref, order_date, customer, total, lines}`, never an email. Its argument is `min_total`.
  - `sales.threshold_reached`: `{month, total, threshold, order_ref}`. It fires once per month and threshold. A new company setting, `monthlySalesThreshold`, defaults to 10000.
- **Transactional outbox (migration `0016_event_outbox.sql`, additive only):**
  - Events are written in the same transaction as the order, for `create_order`, `submit_draft` and bulk imports.
  - A refused or rolled-back order has no event.
  - A unique key on (company, month and threshold) makes the threshold event fire once.
  - The migration also adds one nullable column, `company_settings.monthly_sales_threshold`.
- **Webhook delivery, through a Queue** (`learn-mcp-step-15-events` and its DLQ):
  1. After the commit, a small `publish` message is sent, so tools never wait for a client.
  2. The publisher turns unpublished events × the company's subscriptions into `deliver` messages.
  3. Each delivery:
     - re-checks the subscriber's current membership and admin role;
     - re-checks the URL, then claims the event in the company's Durable Object (the duplicate guard);
     - sends one Standard Webhooks-signed POST (`webhook-id`, `webhook-timestamp`, `webhook-signature`, `X-MCP-Subscription-Id`).
- **Subscriptions** are kept in the new `CompanyEvents` Durable Object, one per company, named `org:<orgId>`. The trade-off against UserState is in `PLAN-NOTES.md`; write it in NOTES.md in your own words.
- **Webhook safety:**
  - https on port 443 only;
  - no local names or private IPs, checked against every A and AAAA record at subscribe time **and** at each delivery;
  - no redirects;
  - a challenge-echo verification before the first delivery;
  - `whsec_` secrets supplied by the client;
  - admin only, at most 20 subscriptions per company, and a TTL of 5 minutes to 1 day.
- **Fallback tool `list_recent_events`:** each event comes with a `next_step`. A threshold event suggests `generate_sales_report` (the step 14 task), and an order suggests `list_orders` (the orders table widget). That's the event → task or widget flow.
- **CI:** `.github/workflows/step-15.yml`.

## Test results

- New files: `tests/events.test.ts` (13) and `tests/tenancy/events-isolation.test.ts` (5): **18/18 passed**.
- **Full run:** 30 files, 370 passed, 1 skipped, 1 failed. The failure was a step 12 test (`tenancy/imports-isolation`, "DEMOTED mid-import") that timed out at 120 s.
  - **Cause:** each test saves a 50-order batch, and step 15 added events statements per order. From this laptop to Neon that batch now takes about 77 s, so the two-batch test passed 120 s. In production it's milliseconds.
  - **Fix:** the events are now written in **one** SQL statement per order (it was four), and that test's timeout is 240 s, with a comment saying why.
- **Re-runs after the fix:** `events`, `events-isolation` and `imports-isolation`: **25/25 passed**. `orders`, `drafts` and `imports`: **49/49 passed**.
- Typecheck and `check:queries` pass.

## Client support

The [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) shows Events as Beta: Claude has no support, and ChatGPT supports webhook delivery only. So:
- **In Claude:** use `list_recent_events`. Record that support status in NOTES.md for `claude.png`.
- **In ChatGPT:** try the same prompts. If it doesn't subscribe by itself, use `list_recent_events` there too, and note it.

## Deploy block (run from `step-15-events`)

```bash
# 1. Production migration: adds event_outbox and one nullable settings column (additive only)
NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000 npm run db:migrate:all:prod

# 2. The secret FIRST (this creates the Worker). Steps 15+ share step 14's D1, so they use
#    step 14's secret, from the file step 14's deploy wrote. Never printed.
npx wrangler secret put BETTER_AUTH_SECRET < ~/.stockroom-step14-secret

# 3. Deploy (creates the CompanyEvents Durable Object class and the Workflow learn-mcp-step-15-sales-report)
npm run deploy
```

There's no seed or sign-up step: step 15 uses step 14's D1, so the same accounts and companies work, and the step 14 seed data is already in the shared `step-11` branch. Connect the new URL in Claude and ChatGPT, and sign in with your step 14 account.

## Trying it (prompts)

1. "Set my company's monthly sales threshold to 500." (`update_company_settings`)
2. "Create an order for Kestrel: 30 bags of Sourdough Flour 16kg." (Use a customer and product from your seed.)
3. "What happened in my company recently?" This calls `list_recent_events`: you should see `order.created` and, once the month passes 500, `sales.threshold_reached`, with the offer to build the report.
4. "Yes, build that report": the step 14 task, or its fallback.

## Needs your decision

- Nothing blocking.
