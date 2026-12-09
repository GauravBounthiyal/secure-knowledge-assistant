-- Up Migration
-- embedding dimensions (768) must match EMBEDDING_DIMENSIONS in src/config.
CREATE TABLE document_chunks (
  id             uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id    uuid         NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  chunk_index    integer      NOT NULL,
  section_title  text,
  section_path   text,
  content        text         NOT NULL,
  embedding      vector(768)  NOT NULL,
  metadata       jsonb        NOT NULL DEFAULT '{}'::jsonb,
  created_at     timestamptz  NOT NULL DEFAULT now(),

  -- Deterministic ordering and idempotent re-ingestion of a document.
  CONSTRAINT document_chunks_document_chunk_unique UNIQUE (document_id, chunk_index),
  CONSTRAINT document_chunks_chunk_index_nonneg CHECK (chunk_index >= 0),
  CONSTRAINT document_chunks_content_not_blank CHECK (length(btrim(content)) > 0),
  CONSTRAINT document_chunks_metadata_is_object CHECK (jsonb_typeof(metadata) = 'object')
);

-- The UNIQUE (document_id, chunk_index) constraint already indexes document_id lookups.
-- HNSW works on an empty table (unlike IVFFlat) and uses cosine distance,
-- the recommended metric for nomic-embed-text.
CREATE INDEX document_chunks_embedding_hnsw_idx
  ON document_chunks USING hnsw (embedding vector_cosine_ops);

-- Down Migration
DROP TABLE document_chunks;
