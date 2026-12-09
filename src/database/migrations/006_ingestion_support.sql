-- Up Migration
-- Chunks are persisted at ingestion time and embedded later, so embedding must be
-- nullable. NULL means "not embedded yet"; zero/fake vectors are never stored.
-- Retrieval must therefore only consider chunks WHERE embedding IS NOT NULL.
ALTER TABLE document_chunks ALTER COLUMN embedding DROP NOT NULL;

-- content_hash: SHA-256 of the normalised source file, used for change detection.
--   Nullable so the migration is safe on a table that already contains rows.
-- metadata: original front matter (including extra fields such as status and
--   confidentiality), source file name and the chunking settings used.
ALTER TABLE documents
  ADD COLUMN content_hash char(64),
  ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD CONSTRAINT documents_content_hash_format
    CHECK (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT documents_metadata_is_object CHECK (jsonb_typeof(metadata) = 'object');

-- Down Migration
-- Chunks without an embedding cannot satisfy NOT NULL, so they are removed first.
DELETE FROM document_chunks WHERE embedding IS NULL;
ALTER TABLE document_chunks ALTER COLUMN embedding SET NOT NULL;

ALTER TABLE documents
  DROP CONSTRAINT documents_metadata_is_object,
  DROP CONSTRAINT documents_content_hash_format,
  DROP COLUMN metadata,
  DROP COLUMN content_hash;
