-- 0001: TechExa Stockroom inventory schema (3NF) + RLS.
-- Fresh schema for step 21 (its own Neon branch/project). ADDITIVE in spirit:
-- creates inventory domain tables. Every business row carries org_id (== company_id).
-- RLS: USING/WITH CHECK on current_setting('app.tenant_id', true); connector role has no BYPASSRLS.

CREATE TABLE IF NOT EXISTS company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD',
  fiscal_year_start_month integer NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  reorder_approval_threshold numeric NOT NULL DEFAULT 5000,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS suppliers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  name text NOT NULL,
  email text,
  lead_time_days integer NOT NULL DEFAULT 7 CHECK (lead_time_days >= 0),
  terms text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);
CREATE INDEX IF NOT EXISTS suppliers_org_idx ON suppliers (org_id);

CREATE TABLE IF NOT EXISTS inventory_products (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  sku text NOT NULL,
  name text NOT NULL,
  unit text NOT NULL DEFAULT 'each',
  unit_cost numeric(12,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  reorder_point integer NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty integer NOT NULL DEFAULT 0 CHECK (reorder_qty >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, sku)
);
CREATE INDEX IF NOT EXISTS inventory_products_org_idx ON inventory_products (org_id);

CREATE TABLE IF NOT EXISTS supplier_products (
  org_id text NOT NULL,
  supplier_id bigint NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  product_id bigint NOT NULL REFERENCES inventory_products(id) ON DELETE CASCADE,
  supplier_sku text,
  unit_cost numeric(12,2) CHECK (unit_cost IS NULL OR unit_cost >= 0),
  preferred boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, supplier_id, product_id)
);
CREATE INDEX IF NOT EXISTS supplier_products_org_idx ON supplier_products (org_id);

CREATE TABLE IF NOT EXISTS stock_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  product_id bigint NOT NULL REFERENCES inventory_products(id) ON DELETE RESTRICT,
  movement_type text NOT NULL CHECK (movement_type IN ('in','out','adjustment')),
  quantity integer NOT NULL CHECK (quantity > 0),
  reason text NOT NULL DEFAULT '',
  actor_user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_movements_org_idx ON stock_movements (org_id);
CREATE INDEX IF NOT EXISTS stock_movements_product_idx ON stock_movements (org_id, product_id);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  po_number text NOT NULL,
  supplier_id bigint NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','sent','received','cancelled')),
  note text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  approved_by text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, po_number)
);
CREATE INDEX IF NOT EXISTS purchase_orders_org_idx ON purchase_orders (org_id);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  purchase_order_id bigint NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id bigint NOT NULL REFERENCES inventory_products(id) ON DELETE RESTRICT,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_cost numeric(12,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0)
);
CREATE INDEX IF NOT EXISTS purchase_order_lines_org_idx ON purchase_order_lines (org_id);
CREATE INDEX IF NOT EXISTS purchase_order_lines_po_idx ON purchase_order_lines (org_id, purchase_order_id);

-- pgvector for supplier terms / catalog notes semantic search (extra a).
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS policy_documents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  slug text NOT NULL,
  title text NOT NULL,
  source text NOT NULL DEFAULT 'supplier_terms',
  embedding_model text NOT NULL DEFAULT 'bge-m3',
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, slug)
);
CREATE TABLE IF NOT EXISTS policy_passages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  document_id bigint NOT NULL REFERENCES policy_documents(id) ON DELETE CASCADE,
  supplier_name text NOT NULL DEFAULT '',
  line_no integer NOT NULL DEFAULT 0,
  content text NOT NULL,
  embedding vector(1024)
);
CREATE INDEX IF NOT EXISTS policy_passages_org_idx ON policy_passages (org_id);
CREATE INDEX IF NOT EXISTS policy_passages_doc_idx ON policy_passages (org_id, document_id);

-- Audit log (append-only by app convention; RLS enforced).
CREATE TABLE IF NOT EXISTS audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  user_id text NOT NULL,
  tool text NOT NULL,
  outcome text NOT NULL,
  duration_ms integer NOT NULL DEFAULT 0,
  request_id text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_org_idx ON audit_log (org_id);

-- RLS: force for all roles including table owner; tenant set per tx.
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY; ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY; ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
ALTER TABLE inventory_products ENABLE ROW LEVEL SECURITY; ALTER TABLE inventory_products FORCE ROW LEVEL SECURITY;
ALTER TABLE supplier_products ENABLE ROW LEVEL SECURITY; ALTER TABLE supplier_products FORCE ROW LEVEL SECURITY;
ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY; ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY; ALTER TABLE purchase_orders FORCE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_lines ENABLE ROW LEVEL SECURITY; ALTER TABLE purchase_order_lines FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY; ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY; ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY; ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['company_settings','suppliers','inventory_products','supplier_products','stock_movements','purchase_orders','purchase_order_lines','policy_documents','policy_passages','audit_log']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
  END LOOP;
END $$;

-- Grants for connector role (no BYPASSRLS, no DDL). Role created out-of-band.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT USAGE ON SCHEMA public TO stockroom_app;
    GRANT SELECT, INSERT, UPDATE ON company_settings, suppliers, inventory_products, supplier_products, stock_movements, purchase_orders, purchase_order_lines, policy_documents, policy_passages, audit_log TO stockroom_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;
  END IF;
END $$;
