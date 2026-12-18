-- Also used by ensureWfhQuotaRequestsTable on pre-migration installations.
ALTER TABLE wfh_quota_requests
  ADD COLUMN IF NOT EXISTS overtime_from DATE,
  ADD COLUMN IF NOT EXISTS overtime_through DATE,
  ALTER COLUMN attendance_record_id DROP NOT NULL,
  ALTER COLUMN attendance_date DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'wfh_quota_requests'::regclass
    AND conname = 'wfh_claim_source_check'
  ) THEN
    ALTER TABLE wfh_quota_requests
      DROP CONSTRAINT IF EXISTS wfh_quota_requests_claim_type_check,
      ALTER COLUMN overtime_hours TYPE NUMERIC(12,2),
      ADD CONSTRAINT wfh_claim_source_check CHECK (
        -- Pre-045 applications may still have unclassified rows pending review.
        CASE WHEN claim_type IS NULL THEN overtime_from IS NULL AND overtime_through IS NULL
        WHEN claim_type = 'overtime_history' THEN
          attendance_record_id IS NULL AND attendance_date IS NULL
          AND overtime_from IS NOT NULL AND overtime_through IS NOT NULL
          AND overtime_from <= overtime_through
          AND target_month IS NOT NULL AND target_month = to_char(overtime_through, 'YYYY-MM')
        ELSE
          claim_type IN ('overtime','holiday') AND attendance_record_id IS NOT NULL
          AND attendance_date IS NOT NULL AND overtime_from IS NULL AND overtime_through IS NULL
        END
      ) NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS wfh_overtime_allocations (
  request_id TEXT NOT NULL REFERENCES wfh_quota_requests(id) ON DELETE CASCADE,
  attendance_record_id TEXT NOT NULL REFERENCES attendance_records(id),
  attendance_date DATE NOT NULL,
  check_in_at TIMESTAMPTZ NOT NULL,
  minutes INTEGER NOT NULL CHECK (minutes > 0),
  PRIMARY KEY (request_id, attendance_record_id)
);
CREATE INDEX IF NOT EXISTS idx_wfh_allocations_session
  ON wfh_overtime_allocations (attendance_record_id, request_id);
