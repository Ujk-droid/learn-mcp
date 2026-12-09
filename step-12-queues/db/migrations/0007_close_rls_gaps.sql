-- 0007: close the gaps row-level security doesn't cover (book lesson 19.10).
--
-- RLS filters ROWS that SELECT, INSERT, UPDATE and DELETE touch. Some paths
-- go around it. Each rule below closes one; `npm run check:roles` checks
-- every one of them against the live database, and the data matrix test
-- runs the same checks.
--
-- Gap: keys and unique rules are checked across ALL companies' rows, so an
-- "already exists" error could reveal another company's value.
--   Already closed in 0004: every primary key, UNIQUE rule and foreign key
--   starts with org_id, so a collision can only be with your own company.
--
-- Gap: error messages and counts.
--   Closed in code: every "not found" names only what the caller typed and
--   reads the same whether the row is elsewhere or nowhere; every count runs
--   inside forTenant; Postgres's own error text is never returned.
--
-- Gap: roles that skip RLS (superusers, BYPASSRLS).
--   Closed in 0005: the connector is NOBYPASSRLS, NOSUPERUSER, and not in
--   neon_superuser. The owner can skip RLS and never serves a request.

-- Gap: TRUNCATE. RLS does not apply to TRUNCATE at all: it empties the
-- whole table, every company's rows. Neither role gets it. The connector
-- never had it (0005); the owner has it implicitly as owner, so take it away.
-- (The owner could grant it back to itself, deliberately, in a migration
-- someone reviews. That is the point: never by accident.)
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public  FROM PUBLIC, stockroom_app, CURRENT_USER;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Gap: SECURITY DEFINER functions run with their OWNER's rights, so a
-- function owned by neondb_owner would skip RLS for whoever calls it. There
-- are none today. Postgres lets EVERYONE (PUBLIC) execute a new function by
-- default, so switch that default off for functions this owner creates:
-- a future function is callable by the connector only if a migration grants it.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public  FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA staging FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Gap: views. A view reads its tables with its OWNER's rights unless it is
-- created WITH (security_invoker = true), so a plain view owned by
-- neondb_owner would show every company's rows. Materialized views store a
-- copy of the rows with no RLS at all. There are none today, and the
-- connector gets SELECT only on tables granted by name, so a new view is
-- unreachable until a migration grants it; check:roles fails if the
-- connector can read any view that isn't security_invoker, or any
-- materialized view.

-- Gap: logs and traces.
--   Closed in code: the Worker logs error codes only, never rows, SQL,
--   parameters or connection strings.

-- Gap: timing (how long a query takes can hint at how much data exists).
--   Accepted at Stockroom's size; not tested.
