-- Migration: 045_create_wfh_quota_requests
-- Deskripsi: Tabel pengajuan penambahan jatah WFH bulanan permanen oleh mahasiswa (Magang & Riset) dengan persetujuan Operator.

CREATE TABLE IF NOT EXISTS wfh_quota_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  requested_additional_days INTEGER NOT NULL CHECK (requested_additional_days >= 1 AND requested_additional_days <= 31),
  current_quota_snapshot INTEGER NOT NULL DEFAULT 0,
  approved_quota_after INTEGER,
  alasan TEXT NOT NULL,
  file_url TEXT,
  file_name TEXT,
  file_size BIGINT,
  status TEXT NOT NULL DEFAULT 'Menunggu' CHECK (status IN ('Menunggu', 'Disetujui', 'Ditolak')),
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  applied_at TIMESTAMPTZ,
  tanggal_pengajuan DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_student_created
  ON wfh_quota_requests(student_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_status_created
  ON wfh_quota_requests(status, created_at DESC);
