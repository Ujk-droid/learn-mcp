-- 0005: the CONNECTOR role, the only role the Worker connects as.
--
-- Two roles from now on:
-- - the OWNER role (neondb_owner, Neon's default) owns the tables and runs
--   these migrations and the seed script, from your machine only. On Neon it
--   can skip row-level security (it is in neon_superuser, which has
--   BYPASSRLS), so it NEVER serves a request: its connection string lives
--   only in .env.step-06-dev and .env.step-06, never in the Worker.
-- - the CONNECTOR role, stockroom_app, behind Hyperdrive. It can read and
--   write business rows, one company at a time, and nothing else: it can't
--   create, alter or drop anything, has no BYPASSRLS, isn't a superuser and
--   isn't in neon_superuser.
--
-- Why create it in SQL and not in the Neon console: a role made in the
-- console is added to neon_superuser, and with it the right to skip
-- row-level security (book lesson 19.8). A role made here gets only what we
-- grant below.
--
-- It is created NOLOGIN, with no password, because a migration is committed
-- to your public fork and a password must never be. You give it a password
-- by hand on each branch, once, in the Neon SQL Editor:
--   ALTER ROLE stockroom_app WITH LOGIN PASSWORD '<a long random password>';
-- (see PLAN.md). Roles are per branch on Neon, so this runs on step-06-dev
-- and on step-06 separately; step-05's branches never get this role.

-- Only attributes Neon's owner may set. Neon's owner is NOT a superuser,
-- and Postgres refuses to let a non-superuser name SUPERUSER, REPLICATION or
-- BYPASSRLS in CREATE ROLE or ALTER ROLE at all, even the NO... forms. We
-- don't need to: a new role already defaults to NOSUPERUSER, NOCREATEDB,
-- NOCREATEROLE, NOREPLICATION and NOBYPASSRLS. So we create it bare and
-- then CHECK those attributes, instead of setting them.
DO $$
DECLARE
  r pg_roles%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN;
  END IF;

  -- If the role already existed with more rights (made in the console, say),
  -- the owner can't take SUPERUSER, REPLICATION or BYPASSRLS away, so stop
  -- here and roll back rather than grant data to a role that can skip RLS.
  -- `npm run check:roles` checks the same attributes (and memberships) later.
  SELECT * INTO r FROM pg_roles WHERE rolname = 'stockroom_app';
  IF r.rolsuper OR r.rolbypassrls OR r.rolreplication OR r.rolcreaterole OR r.rolcreatedb THEN
    RAISE EXCEPTION 'role stockroom_app already exists with too many rights (superuser %, bypassrls %, replication %, createrole %, createdb %). Drop it in the Neon SQL Editor and run the migration again.',
      r.rolsuper, r.rolbypassrls, r.rolreplication, r.rolcreaterole, r.rolcreatedb;
  END IF;
  -- A console-made role is also put in neon_superuser, which can skip RLS.
  IF EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
              WHERE m.member = r.oid AND (g.rolname = 'neon_superuser' OR g.rolsuper OR g.rolbypassrls)) THEN
    RAISE EXCEPTION 'role stockroom_app already exists and is a member of a role that can skip row-level security. Drop it in the Neon SQL Editor and run the migration again.';
  END IF;
END $$;

-- Connect to this database. (Its name differs per project, so build the statement.)
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END $$;

-- Nobody but the owner may create objects in public. (Postgres 15 and later
-- already default to this; saying it keeps older branches safe too.)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Find the business tables. USAGE lets the role look up names in a schema;
-- it grants nothing on the tables themselves.
GRANT USAGE ON SCHEMA public  TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;

-- The five business tables: read and write rows. Deliberately NOT:
-- TRUNCATE (row-level security doesn't apply to it), REFERENCES, TRIGGER,
-- or anything on future tables (each new table is granted in its own migration).
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, customers, products, orders, order_items TO stockroom_app;

-- The raw spreadsheet: read only (compare_designs reads it; nothing writes it).
-- The other staging tables (1NF/2NF steps) are migration scratch: no grants.
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- No grant on public.schema_migrations: the runner's bookkeeping is the owner's.

-- Let the owner act AS the connector (SET ROLE stockroom_app) inside a
-- transaction. The data matrix tests and `npm run check:roles` use this to
-- see exactly what the connector sees, without needing its password.
-- This gives the owner nothing it didn't already have.
GRANT stockroom_app TO CURRENT_USER;
