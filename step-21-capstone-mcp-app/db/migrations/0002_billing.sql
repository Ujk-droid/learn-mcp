-- 0002: per-company plan/billing + Stripe webhook lookup (reused from Step 20, additive).
-- RLS enforced. Lookup policies allow ONLY the narrow webhook id lookup when no tenant is set.

CREATE TABLE IF NOT EXISTS company_plans (
  org_id                 text        PRIMARY KEY,
  plan_id                text        NOT NULL CHECK (plan_id IN ('free', 'team', 'business')),
  monthly_calls          integer     NOT NULL CHECK (monthly_calls > 0),
  background_work        boolean     NOT NULL,
  status                 text        NOT NULL CHECK (status IN ('active', 'canceled')),
  stripe_subscription_id text        CHECK (stripe_subscription_id IS NULL OR length(stripe_subscription_id) <= 255),
  last_event_created     bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS company_plans_by_subscription ON company_plans (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS checkout_sessions (
  org_id       text        NOT NULL,
  session_id   text        NOT NULL CHECK (length(session_id) BETWEEN 8 AND 255),
  plan_id      text        NOT NULL CHECK (plan_id IN ('team', 'business')),
  created_by   text        NOT NULL CHECK (btrim(created_by) <> '' AND length(created_by) <= 64),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (org_id, session_id)
);
CREATE INDEX IF NOT EXISTS checkout_sessions_by_session ON checkout_sessions (session_id);

CREATE TABLE IF NOT EXISTS stripe_events (
  org_id      text        NOT NULL,
  event_id    text        NOT NULL CHECK (length(event_id) BETWEEN 4 AND 255),
  type        text        NOT NULL CHECK (length(type) <= 100),
  created     bigint      NOT NULL,
  outcome     text        NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored')),
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

ALTER TABLE company_plans ENABLE ROW LEVEL SECURITY; ALTER TABLE company_plans FORCE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY; ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY; ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON company_plans;
CREATE POLICY tenant_isolation ON company_plans FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
DROP POLICY IF EXISTS tenant_isolation ON checkout_sessions;
CREATE POLICY tenant_isolation ON checkout_sessions FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));
DROP POLICY IF EXISTS tenant_isolation ON stripe_events;
CREATE POLICY tenant_isolation ON stripe_events FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Narrow webhook lookups (no tenant set, one exact id). SELECT only.
DROP POLICY IF EXISTS billing_lookup ON checkout_sessions;
CREATE POLICY billing_lookup ON checkout_sessions FOR SELECT TO stockroom_app
  USING (coalesce(current_setting('app.tenant_id', true), '') = ''
         AND session_id = current_setting('app.billing_lookup', true));
DROP POLICY IF EXISTS billing_lookup ON company_plans;
CREATE POLICY billing_lookup ON company_plans FOR SELECT TO stockroom_app
  USING (coalesce(current_setting('app.tenant_id', true), '') = ''
         AND stripe_subscription_id = current_setting('app.billing_lookup', true));

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT SELECT, INSERT, UPDATE ON company_plans, checkout_sessions TO stockroom_app;
    GRANT SELECT, INSERT ON stripe_events TO stockroom_app;
  END IF;
END $$;
