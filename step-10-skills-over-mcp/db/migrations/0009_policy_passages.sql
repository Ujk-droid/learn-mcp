-- 0009: search by meaning with pgvector (step 08, book lessons 19.13 to 19.16).
--
-- Search by meaning is MORE ROWS IN THE SAME DATABASE, under the same
-- row-level security and the same tenant router as everything else. There
-- is no separate vector database. The same numbered migrations run on the
-- shared database and on every dedicated tenant database
-- (`npm run db:migrate:all`).
--
-- Three parts:
--   1. pgvector, in its own `extensions` schema, and the connector's right
--      to use it (0007 switched off the default EXECUTE on functions);
--   2. policy_documents and policy_passages: one passage per numbered rule,
--      each with its embedding (1,024 numbers from @cf/baai/bge-m3);
--   3. a description, and its embedding, on products.

-- ---------------------------------------------------------------------------
-- 1. pgvector

-- Its own schema keeps pgvector's many functions and operators out of
-- `public`, where the business tables live. Queries name the schema
-- (`OPERATOR(extensions.<=>)`, `extensions.vector`), so nothing depends on
-- the connector's search_path. On Neon, the owner role may create this
-- extension; it needs no superuser.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;

-- If an earlier step (or the Neon console) had already installed vector
-- in another schema, IF NOT EXISTS above did nothing and every query below
-- would name the wrong schema. Stop and say how to fix it.
DO $$
BEGIN
  IF (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector') <> 'extensions' THEN
    RAISE EXCEPTION 'The vector extension is installed in another schema. In the Neon SQL Editor, on this branch only, run: ALTER EXTENSION vector SET SCHEMA extensions; then run the migration again.';
  END IF;
END $$;

-- Nobody but the owner creates anything in the extensions schema.
REVOKE CREATE ON SCHEMA extensions FROM PUBLIC;

-- The connector may look up names in the schema (the vector type and the
-- <=> operator) ...
GRANT USAGE ON SCHEMA extensions TO stockroom_app;
-- ... and call pgvector's functions. 0007 ran
--   ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC
-- so functions this owner creates are NOT callable by everyone any more:
-- without this grant, `<=>` fails for the connector with 42501. pgvector's
-- functions are plain C functions (none is SECURITY DEFINER, and
-- `npm run check:roles` fails if one ever is), so granting them gives the
-- connector arithmetic on vectors and nothing else.
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions TO stockroom_app;

-- Prove it before going further: the connector must be able to use the
-- type and compute a cosine distance. If not, the whole migration rolls back.
DO $$
BEGIN
  IF NOT has_schema_privilege('stockroom_app', 'extensions', 'USAGE') THEN
    RAISE EXCEPTION 'stockroom_app has no USAGE on schema extensions';
  END IF;
  IF NOT has_function_privilege('stockroom_app', 'extensions.cosine_distance(extensions.vector, extensions.vector)', 'EXECUTE') THEN
    RAISE EXCEPTION 'stockroom_app may not call pgvector''s cosine_distance, so search would fail with 42501';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Policy documents and their passages

-- One row per document (discounts, returns, credit terms, ...), per company.
CREATE TABLE policy_documents (
  org_id          text        NOT NULL,
  document_id     bigint      GENERATED ALWAYS AS IDENTITY,
  -- A short, stable name the model cites, e.g. "discounts".
  slug            text        NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 60),
  title           text        NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 200),
  -- Goes up by one each time an admin replaces the document.
  version         integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- Which model made this document's passage embeddings. A search only reads
  -- passages made by the model it used for the question (see src/search/embedders.ts).
  embedding_model text        NOT NULL CHECK (btrim(embedding_model) <> '' AND length(embedding_model) <= 100),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  -- Who replaced it last (a Better Auth user id), or the script that loaded it.
  updated_by      text        NOT NULL CHECK (btrim(updated_by) <> '' AND length(updated_by) <= 64),
  PRIMARY KEY (org_id, document_id),
  UNIQUE (org_id, slug)
);

-- One row per numbered rule: the passage a search returns and cites.
CREATE TABLE policy_passages (
  org_id      text    NOT NULL,
  document_id bigint  NOT NULL,
  -- The rule's own number in the document: answers cite "discounts, rule 3".
  line        integer NOT NULL CHECK (line BETWEEN 1 AND 50),
  content     text    NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 1000),
  embedding   extensions.vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- The company is in the foreign key too: a passage can only belong to a
  -- document of its OWN company.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

COMMENT ON TABLE policy_documents IS
  'A company''s sales policies (discounts, returns, credit terms, ...). Replaced as a whole by add_policy_document.';
COMMENT ON TABLE policy_passages IS
  'One passage per numbered rule of a policy document, with its embedding for search by meaning.';

-- The connector: documents are upserted (INSERT ... ON CONFLICT DO UPDATE),
-- passages are replaced (DELETE then INSERT). Nothing else.
GRANT SELECT, INSERT, UPDATE ON policy_documents TO stockroom_app;
GRANT SELECT, INSERT, DELETE ON policy_passages TO stockroom_app;

-- Exactly like step 6: enabled AND forced, one policy for the connector with
-- USING and WITH CHECK on the company set for the transaction.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE  ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 0007 revoked TRUNCATE on the tables that existed then; these are new.
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app, CURRENT_USER;

-- ---------------------------------------------------------------------------
-- 3. Product descriptions

-- products already has RLS forced and its policy (0006); new columns are
-- covered by it. The descriptions themselves are data, loaded per company
-- by `npm run embed -- --products` from db/policies/product-descriptions.json.
ALTER TABLE products
  ADD COLUMN description                 text CHECK (description IS NULL OR (btrim(description) <> '' AND length(description) <= 500)),
  ADD COLUMN description_embedding       extensions.vector(1024),
  ADD COLUMN description_embedding_model text CHECK (description_embedding_model IS NULL OR length(description_embedding_model) <= 100),
  -- An embedding always says which model made it, and only exists with a description.
  ADD CONSTRAINT products_embedding_complete CHECK (
    (description_embedding IS NULL AND description_embedding_model IS NULL)
    OR (description_embedding IS NOT NULL AND description_embedding_model IS NOT NULL AND description IS NOT NULL)
  );
