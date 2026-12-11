# Step 15 notes: Events

**Live MCP URL:** https://learn-mcp-step-15.uzma-mcp.workers.dev/mcp

## What I built

Added the MCP Events extension to the sales server, so it can tell the client when something happens instead of waiting to be asked.

- Two events: `order.created` (order ref, date, customer, total, lines — never an email) and `sales.threshold_reached` (month, total, threshold), which fires once per company per month.
- Events are written in the same database transaction as the order (a transactional outbox), so a rolled-back order never sends an event.
- Delivery is by **poll** (`events/poll`) and **webhook** (`events/subscribe`), sent through a Cloudflare Queue so a slow client never blocks `create_order`.
- A `list_recent_events` fallback tool, for clients that don't support the extension yet.
- Webhook safety: https only, no private/local addresses (checked at subscribe time and again at every delivery), no redirects followed, endpoint verification before first delivery, and every POST signed (Standard Webhooks).

## Client support

Per the [MCP client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked November 2026), Events is Beta: **Claude has no support yet**, and **ChatGPT supports webhook delivery only**. So both `claude.png` and `chatgpt.png` below show the `list_recent_events` fallback tool being used to see the event, not native subscription.

## In my own words: why subscriptions live in CompanyEvents, not UserState

Subscriptions are kept in each company's own Durable Object (CompanyEvents) because if every user kept their own subscription in a separate diary (UserState), then sending a company-wide event (like a sales threshold) would mean the server has to **search through every single user's diary separately** to find out who is subscribed — that would be slow and difficult. So instead, one shared board (CompanyEvents) was created for the company, where all of that company's subscriptions live in one place. When an event needs to go out, the server just reads that one board in a single lookup and sends it to all subscribers — there's no need to search through each user's separate diary. The cost is that this board holds every member's data, so each subscription is locked to that specific user's ID, so that no user can see or change another user's subscription.

## Testing

Tested in both clients, using an existing step 14 account (shared D1):

1. Created an order for an existing customer (Greenway Foods, Green Tea 100 bags, quantity 1) — order ref `SR-20261210-001`.
2. Ran `list_recent_events` in both Claude and ChatGPT — both returned the `order.created` event for that order, with the correct customer, total and timestamp.
3. Confirmed tenant isolation holds: the event only appeared for the company that placed the order (per the automated tests below).

**Automated tests:** `tests/events.test.ts` (13) and `tests/tenancy/events-isolation.test.ts` (5) — **18/18 passed**. Full suite: 370 passed, 1 skipped, after a step-12 import test's timeout was fixed (events are now written in one SQL statement per order instead of four).

**Screenshots:** `claude.png` and `chatgpt.png` (this folder) — both show `list_recent_events` returning the `order.created` event for order `SR-20261210-001`.

**Project defence video:** _[add link here]_

## Reflection

- **What I learned:** In Step 15, I learned how to add events to an MCP server — the server can now tell the client on its own when something happens (like a new order), instead of the client having to keep asking.
- **What was hard and how I got past it:** It wasn't very hard for me, because I have already built a system like this in real-world projects before, and I already know how this works. In sha Allah, I will make it even better going forward.
- **What I'll learn next:** The next step (16) is Security Hardening. I'll need to look at what it covers — I think I have already done a good part of it before.