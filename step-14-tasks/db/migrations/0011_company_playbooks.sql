-- 0011: each company's sales playbook (step 10, Skills over MCP).
--
-- One row per company: its monthly revenue target, its product terms and
-- its sign-off steps. The server turns the row into the company's own
-- `company-playbook` skill, served only to that company's users
-- (src/skills/source.ts). Only an admin changes it, through
-- update_company_playbook.
--
-- The text here is written by a company admin, so it is DATA: the skill
-- shows it quoted under a heading, never as instructions to the model.
--
-- A business table like the others: org_id is the key, row-level security
-- is enabled AND forced, one policy with USING and WITH CHECK for the
-- connector. The same numbered migrations run on the shared database and
-- on every dedicated tenant database (`npm run db:migrate:all`).
CREATE TABLE company_playbooks (
  org_id                 text           NOT NULL PRIMARY KEY,
  -- Revenue the company aims for each month, in its own currency. NULL: no target set.
  monthly_revenue_target numeric(12, 2) CHECK (monthly_revenue_target IS NULL OR monthly_revenue_target >= 0),
  -- Short, one-line items. The tool checks each one (one line, at most 200
  -- characters); the database keeps a second limit on the count and the total.
  -- cardinality and array_to_string are built-in functions, so the connector
  -- may already call them: this migration needs no new EXECUTE grant (0007).
  product_terms          text[]         NOT NULL DEFAULT '{}'
                         CHECK (cardinality(product_terms) <= 10 AND length(array_to_string(product_terms, '')) <= 2000),
  sign_off_steps         text[]         NOT NULL DEFAULT '{}'
                         CHECK (cardinality(sign_off_steps) <= 10 AND length(array_to_string(sign_off_steps, '')) <= 2000),
  -- Goes up by one on every save. Shown in the skill's frontmatter, so a
  -- changed playbook is visibly a new version (and its digest changes too).
  version                integer        NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at             timestamptz    NOT NULL DEFAULT now(),
  -- Who saved it last (a Better Auth user id from the verified token).
  updated_by             text           NOT NULL CHECK (btrim(updated_by) <> '' AND length(updated_by) <= 64)
);

COMMENT ON TABLE company_playbooks IS
  'One row per company: its monthly revenue target, product terms and sign-off steps, served as its own company-playbook skill. Changed by company admins only.';

-- No DELETE: an admin clears a list by saving it empty.
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 0007 revoked TRUNCATE on the tables that existed then; this one is new.
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app, CURRENT_USER;
