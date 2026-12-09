-- Up Migration
-- Only a SHA-256 hex digest of each API key is stored, never the key itself.
-- The team bound to a key is the sole source of team identity for authorization.
CREATE TABLE api_keys (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  key_hash    char(64)    NOT NULL,
  team        text        NOT NULL,
  status      text        NOT NULL DEFAULT 'active',
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz,

  CONSTRAINT api_keys_key_hash_unique UNIQUE (key_hash),
  CONSTRAINT api_keys_key_hash_format CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT api_keys_team_not_blank CHECK (length(btrim(team)) > 0),
  CONSTRAINT api_keys_status_valid CHECK (status IN ('active', 'revoked')),
  -- revoked_at must be set if and only if the key is revoked.
  CONSTRAINT api_keys_revoked_consistency CHECK (
    (status = 'revoked' AND revoked_at IS NOT NULL)
    OR (status = 'active' AND revoked_at IS NULL)
  )
);

CREATE INDEX api_keys_team_idx ON api_keys (team);
-- Authentication looks up active keys by hash; the UNIQUE index covers the lookup,
-- this partial index keeps "list active keys per team" cheap.
CREATE INDEX api_keys_active_team_idx ON api_keys (team) WHERE status = 'active';

-- Down Migration
DROP TABLE api_keys;
