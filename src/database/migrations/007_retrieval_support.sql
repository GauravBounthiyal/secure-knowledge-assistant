-- Up Migration
-- 1) Defence in depth for authorization: only known teams can exist in the data.
--    Zod validates at ingestion; these constraints stop a typo from creating a document
--    (or key) that no team can see, or a team name that silently matches nothing.
ALTER TABLE documents
  ADD CONSTRAINT documents_team_valid CHECK (team IN ('hr', 'finance', 'all'));
ALTER TABLE api_keys
  ADD CONSTRAINT api_keys_team_valid CHECK (team IN ('hr', 'finance', 'all'));

-- 2) Full-text search over each chunk. A generated column keeps it in sync with the
--    content automatically (no triggers, no application code). The 'english' config
--    stems words and drops stop words, while numbers ("24", "60") and dotted section
--    identifiers ("19.3") are kept as tokens, so exact figures and section numbers match.
--    Weights: heading A, body B, hierarchy path C.
ALTER TABLE document_chunks
  ADD COLUMN search_vector tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english'::regconfig, coalesce(section_title, '')), 'A') ||
    setweight(to_tsvector('english'::regconfig, content), 'B') ||
    setweight(to_tsvector('english'::regconfig, coalesce(section_path, '')), 'C')
  ) STORED;

CREATE INDEX document_chunks_search_vector_idx ON document_chunks USING gin (search_vector);

-- The HNSW cosine index on embedding already exists (migration 004) and handles the
-- nullable embedding column (NULLs are not indexed).

-- Down Migration
DROP INDEX document_chunks_search_vector_idx;
ALTER TABLE document_chunks DROP COLUMN search_vector;
ALTER TABLE api_keys DROP CONSTRAINT api_keys_team_valid;
ALTER TABLE documents DROP CONSTRAINT documents_team_valid;
