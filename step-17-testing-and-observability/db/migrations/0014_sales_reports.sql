-- 0014: year-end sales reports (step 13, Cloudflare Workflows).
--
-- start_sales_report records one row here and starts a Workflow run with
-- the same id. The Workflow's steps move the row along (stage, status),
-- save the finished report in `report`, wait for an admin's approval, then
-- publish it. get_report_status reads the row back.
--
-- ADDITIVE ONLY: step 13 shares the step-11 and step-11-dev Neon branches
-- with the live Workers of steps 11 and 12 (free-plan limits), so this
-- migration only adds a table. Nothing they read or write changes.
--
-- A business table like the others: org_id leads the key, row-level
-- security is enabled AND forced, one policy with USING and WITH CHECK for
-- the connector. Runs on the shared database and on every dedicated tenant
-- database (`npm run db:migrate:all`).

CREATE TABLE sales_reports (
  org_id         text        NOT NULL,
  -- The Workflow instance id: one row per run.
  run_id         uuid        NOT NULL,
  -- The Better Auth user who started it (from the verified token): the report's owner.
  started_by     text        NOT NULL CHECK (btrim(started_by) <> '' AND length(started_by) <= 64),
  year           integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- running: steps are working; awaiting_approval: the report is saved and
  -- waits for an admin; published: approved and published; refused: someone
  -- lost the right before publishing; failed: a step failed after its
  -- retries; expired: nobody approved in time.
  status         text        NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed', 'expired')),
  -- The step the run is on, in words, because the Workflow's own status
  -- says "running" or "waiting" but not which step.
  stage          text        NOT NULL DEFAULT 'queued' CHECK (length(stage) <= 60),
  -- The finished report (totals, months, top products and customers). NULL until saved.
  report         jsonb       CHECK (report IS NULL OR pg_column_size(report) <= 65536),
  approved_by    text        CHECK (approved_by IS NULL OR length(approved_by) <= 64),
  -- Why the run was refused or failed, written for the user.
  reason         text        CHECK (reason IS NULL OR length(reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, run_id)
);

COMMENT ON TABLE sales_reports IS
  'One row per year-end sales report run (step 13, a Cloudflare Workflow): its stage, status, the saved report and its approval.';

-- No DELETE: a report's history stays. No TRUNCATE (RLS doesn't apply to it).
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;

ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app, CURRENT_USER;
