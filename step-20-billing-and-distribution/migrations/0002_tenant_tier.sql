-- Step 07: where each company's business data lives (its isolation TIER).
--
-- This is D1, the auth database, because the tier is a fact about the
-- company (the Better Auth organization), not business data, and it must be
-- known BEFORE the server picks a business database. It is read in the same
-- query as the caller's membership and role (src/tenant/context.ts).
--
-- No row = the shared tier (the default for every new company).
-- A dedicated company has a row naming the Hyperdrive binding of its own
-- Neon database; the Worker refuses names it doesn't know (fails closed).
-- Rows are added by hand by the operator (see PLAN.md), never by a tool.
CREATE TABLE tenant (
  orgId     TEXT NOT NULL PRIMARY KEY REFERENCES organization (id) ON DELETE CASCADE,
  tier      TEXT NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  database  TEXT,
  createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- A dedicated company must say which database; a shared one must not.
  CHECK ((tier = 'shared' AND database IS NULL) OR (tier = 'dedicated' AND database IS NOT NULL))
);
