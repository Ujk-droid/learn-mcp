-- 0013: background order imports (step 12, Cloudflare Queues).
--
-- bulk_import_orders records one `imports` row, splits the CSV into batches
-- and puts them on a queue. The Worker's queue consumer writes the orders
-- later and records ONE result per CSV row in `import_row_results`.
-- get_import_status reads both back.
--
-- ADDITIVE ONLY: step 12 shares the step-11 and step-11-dev Neon branches
-- with step 11's live Worker (free-plan limits), so this migration only adds
-- tables, nullable columns and an index. Step 11 names its insert columns
-- and never reads the new ones, so nothing it does changes.
--
-- Business tables like the others: org_id leads every key, row-level
-- security is enabled AND forced, one policy with USING and WITH CHECK for
-- the connector. Runs on the shared database and on every dedicated tenant
-- database (`npm run db:migrate:all`).

CREATE TABLE imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  -- The Better Auth user who started it (from the verified token).
  started_by     text        NOT NULL CHECK (btrim(started_by) <> '' AND length(started_by) <= 64),
  -- queued: rows are being processed (or done; "finished" is worked out from
  -- the results, so no counter has to be kept in step with them).
  -- refused: the user who started it lost the right to import (removed or
  -- demoted) before every batch was written; the rest were not written.
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'refused')),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  total_orders   integer     NOT NULL CHECK (total_orders BETWEEN 1 AND 1000),
  refused_reason text        CHECK (refused_reason IS NULL OR length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

COMMENT ON TABLE imports IS
  'One row per bulk order import (step 12). Rows are processed in the background by the queue consumer; results are in import_row_results.';

-- One result per CSV row: written in the SAME transaction as that row's
-- order, so an order and its result exist together or not at all. The
-- primary key is what makes the consumer idempotent: a redelivered message
-- finds its rows already recorded and skips them.
CREATE TABLE import_row_results (
  org_id      text        NOT NULL,
  import_id   uuid        NOT NULL,
  -- The row's line number in the CSV, counting the header as line 1.
  row_number  integer     NOT NULL CHECK (row_number BETWEEN 2 AND 1001),
  ok          boolean     NOT NULL,
  order_ref   text        CHECK (order_ref IS NULL OR length(order_ref) <= 40),
  -- Why the row failed, written for the user (NULL when ok).
  reason      text        CHECK ((ok AND reason IS NULL) OR (NOT ok AND reason IS NOT NULL AND length(reason) <= 300)),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

COMMENT ON TABLE import_row_results IS
  'One result per CSV row of an import: ok, or failed with a reason for the user. Its key makes the queue consumer idempotent.';

-- Which import (and which CSV row, the order's first) an order came from.
-- NULL for orders made any other way; a UNIQUE index allows many NULLs.
-- A second lock beside import_row_results: even a consumer bug can't save
-- the same CSV order twice.
ALTER TABLE orders ADD COLUMN import_id uuid;
ALTER TABLE orders ADD COLUMN import_row integer;
CREATE UNIQUE INDEX orders_org_import_row_key ON orders (org_id, import_id, import_row);

-- No DELETE: an import's history stays. No TRUNCATE (RLS doesn't apply to it).
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_row_results TO stockroom_app;

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_row_results FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_row_results FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON imports, import_row_results FROM PUBLIC, stockroom_app, CURRENT_USER;
