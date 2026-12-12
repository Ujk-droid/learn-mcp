-- 0017: the audit log (step 16, security hardening).
--
-- One row per tool call: who (company, user), which tool, when, the outcome
-- and how long it took, plus the request id to match it with the Worker's
-- logs. NEVER the arguments or the result: they can hold personal data.
--
-- APPEND-ONLY for the app: the connector may INSERT and SELECT, never
-- UPDATE or DELETE, so a compromised request can't rewrite history.
--
-- ADDITIVE ONLY: steps 11 to 15 share the step-11 and step-11-dev Neon
-- branches (free-plan limits), so this migration only adds a table.
--
-- A business table like the others: org_id leads the key, row-level
-- security is enabled AND forced, one policy with USING and WITH CHECK.
-- Runs on the shared database and every dedicated tenant database.

CREATE TABLE audit_log (
  org_id       text        NOT NULL,
  audit_id     bigint      GENERATED ALWAYS AS IDENTITY,
  at           timestamptz NOT NULL DEFAULT now(),
  user_id      text        NOT NULL CHECK (btrim(user_id) <> '' AND length(user_id) <= 64),
  tool         text        NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  outcome      text        NOT NULL CHECK (outcome IN ('ok', 'refused', 'error', 'needs_confirmation')),
  duration_ms  integer     NOT NULL CHECK (duration_ms >= 0),
  request_id   text        NOT NULL CHECK (length(request_id) <= 64),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX audit_log_recent ON audit_log (org_id, at DESC);

COMMENT ON TABLE audit_log IS
  'Append-only audit log of MCP tool calls (step 16): who, which tool, when, outcome. Never arguments, results or secrets.';

GRANT SELECT, INSERT ON audit_log TO stockroom_app;

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE, UPDATE, DELETE ON audit_log FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON audit_log FROM CURRENT_USER;
