-- Up Migration
-- Audit rows carry controlled values only. The application writes only these outcomes and
-- team names; the constraints stop a future bug from storing free text (for example an error
-- message or a document title) in these columns.
ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_outcome_valid CHECK (outcome IN ('success', 'denied', 'error'));
ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_team_valid CHECK (team IS NULL OR team IN ('hr', 'finance', 'all'));

-- Down Migration
ALTER TABLE audit_logs DROP CONSTRAINT audit_logs_team_valid;
ALTER TABLE audit_logs DROP CONSTRAINT audit_logs_outcome_valid;
