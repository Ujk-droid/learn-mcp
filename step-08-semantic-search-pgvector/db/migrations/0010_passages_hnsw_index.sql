-- 0010: an HNSW index for search by meaning over policy passages (step 08).
--
-- Measured on step-08-dev with `npm run explain:hnsw` (see NOTES.md):
--   - at today's size (tens of passages per company) and for any company with
--     a few hundred, the planner doesn't use this index: it reads the
--     company's rows through the primary key (org_id first) and sorts them
--     exactly, in under a millisecond;
--   - for a company with 8,000 passages the index takes the search from about
--     56 ms to about 2 ms.
-- So it costs nothing in plans today, and is in place before a big company
-- arrives. It does cost storage (bigger than the vectors themselves) and
-- slower writes, which is why products, at tens of rows per company, get none.
--
-- The tenant filter and an approximate index: HNSW returns about
-- hnsw.ef_search (40) nearest passages from ALL companies, and only then are
-- other companies' rows filtered out. For a small company that can leave
-- fewer than 3 rows, or none: a WRONG ABSTENTION, with no error. Iterative
-- scan (pgvector 0.8+) keeps searching the index until LIMIT is met, and
-- strict_order keeps the results exactly ordered by distance.
--
-- The setting is on the CONNECTOR ROLE, so every session the Worker opens
-- through Hyperdrive gets it, with no extra round trip per search and no
-- change to forTenant. A connection that was already open keeps the old
-- default until Hyperdrive replaces it; that's harmless while the planner
-- isn't choosing the index.

CREATE INDEX policy_passages_embedding_hnsw
    ON policy_passages USING hnsw (embedding extensions.vector_cosine_ops);

ALTER ROLE stockroom_app SET hnsw.iterative_scan = strict_order;
