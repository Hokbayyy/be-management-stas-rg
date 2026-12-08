CREATE TABLE IF NOT EXISTS wfh_quota_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  attendance_record_id TEXT NOT NULL REFERENCES attendance_records(id) ON DELETE CASCADE,
  claim_type TEXT NOT NULL CHECK (claim_type IN ('overtime', 'holiday')),
  attendance_date DATE NOT NULL,
  target_month VARCHAR(7) NOT NULL,
  requested_days INTEGER NOT NULL DEFAULT 1 CHECK (requested_days >= 1),
  total_work_hours NUMERIC(5,2) NOT NULL,
  overtime_hours NUMERIC(5,2) NOT NULL DEFAULT 0,
  project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  project_name TEXT NOT NULL,
  urgency_category TEXT NOT NULL,
  work_summary TEXT NOT NULL,
  deliverable_output TEXT NOT NULL,
  blockers_next_steps TEXT,
  supporting_link TEXT,
  evidence_url TEXT NOT NULL,
  evidence_name TEXT NOT NULL,
  evidence_mime_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Menunggu' CHECK (status IN ('Menunggu', 'Disetujui', 'Ditolak')),
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_wfh_quota_requests_active_session
  ON wfh_quota_requests (student_id, attendance_record_id)
  WHERE status IN ('Menunggu', 'Disetujui');

CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_student_month_status
  ON wfh_quota_requests (student_id, target_month, status);

CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_status_created
  ON wfh_quota_requests (status, created_at DESC);
