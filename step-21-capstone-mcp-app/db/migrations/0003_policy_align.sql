-- 0003: align policy passages with the connector's replacement flow.
-- Adds the column to both fresh and existing Neon branches; 0001 must not be
-- edited once it has been applied, so this is the one place that changes it.

ALTER TABLE policy_documents ADD COLUMN IF NOT EXISTS updated_by text;

-- replaceDocument() deletes a document's old passages before inserting the new
-- ones, under the connector role. RLS still limits the DELETE to this company.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    GRANT DELETE ON policy_passages TO stockroom_app;
  END IF;
END $$;
