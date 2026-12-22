-- 0004: align policy tables with the Step 21 code (supplier_name/line_no/id).
-- The dev branch already had an older policy schema (document_id/line/version,
-- composite keys). 0001 used CREATE TABLE IF NOT EXISTS, so it could not reshape
-- those tables. This migration preserves every row (and its embedding) by
-- copying into the expected shape, then swapping the tables.
-- Safe to run once; it does nothing destructive beyond replacing the two policy
-- tables, and it runs inside migrate.ts's transaction.

DO $$
DECLARE
  has_line_no boolean;
  doc_seq text;
  pass_seq text;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'policy_passages' AND column_name = 'line_no'
  ) INTO has_line_no;

  IF NOT has_line_no THEN
    -- Old shape -> new shape. Preserve ids so the document/passage link stays intact.
    CREATE TABLE policy_documents_new (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      org_id text NOT NULL,
      slug text NOT NULL,
      title text NOT NULL,
      source text NOT NULL DEFAULT 'supplier_terms',
      embedding_model text NOT NULL DEFAULT 'bge-m3',
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by text,
      UNIQUE (org_id, slug)
    );

    INSERT INTO policy_documents_new (id, org_id, slug, title, source, embedding_model, updated_at, updated_by)
    OVERRIDING SYSTEM VALUE
    SELECT document_id, org_id, slug, title, COALESCE(source, 'supplier_terms'),
           embedding_model, updated_at, updated_by
      FROM policy_documents;

    PERFORM setval(
      pg_get_serial_sequence('policy_documents_new', 'id'),
      GREATEST((SELECT COALESCE(MAX(id), 1) FROM policy_documents_new), 1),
      true
    );

    CREATE TABLE policy_passages_new (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      org_id text NOT NULL,
      document_id bigint NOT NULL REFERENCES policy_documents_new(id) ON DELETE CASCADE,
      supplier_name text NOT NULL DEFAULT '',
      line_no integer NOT NULL DEFAULT 0,
      content text NOT NULL,
      embedding extensions.vector(1024)
    );

    INSERT INTO policy_passages_new (org_id, document_id, supplier_name, line_no, content, embedding)
    SELECT org_id, document_id, '', line, content, embedding
      FROM policy_passages;

    DROP TABLE policy_passages;
    DROP TABLE policy_documents;

    ALTER TABLE policy_documents_new RENAME TO policy_documents;
    ALTER TABLE policy_passages_new RENAME TO policy_passages;

    CREATE INDEX IF NOT EXISTS policy_passages_org_idx ON policy_passages (org_id);
    CREATE INDEX IF NOT EXISTS policy_passages_doc_idx ON policy_passages (org_id, document_id);
    CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding extensions.vector_cosine_ops);

    -- RLS to match 0001.
    ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY; ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
    ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY; ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON policy_documents;
    CREATE POLICY tenant_isolation ON policy_documents
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true));
    DROP POLICY IF EXISTS tenant_isolation ON policy_passages;
    CREATE POLICY tenant_isolation ON policy_passages
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true));

    doc_seq := pg_get_serial_sequence('public.policy_documents', 'id');
    pass_seq := pg_get_serial_sequence('public.policy_passages', 'id');
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
      GRANT SELECT, INSERT, UPDATE ON policy_documents, policy_passages TO stockroom_app;
      GRANT DELETE ON policy_passages TO stockroom_app;
      IF doc_seq IS NOT NULL THEN EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO stockroom_app', doc_seq); END IF;
      IF pass_seq IS NOT NULL THEN EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO stockroom_app', pass_seq); END IF;
    END IF;
  END IF;
END $$;
