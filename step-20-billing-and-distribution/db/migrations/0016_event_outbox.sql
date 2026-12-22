-- 0016: events (step 15, the MCP Events extension).
--
-- THE TRANSACTIONAL OUTBOX. When an order is saved, its order.created event
-- (and, if the order pushes the month over the company's threshold, a
-- sales.threshold_reached event) is written to event_outbox IN THE SAME
-- TRANSACTION as the order. So:
--   - a rolled-back order never leaves an event behind;
--   - a committed order always has its event, even if the Worker dies
--     right after the commit: publishing (to webhooks, through a queue)
--     reads the outbox later, and a poll reads it directly.
--
-- ADDITIVE ONLY: steps 11 to 14 share the step-11 and step-11-dev Neon
-- branches (free-plan limits). This migration adds one table and one
-- NULLABLE column; nothing existing changes meaning.
--
-- A business table like the others: org_id leads every key, row-level
-- security is enabled AND forced, one policy with USING and WITH CHECK for
-- the connector. Runs on the shared database and on every dedicated tenant
-- database (`npm run db:migrate:all`).

CREATE TABLE event_outbox (
  org_id        text        NOT NULL,
  -- The order events happened in: the poll cursor is a position in it.
  -- One sequence for every company, so positions have gaps per company;
  -- a cursor only ever selects this company's rows (row-level security).
  seq           bigint      GENERATED ALWAYS AS IDENTITY,
  -- The id clients deduplicate on (the spec's eventId). Random, so it says
  -- nothing about the company or how many events it has.
  event_id      uuid        NOT NULL DEFAULT gen_random_uuid(),
  name          text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- One upstream fact, one event: order.created:<order id> or
  -- sales.threshold_reached:<YYYY-MM>:<threshold>. Two transactions that both
  -- see the month cross the threshold insert the same key; the second is
  -- ignored (ON CONFLICT DO NOTHING), so the event is sent once.
  dedupe_key    text        NOT NULL CHECK (length(dedupe_key) <= 200),
  -- The event's data: small, and never a customer's email or address.
  payload       jsonb       NOT NULL CHECK (pg_column_size(payload) <= 4096),
  -- The tenant envelope of the change that caused it (step 7).
  actor_user_id text        NOT NULL CHECK (btrim(actor_user_id) <> '' AND length(actor_user_id) <= 64),
  request_id    text        NOT NULL CHECK (length(request_id) <= 64),
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  -- When the publisher handed it to the webhook delivery queue; NULL until then.
  published_at  timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, dedupe_key)
);

-- The publisher's question: "this company's events not yet published".
CREATE INDEX event_outbox_unpublished ON event_outbox (org_id, seq) WHERE published_at IS NULL;

COMMENT ON TABLE event_outbox IS
  'Transactional outbox for MCP events (step 15): written in the same transaction as the change that caused the event, then polled or published to webhooks.';

-- No DELETE from the app: history stays (a retention job is a later step).
-- No TRUNCATE (RLS doesn't apply to it).
GRANT SELECT, INSERT, UPDATE ON event_outbox TO stockroom_app;

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON event_outbox FROM PUBLIC, stockroom_app, CURRENT_USER;

-- The company's monthly sales threshold for sales.threshold_reached.
-- NULLABLE, so earlier steps' inserts (which don't name it) still work;
-- NULL means "the default" (src/tenant/settings.ts).
ALTER TABLE company_settings
  ADD COLUMN monthly_sales_threshold numeric(14, 2)
  CHECK (monthly_sales_threshold IS NULL OR monthly_sales_threshold BETWEEN 0 AND 1000000000);
