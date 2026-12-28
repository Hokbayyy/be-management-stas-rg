-- 050_reconcile_wfh_overtime_history_constraints.sql
-- Idempotent reconciliation for installations where 049_wfh_overtime_history.sql
-- was already recorded in schema_migrations while legacy claim_type CHECK constraints,
-- legacy NOT NULL columns, or narrow overtime_hours precision remained on wfh_quota_requests.

ALTER TABLE wfh_quota_requests
  ADD COLUMN IF NOT EXISTS overtime_from DATE,
  ADD COLUMN IF NOT EXISTS overtime_through DATE,
  ALTER COLUMN attendance_record_id DROP NOT NULL,
  ALTER COLUMN attendance_date DROP NOT NULL;

DO $$
DECLARE
  con RECORD;
  legacy_col TEXT;
BEGIN
  FOR con IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.conrelid = 'wfh_quota_requests'::regclass
      AND c.contype = 'c'
      AND c.conname <> 'wfh_claim_source_check'
      AND pg_get_constraintdef(c.oid) ~* '\mclaim_type\M'
  LOOP
    EXECUTE format(
      'ALTER TABLE wfh_quota_requests DROP CONSTRAINT IF EXISTS %I',
      con.conname
    );
  END LOOP;

  FOREACH legacy_col IN ARRAY ARRAY['requested_additional_days', 'alasan']
  LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_attribute a
      WHERE a.attrelid = 'wfh_quota_requests'::regclass
        AND a.attname = legacy_col
        AND a.attnotnull
        AND NOT a.attisdropped
    ) THEN
      EXECUTE format(
        'ALTER TABLE wfh_quota_requests ALTER COLUMN %I DROP NOT NULL',
        legacy_col
      );
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM pg_attribute a
    WHERE a.attrelid = 'wfh_quota_requests'::regclass
      AND a.attname = 'overtime_hours'
      AND NOT a.attisdropped
      AND format_type(a.atttypid, a.atttypmod) <> 'numeric(12,2)'
  ) THEN
    ALTER TABLE wfh_quota_requests
      ALTER COLUMN overtime_hours TYPE NUMERIC(12,2);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'wfh_quota_requests'::regclass
      AND conname = 'wfh_claim_source_check'
  ) THEN
    ALTER TABLE wfh_quota_requests
      ADD CONSTRAINT wfh_claim_source_check CHECK (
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
