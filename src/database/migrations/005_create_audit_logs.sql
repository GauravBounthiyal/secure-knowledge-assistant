-- Up Migration
-- Append-only audit trail. team is nullable because failed authentication has no team.
-- Intentionally no foreign key to api_keys so audit rows outlive any key changes.
CREATE TABLE audit_logs (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "timestamp" timestamptz NOT NULL DEFAULT now(),
  team        text,
  tool        text        NOT NULL,
  query       text,
  outcome     text        NOT NULL,
  latency_ms  integer,

  CONSTRAINT audit_logs_tool_not_blank CHECK (length(btrim(tool)) > 0),
  CONSTRAINT audit_logs_outcome_not_blank CHECK (length(btrim(outcome)) > 0),
  CONSTRAINT audit_logs_latency_nonneg CHECK (latency_ms IS NULL OR latency_ms >= 0)
);

CREATE INDEX audit_logs_timestamp_idx ON audit_logs ("timestamp");
CREATE INDEX audit_logs_team_timestamp_idx ON audit_logs (team, "timestamp");

-- Down Migration
DROP TABLE audit_logs;
