-- Up Migration
-- One row per document version. doc_id is the stable business identifier.
CREATE TABLE documents (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id      text        NOT NULL,
  title       text        NOT NULL,
  team        text        NOT NULL,
  date        date        NOT NULL,
  version     text        NOT NULL,
  is_current  boolean     NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT documents_doc_id_version_unique UNIQUE (doc_id, version),
  CONSTRAINT documents_doc_id_not_blank CHECK (length(btrim(doc_id)) > 0),
  CONSTRAINT documents_title_not_blank CHECK (length(btrim(title)) > 0),
  CONSTRAINT documents_team_not_blank CHECK (length(btrim(team)) > 0),
  CONSTRAINT documents_version_not_blank CHECK (length(btrim(version)) > 0)
);

-- At most one current version per logical document.
CREATE UNIQUE INDEX documents_one_current_per_doc_id_idx
  ON documents (doc_id) WHERE is_current;

-- Authorization-scoped listing/filtering.
CREATE INDEX documents_team_current_idx ON documents (team, is_current);

-- Down Migration
DROP TABLE documents;
