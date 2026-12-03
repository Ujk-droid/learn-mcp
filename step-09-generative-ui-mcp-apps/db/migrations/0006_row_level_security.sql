-- 0006: row-level security on every business table (book lessons 19.8, 19.9).
--
-- The tools already say `WHERE org_id = $1` in every query. This adds the
-- SECOND lock: Postgres itself filters every query to the company set for
-- the current transaction, so one forgotten WHERE clause can't show one
-- company another's rows.
--
-- How the company is set: forTenant (src/db/client.ts) runs
--   SELECT set_config('app.tenant_id', $1, true)
-- at the start of each tool call's transaction, with the company from the
-- verified token. `true` = this transaction only.
--
-- The policy reads it with current_setting('app.tenant_id', true). The
-- second argument, true, means "missing is OK": with no company set it
-- returns NULL (or '' on a connection that set it in an earlier
-- transaction), and `org_id = NULL` / `org_id = ''` matches no row. So a
-- query that runs without a company sees NOTHING. It fails closed.
--
-- For every table that holds company rows:
-- - ENABLE turns policies on for ordinary roles;
-- - FORCE applies them to the table's OWNER too, so no role we use can skip
--   them by accident (Neon's owner still can, through BYPASSRLS: that's why
--   it never serves a request);
-- - one policy, FOR ALL commands, TO stockroom_app only:
--     USING      which existing rows a query may see, update or delete;
--     WITH CHECK which new or changed rows it may write (an INSERT or UPDATE
--                that would put another company's org_id on a row is refused).
--   Postgres would reuse USING if WITH CHECK were left out, but we write
--   both every time, so nobody has to remember that rule, and so
--   `npm run check:roles` can insist on it.
--
-- A table with RLS enabled and NO policy for a role shows that role nothing.
-- The staging scratch tables get no policy (and no grant): deny all.

-- The five business tables and the raw spreadsheet: the connector's tables.
ALTER TABLE categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories  FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers   FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE products    FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The normalization scratch tables from 0002 and 0003 also hold company
-- rows. The connector has no grant on them, and with RLS forced and no
-- policy, even a future grant would show nothing until a policy is written.
ALTER TABLE staging.order_lines_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_1nf FORCE  ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf      ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf      FORCE  ROW LEVEL SECURITY;
ALTER TABLE staging.products_2nf    ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.products_2nf    FORCE  ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE  ROW LEVEL SECURITY;
