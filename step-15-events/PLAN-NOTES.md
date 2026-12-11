# Step 15 plan notes: Events

## What the Events extension says (ext-events, `specification/beta/events/events.mdx`, Beta)

- **Extension ID:** `io.modelcontextprotocol/events`. The server advertises it in `server/discover`. A client MAY declare it per request.
- **`events/list`:** each event type has a `name`, an `inputSchema` (the subscription arguments), a `payloadSchema` and its `delivery` modes.
- **Three delivery modes. A server offers any of them, and none is required:**
  - **poll** (`events/poll {name, arguments, cursor}`): the client keeps the cursor, and the server holds no state;
  - **push** (`events/stream`): one long-lived request per subscription;
  - **webhook** (`events/subscribe`, `events/unsubscribe`):
    - the client supplies the URL and a `whsec_` secret, and the subscription has a TTL;
    - POSTs are signed the Standard Webhooks way, and include `X-MCP-Subscription-Id`;
    - the endpoint must be verified first;
    - the server must validate the URL (SSRF), require https, and never follow redirects.
- **Occurrence shape:** `{eventId, name, timestamp, data, cursor}`. Clients deduplicate on `eventId`, per subscription.
- **Error codes:** `-32023` NotFound, `-32024` Forbidden, `-32025` ResourceExhausted, `-32026` Unsupported, `-32027` CallbackEndpointError.

## Design

- **Events (`src/events/catalog.ts`):**
  - `order.created` has `{order_ref, order_date, customer, total, lines}`, takes the argument `min_total`, and never includes an email.
  - `sales.threshold_reached` has `{month, total, threshold, order_ref}` and takes no arguments.
- **Transactional outbox (migration `0016_event_outbox.sql`, additive only):**
  - `insertOrder` writes `order.created` in the order's own transaction. That one function serves `create_order`, `submit_draft` and the import consumer.
  - In the same transaction it checks whether this order took its month from below the company's `monthly_sales_threshold` (a new nullable `company_settings` column, and a new setting `monthlySalesThreshold`, default 10000) to at or above it.
  - A unique `dedupe_key` (`sales.threshold_reached:<YYYY-MM>:<threshold>`) makes the threshold event fire once, even when two orders commit together.
  - A rolled-back order writes no event.
- **Poll:**
  - `events/poll` reads the outbox under row-level security, using an opaque cursor `c1.<seq>`.
  - A poll only returns events older than `EVENTS_SETTLE_SECONDS` (10 s in production, 0 in tests), so a cursor never jumps past a transaction that is still committing.
- **Webhooks, through a Queue (`learn-mcp-step-15-events` with a DLQ):**
  1. After the commit, `publishSoon()` sends a small `publish` message. The tool never waits for a client.
  2. The consumer turns unpublished outbox rows × the company's webhook subscriptions into `deliver` messages, then marks the rows published.
  3. Each `deliver` re-checks the subscriber's current membership and role (admin), re-checks the URL, claims the (subscription, event) pair, sends one signed POST, then marks it done or retries.
- **Push isn't offered.** It needs a held-open request per subscription, which goes against the stateless Worker. `delivery` says `["poll","webhook"]`.
- **Fallback:** the `list_recent_events` tool. Each event comes with a `next_step`: a threshold event suggests `generate_sales_report` (the step 14 task), and an order suggests `list_orders` (the orders table widget). This is the example flow from event to task or widget.

## Where subscriptions live: the trade-off (copy into NOTES.md in your own words)

- **Chosen:** one `CompanyEvents` Durable Object per company, named `org:<orgId>` with the tenant helper.
  - An event belongs to the company, so publishing has to reach every subscription in it. That's one read from one object.
  - The cost: this object holds every member's subscriptions. So each subscription is keyed by the verified user (the subscription id is derived from user, URL, event and arguments), and the object never takes a company or user from tool input.
- **Rejected:** each user's `UserState`. It's simpler per user, but a company-wide event would need a separate list of who has subscriptions, plus a fan-out to each of those objects for every event.
- **Poll needs no stored subscriptions at all:** the client brings its cursor.
- **The duplicate guard:** "already delivered" records live in the same per-company object, which handles requests one at a time. Two copies of one queue message can't both POST.

## Security decisions

- **Webhook subscribe is admin only (`-32024` otherwise).** It sends company data out to a URL. Members can still poll or use the fallback tool.
- **URL checks, at subscribe time and again at every delivery:**
  - https only, on port 443, with no credentials in the URL;
  - local names and private IPs are refused, including IPv4-mapped and NAT64 forms;
  - every A and AAAA record is looked up through DNS over HTTPS;
  - redirects are never followed.
  - A Worker can't pin the connection to the IP it checked. This is written down in `callback-url.ts`, and Cloudflare's own blocking is the second line of defence.
- **Endpoint verification:** a challenge echo, before the first delivery to a (user, URL) pair, cached for 1 day.
- **Secrets:** only client-supplied `whsec_` values of 24 to 64 bytes are accepted. They are stored only in the company's Durable Object, and never returned or logged.
- **Limits:** at most 20 subscriptions per company. The TTL is clamped to between 5 minutes and 1 day (default 1 hour), and "no expiry" is never granted.

## Resources

- **Created:** KV `learn-mcp-step-15-tenant-cache`, and the queues `learn-mcp-step-15-order-imports(-dlq)` and `learn-mcp-step-15-events(-dlq)`.
- **Created on deploy:** the new Durable Object class `CompanyEvents` (migration tag v2) and the Workflow `learn-mcp-step-15-sales-report`.
- **Reused:** step 14's D1 and secret, both Hyperdrive configs, and the Neon branches `step-11` / `step-11-dev`.
