-- 0015: report tasks (step 14, the MCP Tasks extension).
--
-- generate_sales_report can answer a client that supports Tasks with a TASK
-- HANDLE instead of a result. The handle is the Workflow instance id (the
-- same id as the sales_reports run). This table is the task's own record:
-- its task status (working, input_required, completed, failed, cancelled),
-- the message the client shows while it works, the size question it may
-- ask, and why it ended.
--
-- ADDITIVE ONLY: steps 11, 12 and 13 share the step-11 and step-11-dev Neon
-- branches (free-plan limits), so this migration only adds a table.
-- sales_reports is not changed in any way.
--
-- A business table like the others: org_id leads the key, row-level
-- security is enabled AND forced, one policy with USING and WITH CHECK for
-- the connector. Runs on the shared database and on every dedicated tenant
-- database (`npm run db:migrate:all`).

CREATE TABLE report_tasks (
  org_id          text        NOT NULL,
  -- The task id = the Workflow instance id = sales_reports.run_id.
  task_id         uuid        NOT NULL,
  -- The Better Auth user who started it (from the verified token).
  started_by      text        NOT NULL CHECK (btrim(started_by) <> '' AND length(started_by) <= 64),
  from_year       integer     NOT NULL CHECK (from_year BETWEEN 2000 AND 2100),
  to_year         integer     NOT NULL CHECK (to_year BETWEEN 2000 AND 2100 AND to_year >= from_year),
  -- How many orders the report covers, once measured (for the size question and "page N of M").
  order_count     integer     CHECK (order_count IS NULL OR order_count >= 0),
  -- The task status, in the Tasks extension's own words.
  state           text        NOT NULL DEFAULT 'working'
                  CHECK (state IN ('working', 'input_required', 'completed', 'failed', 'cancelled')),
  -- What the client shows while it works ("Reading orders (page 2 of 3)").
  status_message  text        CHECK (status_message IS NULL OR length(status_message) <= 200),
  -- The key of the one outstanding input request while input_required, else NULL.
  input_key       text        CHECK (input_key IS NULL OR length(input_key) <= 64),
  -- Why it was cancelled, failed or refused, written for the user.
  reason          text        CHECK (reason IS NULL OR length(reason) <= 300),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, task_id)
);

COMMENT ON TABLE report_tasks IS
  'One row per sales report started as an MCP task (step 14): its task status, progress message, size question and outcome. The report itself is in sales_reports.';

-- No DELETE: a task's history stays. No TRUNCATE (RLS doesn't apply to it).
GRANT SELECT, INSERT, UPDATE ON report_tasks TO stockroom_app;

ALTER TABLE report_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_tasks FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON report_tasks FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON report_tasks FROM PUBLIC, stockroom_app, CURRENT_USER;
