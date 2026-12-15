-- 047_reconcile_wfh_quota_requests_columns.sql
-- Reconcile existing wfh_quota_requests table created by legacy 045_create_wfh_quota_requests.sql
-- without losing any existing rows.

ALTER TABLE wfh_quota_requests
  ADD COLUMN IF NOT EXISTS attendance_record_id TEXT REFERENCES attendance_records(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS claim_type TEXT CHECK (claim_type IN ('overtime', 'holiday')),
  ADD COLUMN IF NOT EXISTS attendance_date DATE,
  ADD COLUMN IF NOT EXISTS target_month VARCHAR(7),
  ADD COLUMN IF NOT EXISTS requested_days INTEGER NOT NULL DEFAULT 1 CHECK (requested_days >= 1),
  ADD COLUMN IF NOT EXISTS total_work_hours NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS overtime_hours NUMERIC(5,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS project_name TEXT,
  ADD COLUMN IF NOT EXISTS urgency_category TEXT,
  ADD COLUMN IF NOT EXISTS work_summary TEXT,
  ADD COLUMN IF NOT EXISTS deliverable_output TEXT,
  ADD COLUMN IF NOT EXISTS blockers_next_steps TEXT,
  ADD COLUMN IF NOT EXISTS supporting_link TEXT,
  ADD COLUMN IF NOT EXISTS evidence_url TEXT,
  ADD COLUMN IF NOT EXISTS evidence_name TEXT,
  ADD COLUMN IF NOT EXISTS evidence_mime_type TEXT;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'wfh_quota_requests' AND column_name = 'requested_additional_days'
  ) THEN
    ALTER TABLE wfh_quota_requests ALTER COLUMN requested_additional_days DROP NOT NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'wfh_quota_requests' AND column_name = 'alasan'
  ) THEN
    ALTER TABLE wfh_quota_requests ALTER COLUMN alasan DROP NOT NULL;
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_wfh_quota_requests_active_session
  ON wfh_quota_requests (student_id, attendance_record_id)
  WHERE status IN ('Menunggu', 'Disetujui') AND attendance_record_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_student_month_status
  ON wfh_quota_requests (student_id, target_month, status);

CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_status_created
  ON wfh_quota_requests (status, created_at DESC);
