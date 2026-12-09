-- 0008: per-company settings (step 07, book lesson 19.11).
--
-- Each company keeps its own rules as DATA, not as per-company code: one
-- row per company, read by get_company_settings and changed only by an
-- admin through update_company_settings. A company with no row yet uses the
-- defaults in src/tenant/settings.ts.
--
-- It is a business table like the others: org_id first in the key, row-level
-- security enabled AND forced, one policy with USING and WITH CHECK for the
-- connector. The Worker caches the row in Workers KV under
-- org:<orgId>:settings and deletes that entry on every update; Neon stays
-- the source of truth.
--
-- The same numbered migrations run on the shared database AND on every
-- dedicated tenant database (`npm run db:migrate:all`), so the table exists
-- wherever a company's data lives.
CREATE TABLE company_settings (
  org_id                  text           NOT NULL PRIMARY KEY,
  -- ISO 4217 code, e.g. GBP. The allowed list lives in the tool's schema.
  currency                char(3)        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's financial year starts: 1 = January.
  fiscal_year_start_month smallint       NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order at or above this total counts as a large order.
  sales_threshold         numeric(12, 2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz    NOT NULL DEFAULT now(),
  -- Who changed it last (a Better Auth user id from the verified token).
  updated_by              text           NOT NULL CHECK (btrim(updated_by) <> '' AND length(updated_by) <= 64)
);

COMMENT ON TABLE company_settings IS
  'One row per company: its currency, fiscal year start and large-order threshold. Changed by company admins only.';

-- No DELETE: a company resets a setting by writing it, never by removing the row.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 0007 revoked TRUNCATE on the tables that existed then; this one is new.
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;
