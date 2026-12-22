-- 0018: plans and billing (step 20).
--
-- company_plans       each company's plan AND its limits (no row = the
--                     default plan, DEFAULT_PLAN in wrangler.jsonc). The
--                     limits are stored per company, so a company can be given
--                     a custom deal by changing its row. Only the Stripe
--                     webhook changes a row, copying the limits from the plan
--                     catalogue in src/tenant/plan.ts (a price change is a
--                     reviewed commit, and the connector reads no shared table).
-- checkout_sessions   every Stripe Checkout session the server created, and
--                     for WHICH company. The webhook finds the company from
--                     this record, never from Stripe metadata.
-- stripe_events       every Stripe event applied, so a redelivered event
--                     changes nothing the second time.
--
-- ADDITIVE ONLY: steps 11 to 19 share these Neon branches, so this
-- migration only adds tables and policies. Every key starts with org_id,
-- and no foreign key points at a shared table (npm run check:roles).
--
-- THE WEBHOOK'S NARROW LOOKUP. A Stripe webhook comes with no signed-in
-- user, so no company is set, and forced row-level security hides every
-- row. The webhook must first learn WHICH company a session (or, for a
-- cancellation, a subscription) belongs to. One extra SELECT-only policy
-- per table allows exactly that, and nothing more:
--   - only while NO company is set (app.tenant_id empty), so it can never
--     add rows to a normal company transaction;
--   - only the row whose session id (or subscription id) equals
--     app.billing_lookup, set by src/db/client.ts for one read-only
--     transaction that selects only org_id.
-- Checkout session and subscription ids are long, random and known only to
-- Stripe and to us. No SECURITY DEFINER function (check:roles forbids them).

CREATE TABLE company_plans (
  org_id                 text        PRIMARY KEY,
  plan_id                text        NOT NULL CHECK (plan_id IN ('free', 'team', 'business')),
  monthly_calls          integer     NOT NULL CHECK (monthly_calls > 0),
  background_work        boolean     NOT NULL,
  status                 text        NOT NULL CHECK (status IN ('active', 'canceled')),
  stripe_subscription_id text        CHECK (stripe_subscription_id IS NULL OR length(stripe_subscription_id) <= 255),
  -- Stripe's event.created (seconds) of the last event applied: an older one is ignored.
  last_event_created     bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX company_plans_by_subscription ON company_plans (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

CREATE TABLE checkout_sessions (
  org_id       text        NOT NULL,
  session_id   text        NOT NULL CHECK (length(session_id) BETWEEN 8 AND 255),
  plan_id      text        NOT NULL CHECK (plan_id IN ('team', 'business')),
  created_by   text        NOT NULL CHECK (btrim(created_by) <> '' AND length(created_by) <= 64),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (org_id, session_id)
);
CREATE INDEX checkout_sessions_by_session ON checkout_sessions (session_id);

CREATE TABLE stripe_events (
  org_id      text        NOT NULL,
  event_id    text        NOT NULL CHECK (length(event_id) BETWEEN 4 AND 255),
  type        text        NOT NULL CHECK (length(type) <= 100),
  created     bigint      NOT NULL,
  outcome     text        NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored')),
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

COMMENT ON TABLE company_plans IS 'Each company''s plan and limits (step 20). Changed only by the Stripe webhook.';
COMMENT ON TABLE checkout_sessions IS 'Stripe Checkout sessions the server created, per company (step 20). The webhook finds the company here.';
COMMENT ON TABLE stripe_events IS 'Stripe events already applied, per company (step 20), so a redelivery changes nothing.';

GRANT SELECT, INSERT, UPDATE ON company_plans     TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT         ON stripe_events     TO stockroom_app;
REVOKE TRUNCATE, DELETE ON company_plans, checkout_sessions, stripe_events FROM PUBLIC, stockroom_app;
REVOKE UPDATE ON stripe_events FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_plans, checkout_sessions, stripe_events FROM CURRENT_USER;

ALTER TABLE company_plans     ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans     FORCE  ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE  ROW LEVEL SECURITY;
ALTER TABLE stripe_events     ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events     FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_plans FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON checkout_sessions FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON stripe_events FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The narrow lookups (see the top of this file): SELECT only, no company set, one exact id.
CREATE POLICY billing_lookup ON checkout_sessions FOR SELECT TO stockroom_app
  USING (coalesce(current_setting('app.tenant_id', true), '') = ''
         AND session_id = current_setting('app.billing_lookup', true));
CREATE POLICY billing_lookup ON company_plans FOR SELECT TO stockroom_app
  USING (coalesce(current_setting('app.tenant_id', true), '') = ''
         AND stripe_subscription_id = current_setting('app.billing_lookup', true));
