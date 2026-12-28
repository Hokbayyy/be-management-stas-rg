BEGIN;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  initials TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('mahasiswa', 'dosen', 'operator', 'external')),
  email TEXT UNIQUE,
  username TEXT UNIQUE,
  phone TEXT,
  institution TEXT,
  is_verified BOOLEAN NOT NULL DEFAULT TRUE,
  password_hash TEXT,
  prodi TEXT,
  photo_url TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS export_printer_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  printer_name TEXT NOT NULL,
  position_title TEXT NOT NULL DEFAULT '',
  signature_png BYTEA
);

CREATE TABLE IF NOT EXISTS jwt_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT,
  ip TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS students (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  nim TEXT UNIQUE NOT NULL,
  angkatan TEXT,
  fakultas TEXT,
  phone TEXT,
  status TEXT NOT NULL CHECK (status IN ('Aktif', 'Cuti', 'Alumni', 'Mengundurkan Diri')),
  tipe TEXT NOT NULL CHECK (tipe IN ('Riset', 'Magang')),
  bergabung DATE,
  pembimbing TEXT,
  kehadiran INTEGER NOT NULL DEFAULT 0,
  total_hari INTEGER NOT NULL DEFAULT 0,
  logbook_count INTEGER NOT NULL DEFAULT 0,
  wfh_quota INTEGER NOT NULL DEFAULT 0,
  jam_minggu_ini INTEGER,
  jam_minggu_target INTEGER,
  withdrawal_at TIMESTAMPTZ,
  scheduled_deletion_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS student_documents (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL CHECK (document_type IN ('surat_pengantar', 'surat_penerimaan', 'surat_keterangan_selesai', 'sertifikat')),
  file_url TEXT NOT NULL,
  file_name TEXT,
  file_size BIGINT,
  mime_type TEXT,
  uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (student_id, document_type)
);

CREATE TABLE IF NOT EXISTS graduation_submissions (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'Dikirim'
    CHECK (status IN ('Draft', 'Dikirim', 'Valid', 'Revisi')),
  submitted_at TIMESTAMPTZ,
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  graduation_allowed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  graduation_allowed_at TIMESTAMPTZ,
  graduation_completed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  graduation_completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_archived BOOLEAN NOT NULL DEFAULT FALSE,
  certificate_eligible BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_graduation_submissions_active 
  ON graduation_submissions(student_id) 
  WHERE is_archived = FALSE;

CREATE TABLE IF NOT EXISTS lecturers (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kode_dosen TEXT UNIQUE,
  nip TEXT UNIQUE NOT NULL,
  nidn TEXT UNIQUE,
  asal_kampus TEXT,
  pendidikan_terakhir TEXT,
  kategori_dosen TEXT,
  departemen TEXT,
  jabatan TEXT,
  jfa TEXT,
  tanggal_persetujuan_anggota DATE,
  keahlian TEXT[] NOT NULL DEFAULT '{}',
  riset_dipimpin INTEGER NOT NULL DEFAULT 0,
  riset_diikuti INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('Aktif', 'Pensiun')),
  bergabung DATE,
  mahasiswa_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  short_title TEXT,
  supervisor_lecturer_id TEXT REFERENCES lecturers(id) ON DELETE SET NULL,
  period_text TEXT,
  mitra TEXT,
  status TEXT NOT NULL CHECK (status IN ('Aktif', 'Selesai', 'Ditangguhkan')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  category TEXT,
  description TEXT,
  funding TEXT,
  repositori TEXT,
  attachment_link TEXT,
  research_type TEXT CHECK (research_type IN ('Internal', 'Eksternal')),
  agreement_type TEXT CHECK (agreement_type IN ('PKS', 'MoU', 'MoA')),
  agreement_start_date DATE,
  agreement_end_date DATE,
  agreement_file_url TEXT,
  proposal_file_url TEXT,
  rab_file_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS graduation_submission_projects (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES graduation_submissions(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  project_title TEXT,
  position_label TEXT,
  report_url TEXT NOT NULL,
  product_photo_folder_url TEXT NOT NULL,
  manual_book_url TEXT NOT NULL,
  demo_video_url TEXT NOT NULL,
  github_url TEXT,
  repository_url TEXT,
  deployed_url TEXT,
  dataset_model_url TEXT,
  design_documentation_url TEXT,
  field_reviews JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (submission_id, project_id)
);

CREATE TABLE IF NOT EXISTS research_divisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_sprints (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  goal TEXT,
  start_date DATE,
  end_date DATE,
  status TEXT NOT NULL DEFAULT 'planning'
    CHECK (status IN ('planning', 'active', 'review', 'closed')),
  review_started_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_milestones (
  id BIGSERIAL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  done BOOLEAN NOT NULL DEFAULT FALSE,
  target_date DATE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_memberships (
  id BIGSERIAL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_type TEXT NOT NULL CHECK (member_type IN ('Mahasiswa', 'Dosen')),
  peran TEXT,
  status TEXT NOT NULL CHECK (status IN ('Aktif', 'Nonaktif')),
  bergabung DATE,
  selesai DATE,
  UNIQUE (project_id, user_id)
);

CREATE TABLE IF NOT EXISTS board_access (
  id BIGSERIAL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE (project_id, user_id)
);

CREATE SEQUENCE IF NOT EXISTS research_board_task_key_seq;

CREATE TABLE IF NOT EXISTS research_board_tasks (
  id TEXT PRIMARY KEY,
  task_key TEXT NOT NULL UNIQUE DEFAULT ('TASK-' || nextval('research_board_task_key_seq')::text),
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'TO DO'
    CHECK (status IN ('TO DO', 'DOING', 'REVIEW', 'DONE')),
  deadline DATE,
  priority TEXT,
  tag TEXT,
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  division_id TEXT REFERENCES research_divisions(id) ON DELETE SET NULL,
  sprint_id TEXT REFERENCES research_sprints(id) ON DELETE SET NULL,
  story_points INTEGER DEFAULT NULL,
  cancelled_at TIMESTAMPTZ,
  cancelled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_sprint_task_assignments (
  id TEXT PRIMARY KEY,
  sprint_id TEXT NOT NULL REFERENCES research_sprints(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES research_board_tasks(id) ON DELETE CASCADE,
  division_id_at_assignment TEXT,
  division_name_at_assignment TEXT,
  story_points_at_assignment INTEGER,
  status_at_assignment TEXT,
  status_at_close TEXT,
  progress_at_close INTEGER,
  outcome TEXT NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('pending', 'done', 'carry_over', 'backlog', 'cancelled')),
  target_sprint_id TEXT REFERENCES research_sprints(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ,
  UNIQUE(sprint_id, task_id)
);

CREATE TABLE IF NOT EXISTS research_sprint_summaries (
  id TEXT PRIMARY KEY,
  sprint_id TEXT NOT NULL UNIQUE REFERENCES research_sprints(id) ON DELETE CASCADE,
  summary TEXT NOT NULL DEFAULT '',
  achievements TEXT,
  challenges TEXT,
  lessons_learned TEXT,
  next_sprint_plan TEXT,
  is_finalized BOOLEAN NOT NULL DEFAULT FALSE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  finalized_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finalized_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS research_sprint_review_meetings (
  id TEXT PRIMARY KEY,
  sprint_id TEXT NOT NULL UNIQUE REFERENCES research_sprints(id) ON DELETE CASCADE,
  meeting_date DATE,
  start_time TIME,
  location TEXT,
  meeting_link TEXT,
  chair_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  agenda TEXT,
  notes TEXT,
  decisions TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_sprint_review_attendees (
  meeting_id TEXT NOT NULL REFERENCES research_sprint_review_meetings(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name_snapshot TEXT NOT NULL,
  role_snapshot TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (meeting_id, user_id)
);

CREATE TABLE IF NOT EXISTS research_sprint_member_evaluations (
  id TEXT PRIMARY KEY,
  sprint_id TEXT NOT NULL REFERENCES research_sprints(id) ON DELETE CASCADE,
  evaluated_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_completion INTEGER NOT NULL CHECK (task_completion BETWEEN 1 AND 10),
  quality INTEGER NOT NULL CHECK (quality BETWEEN 1 AND 10),
  timeliness INTEGER NOT NULL CHECK (timeliness BETWEEN 1 AND 10),
  collaboration INTEGER NOT NULL CHECK (collaboration BETWEEN 1 AND 10),
  initiative INTEGER NOT NULL CHECK (initiative BETWEEN 1 AND 10),
  overall_score NUMERIC(4,2) NOT NULL CHECK (overall_score >= 1 AND overall_score <= 10),
  notes TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sprint_id, evaluated_user_id)
);

CREATE TABLE IF NOT EXISTS research_board_task_assignees (
  task_id TEXT NOT NULL REFERENCES research_board_tasks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (task_id, user_id)
);

CREATE TABLE IF NOT EXISTS research_board_task_subtasks (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES research_board_tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  done BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_board_task_attachments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES research_board_tasks(id) ON DELETE CASCADE,
  file_url TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_size BIGINT,
  mime_type TEXT,
  uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_board_task_comments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES research_board_tasks(id) ON DELETE CASCADE,
  author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS research_repositories (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  division_id TEXT REFERENCES research_divisions(id) ON DELETE SET NULL, provider TEXT NOT NULL DEFAULT 'github' CHECK (provider = 'github'),
  github_owner TEXT NOT NULL, github_repo TEXT NOT NULL, github_repository_id TEXT, github_installation_id TEXT,
  default_branch TEXT NOT NULL DEFAULT 'main', is_private BOOLEAN NOT NULL DEFAULT FALSE, is_active BOOLEAN NOT NULL DEFAULT TRUE,
  removed_at TIMESTAMPTZ, removed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(project_id, provider, github_owner, github_repo)
);
CREATE TABLE IF NOT EXISTS research_task_repository_links (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES research_board_tasks(id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL REFERENCES research_repositories(id) ON DELETE CASCADE, branch_name TEXT, pull_request_number INTEGER,
  link_source TEXT NOT NULL DEFAULT 'manual' CHECK (link_source IN ('manual','auto_branch','auto_commit','auto_pr')),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(task_id, repository_id)
);
CREATE TABLE IF NOT EXISTS research_github_webhook_deliveries (
  delivery_id TEXT PRIMARY KEY, event_name TEXT, repository_id TEXT REFERENCES research_repositories(id) ON DELETE SET NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), processed_at TIMESTAMPTZ, status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','ignored','failed')), error_message TEXT
);
CREATE TABLE IF NOT EXISTS research_github_delivery_repositories (
  delivery_id TEXT NOT NULL REFERENCES research_github_webhook_deliveries(delivery_id) ON DELETE CASCADE,
  repository_id TEXT NOT NULL REFERENCES research_repositories(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (delivery_id, repository_id)
);
CREATE TABLE IF NOT EXISTS research_github_activities (
  id TEXT PRIMARY KEY, repository_id TEXT NOT NULL REFERENCES research_repositories(id) ON DELETE CASCADE, task_id TEXT REFERENCES research_board_tasks(id) ON DELETE SET NULL,
  delivery_id TEXT NOT NULL REFERENCES research_github_webhook_deliveries(delivery_id) ON DELETE CASCADE, activity_type TEXT NOT NULL, github_event_id TEXT,
  github_actor_login TEXT, branch_name TEXT, commit_sha TEXT, commit_message TEXT, pull_request_number INTEGER, pull_request_title TEXT,
  pull_request_state TEXT, pull_request_merged BOOLEAN, html_url TEXT, occurred_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), suggested_task_status TEXT
);

CREATE TABLE IF NOT EXISTS leave_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  periode_start DATE NOT NULL,
  periode_end DATE NOT NULL,
  durasi INTEGER NOT NULL,
  jenis_pengajuan TEXT NOT NULL DEFAULT 'cuti' CHECK (jenis_pengajuan IN ('cuti', 'izin', 'sakit', 'wfh', 'tugas_luar')),
  counts_against_leave_quota BOOLEAN NOT NULL DEFAULT TRUE,
  counts_against_wfh_quota BOOLEAN NOT NULL DEFAULT FALSE,
  alasan TEXT NOT NULL,
  catatan TEXT,
  tanggal_pengajuan DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Menunggu', 'Disetujui', 'Ditolak')),
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  file_url TEXT,
  file_name TEXT,
  file_size BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS letter_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT REFERENCES students(id) ON DELETE CASCADE,
  requester_type TEXT NOT NULL DEFAULT 'student' CHECK (requester_type IN ('student', 'lecturer')),
  requester_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  jenis TEXT NOT NULL,
  tanggal DATE NOT NULL,
  tujuan TEXT NOT NULL,
  project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  catatan TEXT,
  status TEXT NOT NULL CHECK (status IN ('Menunggu', 'Diproses', 'Siap Unduh')),
  estimasi DATE,
  nomor_surat TEXT,
  tanggal_terbit DATE,
  file_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS letter_database (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Lainnya',
  number TEXT,
  date DATE,
  description TEXT,
  file_url TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS letter_categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_letter_categories_name_lower
ON letter_categories (LOWER(name));


CREATE TABLE IF NOT EXISTS letter_number_generations (
  id TEXT PRIMARY KEY,
  letter_request_id TEXT REFERENCES letter_requests(id) ON DELETE SET NULL,
  generated_number TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL DEFAULT 'STAS-RG',
  sequence INTEGER NOT NULL,
  month INTEGER NOT NULL,
  year INTEGER NOT NULL,
  generated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  note TEXT
);

CREATE INDEX IF NOT EXISTS idx_letter_number_generations_request
ON letter_number_generations(letter_request_id, generated_at DESC);

CREATE INDEX IF NOT EXISTS idx_letter_number_generations_period
ON letter_number_generations(year, month, sequence DESC);
CREATE TABLE IF NOT EXISTS reactivation_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'Menunggu' CHECK (status IN ('Menunggu', 'Disetujui', 'Ditolak')),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS certificate_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  requested_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('Belum Diminta', 'Diproses', 'Terbit')),
  kontribusi_selesai_date DATE,
  request_note TEXT,
  issue_date DATE,
  certificate_number TEXT,
  file_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(student_id, project_id)
);

CREATE TABLE IF NOT EXISTS logbook_entries (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  date DATE NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  output TEXT,
  kendala TEXT,
  has_attachment BOOLEAN NOT NULL DEFAULT FALSE,
  file_url TEXT,
  file_name TEXT,
  file_size BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS logbook_comments (
  id TEXT PRIMARY KEY,
  logbook_entry_id TEXT NOT NULL REFERENCES logbook_entries(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author_name TEXT,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS draft_reports (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('Laporan TA', 'Jurnal', 'Laporan Kemajuan')),
  upload_date DATE NOT NULL DEFAULT CURRENT_DATE,
  status TEXT NOT NULL CHECK (status IN ('Menunggu Review', 'Dalam Review', 'Disetujui')) DEFAULT 'Menunggu Review',
  comment TEXT,
  version TEXT NOT NULL DEFAULT 'v1.0',
  file_url TEXT,
  file_name TEXT,
  file_size BIGINT,
  mime_type TEXT,
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS attendance_records (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  attendance_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Hadir', 'Tidak Hadir', 'Cuti')),
  check_in_at TIMESTAMPTZ,
  check_out_at TIMESTAMPTZ,
  check_in_lat DOUBLE PRECISION,
  check_in_lng DOUBLE PRECISION,
  check_out_lat DOUBLE PRECISION,
  check_out_lng DOUBLE PRECISION,
  accuracy_meters DOUBLE PRECISION,
  check_out_accuracy_meters DOUBLE PRECISION,
  checkout_source TEXT,
  auto_checkout BOOLEAN NOT NULL DEFAULT FALSE,
  auto_checkout_reason TEXT,
  note TEXT,
  distance_meters DOUBLE PRECISION,
  within_radius BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (student_id, attendance_date)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  user_role TEXT NOT NULL CHECK (user_role IN ('Mahasiswa', 'Dosen', 'Operator')),
  action TEXT NOT NULL CHECK (action IN ('Login', 'Create', 'Update', 'Delete', 'Approve', 'Export')),
  target TEXT NOT NULL,
  ip INET,
  detail JSONB,
  logged_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_ui_states (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS student_access_locks (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  lock_date DATE NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('LOCKED', 'UNLOCKED')),
  locked BOOLEAN NOT NULL DEFAULT TRUE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unlocked_at TIMESTAMPTZ,
  unlocked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(student_id, lock_date, reason)
);

CREATE TABLE IF NOT EXISTS picket_tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS picket_settings (
  id TEXT PRIMARY KEY DEFAULT 'default',
  people_per_day INTEGER NOT NULL DEFAULT 2 CHECK (people_per_day > 0),
  randomize_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  rotation_strategy TEXT NOT NULL DEFAULT 'random',
  exclude_on_leave BOOLEAN NOT NULL DEFAULT TRUE,
  allow_same_student_gap_days INTEGER NOT NULL DEFAULT 7 CHECK (allow_same_student_gap_days >= 0),
  weekly_schedule JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO picket_settings (id, people_per_day, randomize_enabled)
VALUES ('default', 2, TRUE)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS picket_days (
  id SMALLINT PRIMARY KEY,
  name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO picket_days (id, name)
VALUES
  (0, 'Minggu'),
  (1, 'Senin'),
  (2, 'Selasa'),
  (3, 'Rabu'),
  (4, 'Kamis'),
  (5, 'Jumat'),
  (6, 'Sabtu')
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    updated_at = NOW();

CREATE TABLE IF NOT EXISTS picket_student_days (
  student_id TEXT PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
  day_id SMALLINT NOT NULL REFERENCES picket_days(id),
  effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
  assigned_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS picket_schedules (
  id TEXT PRIMARY KEY,
  schedule_date DATE NOT NULL,
  day_id SMALLINT NOT NULL REFERENCES picket_days(id),
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES picket_tasks(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'Ditugaskan',
  notes TEXT,
  auto_leave_request_id TEXT REFERENCES leave_requests(id) ON DELETE SET NULL,
  auto_leave_type TEXT CHECK (auto_leave_type IS NULL OR auto_leave_type IN ('cuti', 'izin', 'sakit', 'wfh')),
  generated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(schedule_date, student_id)
);

CREATE TABLE IF NOT EXISTS picket_submissions (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES picket_schedules(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  photo_url TEXT NOT NULL,
  file_url TEXT,
  photo_file_name TEXT,
  source TEXT,
  status TEXT NOT NULL DEFAULT 'Terkirim' CHECK (status IN ('Terkirim', 'Valid', 'Bermasalah')),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  UNIQUE(schedule_id)
);

CREATE TABLE IF NOT EXISTS picket_leave_requests (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES picket_schedules(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Menunggu' CHECK (status IN ('Menunggu', 'Disetujui', 'Ditolak')),
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  review_note TEXT,
  source_leave_request_id TEXT REFERENCES leave_requests(id) ON DELETE SET NULL,
  replacement_schedule_id TEXT REFERENCES picket_schedules(id) ON DELETE SET NULL,
  replacement_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(schedule_id, student_id)
);

ALTER TABLE picket_leave_requests
  ADD COLUMN IF NOT EXISTS replacement_schedule_id TEXT,
  ADD COLUMN IF NOT EXISTS replacement_date DATE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'picket_leave_requests_replacement_schedule_id_fkey'
      AND conrelid = 'picket_leave_requests'::regclass
  ) THEN
    ALTER TABLE picket_leave_requests
      ADD CONSTRAINT picket_leave_requests_replacement_schedule_id_fkey
      FOREIGN KEY (replacement_schedule_id)
      REFERENCES picket_schedules(id)
      ON DELETE SET NULL
      NOT VALID;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS picket_managers (
  student_id TEXT PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS picket_holidays (
  id TEXT PRIMARY KEY,
  holiday_date DATE NOT NULL UNIQUE,
  name TEXT NOT NULL,
  notes TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  type TEXT NOT NULL DEFAULT 'pengumuman',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dashboard_reminder_logs (
  id TEXT PRIMARY KEY,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('logbook_missing', 'attendance_absent', 'low_hours')),
  reference_date DATE,
  reference_period TEXT,
  notification_id TEXT,
  sent_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dashboard_warning_reviews (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('logbook_missing', 'attendance_absent', 'low_hours')),
  reference_date DATE,
  reference_period TEXT,
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  review_note TEXT,
  reviewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notification_dispatch_logs (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reference_key TEXT NOT NULL,
  schedule_slot TEXT,
  notification_id TEXT,
  payload JSONB,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (event_id, recipient_user_id, reference_key, schedule_slot)
);

CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  advisor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status_operator TEXT NOT NULL DEFAULT 'Menunggu'
    CHECK (status_operator IN ('Menunggu', 'Diteruskan', 'Ditolak')),
  operator_reviewed_at TIMESTAMPTZ,
  operator_reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  operator_note TEXT,
  status_dosen TEXT
    CHECK (status_dosen IN ('Menunggu', 'Disetujui', 'Ditolak')),
  advisor_reviewed_at TIMESTAMPTZ,
  advisor_reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  advisor_note TEXT,
  final_status TEXT NOT NULL DEFAULT 'Menunggu'
    CHECK (final_status IN ('Menunggu', 'Ditolak Operator', 'Menunggu Dosen', 'Ditolak Dosen', 'Disetujui')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_leave_requests_status ON leave_requests(status);
CREATE INDEX IF NOT EXISTS idx_letter_requests_status ON letter_requests(status);
CREATE INDEX IF NOT EXISTS idx_certificate_requests_status ON certificate_requests(status);
CREATE INDEX IF NOT EXISTS idx_research_board_tasks_project_status ON research_board_tasks(project_id, status, sort_order ASC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_board_tasks_project_updated ON research_board_tasks(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_board_subtasks_task ON research_board_task_subtasks(task_id, sort_order ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_research_board_attachments_task ON research_board_task_attachments(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_board_comments_task ON research_board_task_comments(task_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_research_divisions_project_name_ci ON research_divisions(project_id, LOWER(name));
CREATE INDEX IF NOT EXISTS idx_research_divisions_project_active_sort ON research_divisions(project_id, is_active, sort_order, name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_research_sprints_one_active_per_project ON research_sprints(project_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_research_sprints_project ON research_sprints(project_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_board_tasks_project_division_status_sort ON research_board_tasks(project_id, division_id, status, sort_order);
CREATE INDEX IF NOT EXISTS idx_research_board_tasks_sprint ON research_board_tasks(sprint_id);
CREATE INDEX IF NOT EXISTS idx_research_sprint_task_assignments_task ON research_sprint_task_assignments(task_id, assigned_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_sprint_task_assignments_sprint_outcome ON research_sprint_task_assignments(sprint_id, outcome, assigned_at);
CREATE INDEX IF NOT EXISTS idx_research_sprint_summaries_sprint ON research_sprint_summaries(sprint_id);
CREATE INDEX IF NOT EXISTS idx_research_sprint_review_meetings_sprint ON research_sprint_review_meetings(sprint_id);
CREATE INDEX IF NOT EXISTS idx_research_sprint_evaluations_sprint ON research_sprint_member_evaluations(sprint_id);
CREATE INDEX IF NOT EXISTS idx_research_sprint_evaluations_user ON research_sprint_member_evaluations(evaluated_user_id);
CREATE INDEX IF NOT EXISTS idx_research_repositories_project ON research_repositories(project_id, is_active);
CREATE INDEX IF NOT EXISTS idx_research_task_repository_links_task ON research_task_repository_links(task_id);
CREATE INDEX IF NOT EXISTS idx_research_github_activities_repo_time ON research_github_activities(repository_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_github_activities_task_time ON research_github_activities(task_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_research_github_delivery_repos_repo ON research_github_delivery_repositories(repository_id);
CREATE INDEX IF NOT EXISTS idx_student_documents_student ON student_documents(student_id, document_type);
CREATE INDEX IF NOT EXISTS idx_graduation_submissions_student ON graduation_submissions(student_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_graduation_submission_projects_student ON graduation_submission_projects(student_id, project_id);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_student_date ON logbook_entries(student_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_logbook_comments_entry_created ON logbook_comments(logbook_entry_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_draft_reports_student_upload ON draft_reports(student_id, upload_date DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_attendance_records_student_date ON attendance_records(student_id, attendance_date DESC);
CREATE INDEX IF NOT EXISTS idx_student_access_locks_active ON student_access_locks(student_id, active, lock_date DESC);
CREATE INDEX IF NOT EXISTS idx_picket_schedules_date ON picket_schedules(schedule_date);
CREATE INDEX IF NOT EXISTS idx_picket_schedules_student_date ON picket_schedules(student_id, schedule_date DESC);
CREATE INDEX IF NOT EXISTS idx_picket_submissions_student_date ON picket_submissions(student_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_picket_leave_requests_student_date ON picket_leave_requests(student_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_picket_leave_requests_replacement_schedule ON picket_leave_requests(replacement_schedule_id);
CREATE INDEX IF NOT EXISTS idx_picket_leave_requests_source_leave ON picket_leave_requests(source_leave_request_id);
CREATE INDEX IF NOT EXISTS idx_picket_holidays_date ON picket_holidays(holiday_date);
CREATE INDEX IF NOT EXISTS idx_picket_student_days_day ON picket_student_days(day_id, student_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_logged_at ON audit_logs(logged_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient_created ON notifications(recipient_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dashboard_reminders_student_date ON dashboard_reminder_logs(student_id, type, reference_date, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_dashboard_reminders_student_period ON dashboard_reminder_logs(student_id, type, reference_period, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_dashboard_reminders_recipient_sent ON dashboard_reminder_logs(recipient_user_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_dashboard_warning_reviews_student_date ON dashboard_warning_reviews(student_id, type, reference_date, reviewed_at DESC);
CREATE INDEX IF NOT EXISTS idx_dashboard_warning_reviews_student_period ON dashboard_warning_reviews(student_id, type, reference_period, reviewed_at DESC);
CREATE INDEX IF NOT EXISTS idx_dashboard_warning_reviews_reviewer ON dashboard_warning_reviews(reviewed_by, reviewed_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_dispatch_event_recipient ON notification_dispatch_logs(event_id, recipient_user_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_student ON withdrawal_requests(student_id);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_advisor ON withdrawal_requests(advisor_id);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_final_status ON withdrawal_requests(final_status);
CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_submitted ON withdrawal_requests(submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_jwt_sessions_user_active ON jwt_sessions(user_id, expires_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_jwt_sessions_expires_at ON jwt_sessions(expires_at);

CREATE TABLE IF NOT EXISTS research_join_requests (
  id SERIAL PRIMARY KEY,
  project_id TEXT REFERENCES research_projects(id) ON DELETE CASCADE,
  student_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  status TEXT DEFAULT 'Menunggu' CHECK (status IN ('Menunggu', 'Disetujui', 'Ditolak')),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (project_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_research_join_requests_project ON research_join_requests(project_id);
CREATE INDEX IF NOT EXISTS idx_research_join_requests_student ON research_join_requests(student_id);

CREATE TABLE IF NOT EXISTS evaluation_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS evaluation_periods (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('PM_EVALUATION', 'MONTHLY_PRESENTATION')),
  scoring_version TEXT CHECK (scoring_version IN ('PM_V1_7CRITERIA', 'PM_V2_KSA', 'PRESENTATION_V1_7CRITERIA', 'PRESENTATION_V2_KSA')),
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'OPEN', 'CLOSED')),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  description TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  group_id TEXT REFERENCES evaluation_groups(id) ON DELETE SET NULL,
  opened_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_evaluation_periods_type_status ON evaluation_periods(type, status);
CREATE INDEX IF NOT EXISTS idx_evaluation_periods_dates ON evaluation_periods(start_date DESC, end_date DESC);

CREATE TABLE IF NOT EXISTS evaluation_criteria (
  id TEXT PRIMARY KEY,
  period_type TEXT NOT NULL CHECK (period_type IN ('PM_EVALUATION', 'MONTHLY_PRESENTATION')),
  scoring_version TEXT CHECK (scoring_version IN ('PM_V1_7CRITERIA', 'PM_V2_KSA', 'PRESENTATION_V1_7CRITERIA', 'PRESENTATION_V2_KSA')),
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  min_score NUMERIC(4, 2) NOT NULL DEFAULT 1.0,
  max_score NUMERIC(4, 2) NOT NULL DEFAULT 10.0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (scoring_version, key)
);
CREATE INDEX IF NOT EXISTS idx_evaluation_criteria_type_sort ON evaluation_criteria(period_type, sort_order ASC);

CREATE TABLE IF NOT EXISTS evaluation_group_role_mappings (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES evaluation_groups(id) ON DELETE CASCADE,
  role_pattern TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (group_id, role_pattern)
);

CREATE TABLE IF NOT EXISTS evaluation_group_students (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES evaluation_groups(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (group_id, student_id)
);

CREATE TABLE IF NOT EXISTS evaluation_group_evaluators (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES evaluation_groups(id) ON DELETE CASCADE,
  evaluator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (group_id, evaluator_id)
);

CREATE TABLE IF NOT EXISTS evaluation_period_evaluators (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES evaluation_periods(id) ON DELETE CASCADE,
  evaluator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id TEXT REFERENCES evaluation_groups(id) ON DELETE SET NULL,
  attendance_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (attendance_status IN ('PENDING', 'PRESENT', 'ABSENT')),
  confirmed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (period_id, evaluator_id)
);
CREATE INDEX IF NOT EXISTS idx_evaluation_period_evaluators_period ON evaluation_period_evaluators(period_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_period_evaluators_evaluator ON evaluation_period_evaluators(evaluator_id);

CREATE TABLE IF NOT EXISTS evaluation_assignments (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES evaluation_periods(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  evaluator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  division_id TEXT REFERENCES research_divisions(id) ON DELETE SET NULL,
  division_name TEXT,
  project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  group_id TEXT REFERENCES evaluation_groups(id) ON DELETE SET NULL,
  group_name TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DRAFT', 'SUBMITTED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (period_id, student_id, evaluator_id)
);
CREATE INDEX IF NOT EXISTS idx_evaluation_assignments_period ON evaluation_assignments(period_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_assignments_evaluator ON evaluation_assignments(evaluator_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_assignments_student ON evaluation_assignments(student_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_assignments_group ON evaluation_assignments(group_id);

CREATE TABLE IF NOT EXISTS presentation_sessions (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES evaluation_periods(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  session_date DATE NOT NULL,
  start_time TIME,
  end_time TIME,
  location TEXT,
  notes TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_presentation_sessions_period ON presentation_sessions(period_id);
CREATE INDEX IF NOT EXISTS idx_presentation_sessions_date ON presentation_sessions(session_date ASC);

CREATE TABLE IF NOT EXISTS presentation_evaluators (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES presentation_sessions(id) ON DELETE CASCADE,
  evaluator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT,
  is_present BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, evaluator_id)
);
CREATE INDEX IF NOT EXISTS idx_presentation_evaluators_session ON presentation_evaluators(session_id);
CREATE INDEX IF NOT EXISTS idx_presentation_evaluators_evaluator ON presentation_evaluators(evaluator_id);

CREATE TABLE IF NOT EXISTS presentation_slots (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES presentation_sessions(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  slot_order INTEGER NOT NULL DEFAULT 1,
  start_time TIME,
  end_time TIME,
  status TEXT NOT NULL DEFAULT 'SCHEDULED'
    CHECK (status IN ('SCHEDULED', 'PRESENTING', 'COMPLETED', 'ABSENT', 'RESCHEDULED')),
  division_id TEXT REFERENCES research_divisions(id) ON DELETE SET NULL,
  division_name TEXT,
  project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
  topic TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_presentation_slots_session_order ON presentation_slots(session_id, slot_order ASC);
CREATE INDEX IF NOT EXISTS idx_presentation_slots_student ON presentation_slots(student_id);

CREATE TABLE IF NOT EXISTS evaluation_submissions (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES evaluation_periods(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  evaluator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assignment_id TEXT REFERENCES evaluation_assignments(id) ON DELETE CASCADE,
  slot_id TEXT REFERENCES presentation_slots(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SUBMITTED')),
  overall_score NUMERIC(4, 2),
  strength TEXT,
  improvement TEXT,
  notes TEXT,
  submitted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_eval_submission_target CHECK (
    (assignment_id IS NOT NULL AND slot_id IS NULL) OR
    (slot_id IS NOT NULL AND assignment_id IS NULL)
  ),
  CONSTRAINT uq_eval_submission_assignment UNIQUE (assignment_id),
  CONSTRAINT uq_eval_submission_slot_evaluator UNIQUE (slot_id, evaluator_id)
);
CREATE INDEX IF NOT EXISTS idx_evaluation_submissions_period ON evaluation_submissions(period_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_submissions_student ON evaluation_submissions(student_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_submissions_evaluator ON evaluation_submissions(evaluator_id);

CREATE TABLE IF NOT EXISTS evaluation_score_items (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES evaluation_submissions(id) ON DELETE CASCADE,
  criteria_id TEXT NOT NULL REFERENCES evaluation_criteria(id) ON DELETE CASCADE,
  criteria_key TEXT NOT NULL,
  score NUMERIC(4, 2) NOT NULL CHECK (score >= 1.0 AND score <= 10.0),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (submission_id, criteria_id)
);
CREATE INDEX IF NOT EXISTS idx_evaluation_score_items_submission ON evaluation_score_items(submission_id);

ALTER TABLE research_divisions
  ADD COLUMN IF NOT EXISTS coordinator_id TEXT REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE research_memberships
  ADD COLUMN IF NOT EXISTS division_id TEXT REFERENCES research_divisions(id) ON DELETE SET NULL;

-- 15. evaluation_emergency_audits
CREATE TABLE IF NOT EXISTS evaluation_emergency_audits (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL,
  period_title TEXT NOT NULL,
  period_type TEXT NOT NULL,
  period_status_before TEXT NOT NULL,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT,
  actor_role TEXT,
  action_type TEXT NOT NULL,
  reason TEXT NOT NULL,
  affected_records_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  execution_status TEXT NOT NULL CHECK (execution_status IN ('SUCCESS', 'FAILURE')),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_evaluation_emergency_audits_period ON evaluation_emergency_audits(period_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_emergency_audits_actor ON evaluation_emergency_audits(actor_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_emergency_audits_created ON evaluation_emergency_audits(created_at);

-- 16. evaluation_monitoring_grants
CREATE TABLE IF NOT EXISTS evaluation_monitoring_grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_id TEXT REFERENCES evaluation_periods(id) ON DELETE CASCADE,
  group_id TEXT REFERENCES evaluation_groups(id) ON DELETE CASCADE,
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_evaluation_monitoring_grants_user ON evaluation_monitoring_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_monitoring_grants_period ON evaluation_monitoring_grants(period_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_monitoring_grants_group ON evaluation_monitoring_grants(group_id);
CREATE INDEX IF NOT EXISTS idx_evaluation_monitoring_grants_active ON evaluation_monitoring_grants(is_active);

-- 17. rbac_roles
CREATE TABLE IF NOT EXISTS rbac_roles (
  id TEXT PRIMARY KEY,
  code VARCHAR(50) UNIQUE NOT NULL,
  name VARCHAR(100) NOT NULL,
  description TEXT,
  category VARCHAR(30) NOT NULL DEFAULT 'FUNCTIONAL' CHECK (category IN ('SYSTEM', 'FUNCTIONAL', 'DIVISION')),
  allowed_scope_types TEXT[] NOT NULL DEFAULT '{"LAB","PROJECT","DIVISION"}',
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  is_protected BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  archived_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rbac_roles_active_code ON rbac_roles(is_active, code);
CREATE INDEX IF NOT EXISTS idx_rbac_roles_category ON rbac_roles(category);
CREATE INDEX IF NOT EXISTS idx_rbac_roles_active_category ON rbac_roles(is_active, category);

-- 18. rbac_permissions
CREATE TABLE IF NOT EXISTS rbac_permissions (
  id TEXT PRIMARY KEY,
  code VARCHAR(80) UNIQUE NOT NULL,
  name VARCHAR(100) NOT NULL,
  description TEXT,
  module VARCHAR(50) NOT NULL,
  allowed_scope_types TEXT[] NOT NULL DEFAULT '{"LAB","PROJECT","DIVISION"}',
  enforcement_status VARCHAR(20) NOT NULL DEFAULT 'ENFORCED',
  is_protected BOOLEAN NOT NULL DEFAULT FALSE,
  is_delegable BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rbac_permissions_module ON rbac_permissions(module);

-- 19. rbac_role_permissions
CREATE TABLE IF NOT EXISTS rbac_role_permissions (
  role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES rbac_permissions(id) ON DELETE CASCADE,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (role_id, permission_id)
);

-- 20. student_role_assignments
CREATE TABLE IF NOT EXISTS student_role_assignments (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
  scope_type VARCHAR(20) NOT NULL CHECK (scope_type IN ('LAB', 'PROJECT', 'DIVISION')),
  scope_id TEXT,
  assigned_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  revoked_at TIMESTAMPTZ,
  revoked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  revocation_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_student_active_role_scope
  ON student_role_assignments (student_id, role_id, scope_type, COALESCE(scope_id, 'GLOBAL_LAB'))
  WHERE is_active = TRUE AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_student_role_assignments_student ON student_role_assignments(student_id);
CREATE INDEX IF NOT EXISTS idx_student_role_assignments_scope ON student_role_assignments(scope_type, scope_id);
CREATE INDEX IF NOT EXISTS idx_student_role_assignments_active ON student_role_assignments(is_active, expires_at);

-- 21. rbac_legacy_role_mappings
CREATE TABLE IF NOT EXISTS rbac_legacy_role_mappings (
  id TEXT PRIMARY KEY,
  legacy_role_pattern TEXT NOT NULL UNIQUE,
  canonical_role_id TEXT NOT NULL REFERENCES rbac_roles(id) ON DELETE CASCADE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 22. rbac_audit_logs
CREATE TABLE IF NOT EXISTS rbac_audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}',
  ip INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rbac_audit_logs_target ON rbac_audit_logs(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_rbac_audit_logs_actor ON rbac_audit_logs(actor_id);
CREATE INDEX IF NOT EXISTS idx_rbac_audit_logs_created ON rbac_audit_logs(created_at DESC);

-- 23. rbac_legacy_reconciliations
CREATE TABLE IF NOT EXISTS rbac_legacy_reconciliations (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
  legacy_peran TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING_RECONCILIATION' CHECK (status IN ('PENDING_RECONCILIATION', 'RECONCILED', 'IGNORED')),
  reconciled_role_id TEXT REFERENCES rbac_roles(id) ON DELETE SET NULL,
  reconciled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reconciled_at TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_rbac_reconciliation_student_project_peran
  ON rbac_legacy_reconciliations (student_id, project_id, legacy_peran);
CREATE INDEX IF NOT EXISTS idx_rbac_reconciliations_status ON rbac_legacy_reconciliations(status);

-- 24. wfh_quota_requests (Bonus WFH quota claims from workday overtime & holiday attendance)
CREATE TABLE IF NOT EXISTS wfh_quota_requests (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  attendance_record_id TEXT REFERENCES attendance_records(id) ON DELETE CASCADE,
  claim_type TEXT NOT NULL,
  attendance_date DATE,
  overtime_from DATE,
  overtime_through DATE,
  target_month VARCHAR(7) NOT NULL,
  requested_days INTEGER NOT NULL DEFAULT 1 CHECK (requested_days >= 1),
  total_work_hours NUMERIC(5,2) NOT NULL,
  overtime_hours NUMERIC(12,2) NOT NULL DEFAULT 0,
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
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT wfh_claim_source_check CHECK (
    CASE WHEN claim_type = 'overtime_history' THEN
      attendance_record_id IS NULL AND attendance_date IS NULL
      AND overtime_from IS NOT NULL AND overtime_through IS NOT NULL
      AND overtime_from <= overtime_through
      AND target_month IS NOT NULL AND target_month = to_char(overtime_through, 'YYYY-MM')
    ELSE
      claim_type IN ('overtime','holiday') AND attendance_record_id IS NOT NULL
      AND attendance_date IS NOT NULL AND overtime_from IS NULL AND overtime_through IS NULL
    END
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wfh_quota_requests_active_session
  ON wfh_quota_requests (student_id, attendance_record_id)
  WHERE status IN ('Menunggu', 'Disetujui') AND attendance_record_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_student_month_status
  ON wfh_quota_requests (student_id, target_month, status);
CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_status_created
  ON wfh_quota_requests (status, created_at DESC);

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

-- 25. STAS-RG Event Portal tables
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('Seminar', 'Workshop', 'Open Mind Session', 'Organisasi')),
  speaker TEXT,
  event_date TIMESTAMPTZ,
  location TEXT,
  quota INTEGER NOT NULL DEFAULT 100 CHECK (quota > 0),
  poster_url TEXT,
  cert_template_url TEXT,
  cert_name_pos_y DOUBLE PRECISION NOT NULL DEFAULT 0.54 CHECK (cert_name_pos_y >= 0.3 AND cert_name_pos_y <= 0.7),
  session_qr_token TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('PUBLISHED', 'DRAFT')),
  description TEXT,
  organizer TEXT,
  format TEXT,
  facilities TEXT,
  schedule JSONB NOT NULL DEFAULT '[]'::jsonb,
  signer_name TEXT,
  signer_title TEXT,
  learning_hours TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_events_status_date
  ON events (status, event_date ASC NULLS LAST);

CREATE TABLE IF NOT EXISTS event_registrations (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'REGISTERED' CHECK (status IN ('REGISTERED', 'ATTENDED')),
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  check_in_time TIMESTAMPTZ,
  cert_published BOOLEAN NOT NULL DEFAULT FALSE,
  cert_published_at TIMESTAMPTZ,
  UNIQUE (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_event_registrations_event
  ON event_registrations (event_id, registered_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_registrations_user
  ON event_registrations (user_id, registered_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_registrations_ticket
  ON event_registrations (ticket_code);

CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  certificate_code TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_support_tickets_user_created
  ON support_tickets (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS certificate_reminders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_code TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, ticket_code)
);
CREATE INDEX IF NOT EXISTS idx_certificate_reminders_user
  ON certificate_reminders (user_id);

COMMIT;
