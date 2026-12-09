-- Up Migration
-- A refused answer is neither a successful answer nor a denial of access nor a failure, so the
-- audit trail needs its own controlled value to tell them apart. Existing rows are untouched:
-- every row written before this migration keeps its outcome (earlier /ask refusals were
-- recorded as 'success' and cannot be told apart retroactively, because no per-question
-- detail was ever stored). The constraint is only widened, so this cannot fail on existing data.
ALTER TABLE audit_logs DROP CONSTRAINT audit_logs_outcome_valid;
ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_outcome_valid CHECK (outcome IN ('success', 'refused', 'denied', 'error'));

-- Down Migration
-- 'refused' rows would violate the narrower constraint; they were successful requests before.
UPDATE audit_logs SET outcome = 'success' WHERE outcome = 'refused';
ALTER TABLE audit_logs DROP CONSTRAINT audit_logs_outcome_valid;
ALTER TABLE audit_logs
  ADD CONSTRAINT audit_logs_outcome_valid CHECK (outcome IN ('success', 'denied', 'error'));
