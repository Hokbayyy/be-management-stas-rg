const crypto = require("crypto");
const { pool, query } = require("../db/pool");
const { resolveStudentId, resolveStudentRecord } = require("./studentResolver");

function buildId(prefix) {
  return `${prefix}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

function runQuery(executor, text, params) {
  if (typeof executor === "function") return executor(text, params);
  return executor.query(text, params);
}

function normalizeIsoDate(value, fallback = null) {
  const text = String(value || fallback || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const error = new Error("Format tanggal harus YYYY-MM-DD.");
    error.statusCode = 400;
    throw error;
  }
  return text;
}

function createHttpError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

const SCORING_VERSIONS = {
  PM_V1_7CRITERIA: "PM_V1_7CRITERIA",
  PM_V2_KSA: "PM_V2_KSA",
  PRESENTATION_V1_7CRITERIA: "PRESENTATION_V1_7CRITERIA",
  PRESENTATION_V2_KSA: "PRESENTATION_V2_KSA"
};

const VALID_PERIOD_VERSIONS = {
  PM_EVALUATION: [SCORING_VERSIONS.PM_V1_7CRITERIA, SCORING_VERSIONS.PM_V2_KSA],
  MONTHLY_PRESENTATION: [SCORING_VERSIONS.PRESENTATION_V1_7CRITERIA, SCORING_VERSIONS.PRESENTATION_V2_KSA]
};

const DEFAULT_SCORING_VERSION = {
  PM_EVALUATION: SCORING_VERSIONS.PM_V2_KSA,
  MONTHLY_PRESENTATION: SCORING_VERSIONS.PRESENTATION_V2_KSA
};

const INITIAL_PM_CRITERIA = [
  { key: "quality_of_work", name: "Quality of Work", sort_order: 1, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "responsibility", name: "Responsibility", sort_order: 2, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "technical_skill", name: "Technical Skill", sort_order: 3, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "problem_solving", name: "Problem Solving", sort_order: 4, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "collaboration", name: "Collaboration", sort_order: 5, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "initiative", name: "Initiative", sort_order: 6, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "research_contribution", name: "Research Contribution", sort_order: 7, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 }
];

const INITIAL_PRESENTATION_CRITERIA = [
  { key: "progress_achievement", name: "Progress Achievement", sort_order: 1, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "quality_of_result", name: "Quality of Result", sort_order: 2, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "technical_understanding", name: "Technical Understanding", sort_order: 3, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "problem_solving", name: "Problem Solving", sort_order: 4, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "presentation_delivery", name: "Presentation Delivery", sort_order: 5, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "response_to_questions", name: "Response to Questions", sort_order: 6, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 },
  { key: "next_plan", name: "Next Plan", sort_order: 7, min_score: 1.0, max_score: 10.0, weight: 1.0 / 7.0 }
];

const KSA_PM_CRITERIA = [
  {
    key: "knowledge",
    name: "Knowledge",
    sort_order: 1,
    weight: 1.0 / 3.0,
    min_score: 1.0,
    max_score: 10.0,
    description: "Pemahaman konsep, teknologi, sistem, dan metodologi pekerjaan."
  },
  {
    key: "skill",
    name: "Skill",
    sort_order: 2,
    weight: 1.0 / 3.0,
    min_score: 1.0,
    max_score: 10.0,
    description: "Kemampuan teknis, problem solving, penggunaan tools, serta kualitas pengerjaan."
  },
  {
    key: "application",
    name: "Application",
    sort_order: 3,
    weight: 1.0 / 3.0,
    min_score: 1.0,
    max_score: 10.0,
    description: "Penerapan kemampuan dalam tugas, kualitas deliverable, dan kontribusi nyata terhadap proyek/riset."
  }
];

const KSA_PRESENTATION_CRITERIA = [
  {
    key: "knowledge",
    name: "Knowledge",
    sort_order: 1,
    weight: 1.0 / 3.0,
    min_score: 1.0,
    max_score: 10.0,
    description: "Penguasaan materi, pemahaman teknis, dan alasan keputusan yang dipresentasikan."
  },
  {
    key: "skill",
    name: "Skill",
    sort_order: 2,
    weight: 1.0 / 3.0,
    min_score: 1.0,
    max_score: 10.0,
    description: "Kemampuan demonstrasi, komunikasi teknis, analisis, dan menjawab pertanyaan."
  },
  {
    key: "application",
    name: "Application",
    sort_order: 3,
    weight: 1.0 / 3.0,
    min_score: 1.0,
    max_score: 10.0,
    description: "Bukti implementasi, hasil pekerjaan/riset, serta relevansi solusi yang dipresentasikan."
  }
];

function validateScoreRange(score) {
  if (score === null || score === undefined || score === "") return false;
  const num = Number(score);
  return !isNaN(num) && num >= 1.0 && num <= 10.0;
}

function calculateAverageScore(scores) {
  if (!Array.isArray(scores)) return null;
  const validScores = scores
    .map((s) => (s == null ? null : Number(s)))
    .filter((s) => s !== null && !isNaN(s));
  if (validScores.length === 0) return null;
  const sum = validScores.reduce((acc, curr) => acc + curr, 0);
  return Math.round((sum / validScores.length) * 100) / 100;
}

function formatDateOnly(value) {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return String(value).slice(0, 10);
}

function mapPeriodRow(row) {
  if (!row) return null;
  const startDate = formatDateOnly(row.start_date);
  const endDate = formatDateOnly(row.end_date);
  const evaluationMonth = startDate ? startDate.slice(0, 7) : null;
  const type = row.type === "PM_BIWEEKLY" ? "PM_EVALUATION" : row.type;
  const scoringVersion = row.scoring_version || null;
  return {
    ...row,
    type,
    scoringVersion,
    scoring_version: scoringVersion,
    startDate,
    endDate,
    start_date: startDate,
    end_date: endDate,
    evaluationMonth,
    evaluation_month: evaluationMonth,
    periodType: type,
    period_type: type,
    groupId: row.group_id || null,
    group_id: row.group_id || null,
    groupName: row.group_name || null,
    group_name: row.group_name || null,
    createdBy: row.created_by,
    creatorName: row.creator_name || null,
    openedAt: row.opened_at || null,
    closedAt: row.closed_at || null,
    totalAssignments: row.total_assignments != null ? Number(row.total_assignments) : undefined,
    totalSessions: row.total_sessions != null ? Number(row.total_sessions) : undefined
  };
}

function mapAssignmentRow(row) {
  if (!row) return null;
  return {
    ...row,
    assignmentId: row.id,
    periodId: row.period_id,
    studentId: row.student_id,
    studentName: row.student_name,
    evaluatorId: row.evaluator_id,
    evaluatorName: row.evaluator_name,
    groupId: row.group_id || null,
    groupName: row.group_name || null,
    divisionId: row.division_id || null,
    divisionName: row.division_name || row.group_name || "Tanpa Divisi",
    projectId: row.project_id || null,
    attendanceStatus: row.attendance_status || null,
    submissionId: row.submission_id || null,
    submissionStatus: row.submission_status || row.status || "PENDING",
    overallScore: row.overall_score != null ? Number(row.overall_score) : null,
    submittedAt: row.submitted_at || null
  };
}

function mapScoreItemRow(row) {
  if (!row) return null;
  return {
    ...row,
    criteriaId: row.criteria_id,
    criteriaKey: row.criteria_key,
    criteriaName: row.criteria_name,
    criteriaDescription: row.criteria_description || null,
    score: Number(row.score),
    notes: row.notes || null
  };
}

function mapSubmissionRow(row) {
  if (!row) return null;
  return {
    ...row,
    submissionId: row.id,
    periodId: row.period_id,
    studentId: row.student_id,
    evaluatorId: row.evaluator_id,
    assignmentId: row.assignment_id || null,
    slotId: row.slot_id || null,
    overallScore: row.overall_score != null ? Number(row.overall_score) : null,
    overall_score: row.overall_score != null ? Number(row.overall_score) : null,
    submittedAt: row.submitted_at || null,
    submitted_at: row.submitted_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapPeriodEvaluatorRow(row) {
  if (!row) return null;
  return {
    ...row,
    id: row.id,
    periodId: row.period_id,
    period_id: row.period_id,
    evaluatorId: row.evaluator_id,
    evaluator_id: row.evaluator_id,
    groupId: row.group_id || null,
    group_id: row.group_id || null,
    groupName: row.group_name || null,
    group_name: row.group_name || null,
    attendanceStatus: row.attendance_status,
    attendance_status: row.attendance_status,
    confirmedAt: row.confirmed_at || null,
    confirmed_at: row.confirmed_at || null,
    confirmedBy: row.confirmed_by || null,
    confirmed_by: row.confirmed_by || null,
    confirmedByName: row.confirmed_by_name || null,
    confirmed_by_name: row.confirmed_by_name || null,
    notes: row.notes || null,
    evaluatorName: row.evaluator_name || null,
    evaluator_name: row.evaluator_name || null,
    email: row.email || null,
    userRole: row.user_role || null,
    totalAssignments: row.total_assignments != null ? Number(row.total_assignments) : 0,
    submittedCount: row.submitted_count != null ? Number(row.submitted_count) : 0,
    draftCount: row.draft_count != null ? Number(row.draft_count) : 0,
    pendingCount: row.pending_count != null ? Number(row.pending_count) : 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function checkUserIsPm(userId, periodId = null, executor = query) {
  if (!userId) return false;
  if (periodId) {
    const res = await runQuery(
      executor,
      `SELECT 1 FROM evaluation_assignments WHERE period_id = $1 AND evaluator_id = $2 LIMIT 1`,
      [periodId, userId]
    );
    if (res.rowCount > 0) return true;

    try {
      const peRes = await runQuery(
        executor,
        `SELECT 1 FROM evaluation_period_evaluators WHERE period_id = $1 AND evaluator_id = $2 LIMIT 1`,
        [periodId, userId]
      );
      if (peRes.rowCount > 0) return true;
    } catch (e) {
      // table might not exist yet during migration
    }
  }

  try {
    const grpRes = await runQuery(
      executor,
      `SELECT 1 FROM evaluation_group_evaluators WHERE evaluator_id = $1 AND is_active = TRUE LIMIT 1`,
      [userId]
    );
    if (grpRes.rowCount > 0) return true;
  } catch (e) {
    // ignore
  }

  const divRes = await runQuery(
    executor,
    `SELECT 1 FROM research_divisions WHERE coordinator_id = $1 AND is_active = TRUE LIMIT 1`,
    [userId]
  );
  if (divRes.rowCount > 0) return true;

  const memRes = await runQuery(
    executor,
    `SELECT 1 FROM research_memberships WHERE user_id = $1 AND status = 'Aktif' AND (peran ILIKE '%PM%' OR peran ILIKE '%Project Manager%' OR peran ILIKE '%Koordinator%') LIMIT 1`,
    [userId]
  );
  return memRes.rowCount > 0;
}

// =============================================================================
// ENSURE TABLES & CRITERIA (Idempotent Migration Assurance)
// =============================================================================
let evaluationTablesEnsured = false;

async function ensureEvaluationTables(executor = query) {
  if (evaluationTablesEnsured && (executor === query || executor === pool)) {
    return;
  }

  await runQuery(
    executor,
    `
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'evaluation_periods'::regclass AND conname = 'evaluation_periods_type_check'
      ) THEN
        ALTER TABLE evaluation_periods DROP CONSTRAINT evaluation_periods_type_check;
      END IF;
      UPDATE evaluation_periods SET type = 'PM_EVALUATION' WHERE type = 'PM_BIWEEKLY';
      ALTER TABLE evaluation_periods ADD CONSTRAINT evaluation_periods_type_check
        CHECK (type IN ('PM_EVALUATION', 'MONTHLY_PRESENTATION'));

      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'evaluation_criteria'::regclass AND conname = 'evaluation_criteria_period_type_check'
      ) THEN
        ALTER TABLE evaluation_criteria DROP CONSTRAINT evaluation_criteria_period_type_check;
      END IF;
      UPDATE evaluation_criteria SET period_type = 'PM_EVALUATION' WHERE period_type = 'PM_BIWEEKLY';
      ALTER TABLE evaluation_criteria ADD CONSTRAINT evaluation_criteria_period_type_check
        CHECK (period_type IN ('PM_EVALUATION', 'MONTHLY_PRESENTATION'));
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END $$;

    CREATE TABLE IF NOT EXISTS evaluation_periods (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('PM_EVALUATION', 'MONTHLY_PRESENTATION')),
      status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'OPEN', 'CLOSED')),
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      description TEXT,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      opened_at TIMESTAMPTZ,
      closed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS evaluation_criteria (
      id TEXT PRIMARY KEY,
      period_type TEXT NOT NULL CHECK (period_type IN ('PM_EVALUATION', 'MONTHLY_PRESENTATION')),
      scoring_version TEXT,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      min_score NUMERIC(4, 2) NOT NULL DEFAULT 1.0,
      max_score NUMERIC(4, 2) NOT NULL DEFAULT 10.0,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- Ensure scoring_version and weight exist before executing INSERT INTO evaluation_criteria
    ALTER TABLE evaluation_periods
      ADD COLUMN IF NOT EXISTS scoring_version TEXT;

    UPDATE evaluation_periods
    SET scoring_version = 'PM_V1_7CRITERIA'
    WHERE (type = 'PM_EVALUATION' OR type = 'PM_BIWEEKLY') AND scoring_version IS NULL;

    UPDATE evaluation_periods
    SET scoring_version = 'PRESENTATION_V1_7CRITERIA'
    WHERE type = 'MONTHLY_PRESENTATION' AND scoring_version IS NULL;

    ALTER TABLE evaluation_criteria
      ADD COLUMN IF NOT EXISTS scoring_version TEXT,
      ADD COLUMN IF NOT EXISTS weight DOUBLE PRECISION NOT NULL DEFAULT 1.0;

    UPDATE evaluation_criteria
    SET scoring_version = 'PM_V1_7CRITERIA', weight = 1.0 / 7.0
    WHERE (period_type = 'PM_EVALUATION' OR period_type = 'PM_BIWEEKLY') AND (scoring_version IS NULL OR scoring_version = 'PM_V1_7CRITERIA');

    UPDATE evaluation_criteria
    SET scoring_version = 'PRESENTATION_V1_7CRITERIA', weight = 1.0 / 7.0
    WHERE period_type = 'MONTHLY_PRESENTATION' AND (scoring_version IS NULL OR scoring_version = 'PRESENTATION_V1_7CRITERIA');

    ALTER TABLE evaluation_criteria DROP CONSTRAINT IF EXISTS evaluation_criteria_period_type_key_key;

    DO $safe_constraints$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'evaluation_periods'::regclass AND conname = 'chk_evaluation_periods_scoring_version'
      ) THEN
        ALTER TABLE evaluation_periods ADD CONSTRAINT chk_evaluation_periods_scoring_version
          CHECK (scoring_version IN ('PM_V1_7CRITERIA', 'PM_V2_KSA', 'PRESENTATION_V1_7CRITERIA', 'PRESENTATION_V2_KSA'));
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'evaluation_criteria'::regclass AND conname = 'chk_evaluation_criteria_scoring_version'
      ) THEN
        ALTER TABLE evaluation_criteria ADD CONSTRAINT chk_evaluation_criteria_scoring_version
          CHECK (scoring_version IN ('PM_V1_7CRITERIA', 'PM_V2_KSA', 'PRESENTATION_V1_7CRITERIA', 'PRESENTATION_V2_KSA'));
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'evaluation_criteria'::regclass AND conname = 'uq_evaluation_criteria_version_key'
      ) THEN
        ALTER TABLE evaluation_criteria ADD CONSTRAINT uq_evaluation_criteria_version_key
          UNIQUE (scoring_version, key);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END $safe_constraints$;

    INSERT INTO evaluation_criteria (id, period_type, scoring_version, key, name, description, weight, sort_order, min_score, max_score, is_active)
    VALUES
      ('CRT-PM-01', 'PM_EVALUATION', 'PM_V1_7CRITERIA', 'quality_of_work', 'Quality of Work', NULL, 1.0/7.0, 1, 1.0, 10.0, TRUE),
      ('CRT-PM-02', 'PM_EVALUATION', 'PM_V1_7CRITERIA', 'responsibility', 'Responsibility', NULL, 1.0/7.0, 2, 1.0, 10.0, TRUE),
      ('CRT-PM-03', 'PM_EVALUATION', 'PM_V1_7CRITERIA', 'technical_skill', 'Technical Skill', NULL, 1.0/7.0, 3, 1.0, 10.0, TRUE),
      ('CRT-PM-04', 'PM_EVALUATION', 'PM_V1_7CRITERIA', 'problem_solving', 'Problem Solving', NULL, 1.0/7.0, 4, 1.0, 10.0, TRUE),
      ('CRT-PM-05', 'PM_EVALUATION', 'PM_V1_7CRITERIA', 'collaboration', 'Collaboration', NULL, 1.0/7.0, 5, 1.0, 10.0, TRUE),
      ('CRT-PM-06', 'PM_EVALUATION', 'PM_V1_7CRITERIA', 'initiative', 'Initiative', NULL, 1.0/7.0, 6, 1.0, 10.0, TRUE),
      ('CRT-PM-07', 'PM_EVALUATION', 'PM_V1_7CRITERIA', 'research_contribution', 'Research Contribution', NULL, 1.0/7.0, 7, 1.0, 10.0, TRUE),

      ('CRT-PR-01', 'MONTHLY_PRESENTATION', 'PRESENTATION_V1_7CRITERIA', 'progress_achievement', 'Progress Achievement', NULL, 1.0/7.0, 1, 1.0, 10.0, TRUE),
      ('CRT-PR-02', 'MONTHLY_PRESENTATION', 'PRESENTATION_V1_7CRITERIA', 'quality_of_result', 'Quality of Result', NULL, 1.0/7.0, 2, 1.0, 10.0, TRUE),
      ('CRT-PR-03', 'MONTHLY_PRESENTATION', 'PRESENTATION_V1_7CRITERIA', 'technical_understanding', 'Technical Understanding', NULL, 1.0/7.0, 3, 1.0, 10.0, TRUE),
      ('CRT-PR-04', 'MONTHLY_PRESENTATION', 'PRESENTATION_V1_7CRITERIA', 'problem_solving', 'Problem Solving', NULL, 1.0/7.0, 4, 1.0, 10.0, TRUE),
      ('CRT-PR-05', 'MONTHLY_PRESENTATION', 'PRESENTATION_V1_7CRITERIA', 'presentation_delivery', 'Presentation Delivery', NULL, 1.0/7.0, 5, 1.0, 10.0, TRUE),
      ('CRT-PR-06', 'MONTHLY_PRESENTATION', 'PRESENTATION_V1_7CRITERIA', 'response_to_questions', 'Response to Questions', NULL, 1.0/7.0, 6, 1.0, 10.0, TRUE),
      ('CRT-PR-07', 'MONTHLY_PRESENTATION', 'PRESENTATION_V1_7CRITERIA', 'next_plan', 'Next Plan', NULL, 1.0/7.0, 7, 1.0, 10.0, TRUE),

      ('CRT-PM-V2-01', 'PM_EVALUATION', 'PM_V2_KSA', 'knowledge', 'Knowledge', 'Pemahaman konsep, teknologi, sistem, dan metodologi pekerjaan.', 1.0/3.0, 1, 1.0, 10.0, TRUE),
      ('CRT-PM-V2-02', 'PM_EVALUATION', 'PM_V2_KSA', 'skill', 'Skill', 'Kemampuan teknis, problem solving, penggunaan tools, serta kualitas pengerjaan.', 1.0/3.0, 2, 1.0, 10.0, TRUE),
      ('CRT-PM-V2-03', 'PM_EVALUATION', 'PM_V2_KSA', 'application', 'Application', 'Penerapan kemampuan dalam tugas, kualitas deliverable, dan kontribusi nyata terhadap proyek/riset.', 1.0/3.0, 3, 1.0, 10.0, TRUE),

      ('CRT-PR-V2-01', 'MONTHLY_PRESENTATION', 'PRESENTATION_V2_KSA', 'knowledge', 'Knowledge', 'Penguasaan materi, pemahaman teknis, dan alasan keputusan yang dipresentasikan.', 1.0/3.0, 1, 1.0, 10.0, TRUE),
      ('CRT-PR-V2-02', 'MONTHLY_PRESENTATION', 'PRESENTATION_V2_KSA', 'skill', 'Skill', 'Kemampuan demonstrasi, komunikasi teknis, analisis, dan menjawab pertanyaan.', 1.0/3.0, 2, 1.0, 10.0, TRUE),
      ('CRT-PR-V2-03', 'MONTHLY_PRESENTATION', 'PRESENTATION_V2_KSA', 'application', 'Application', 'Bukti implementasi, hasil pekerjaan/riset, serta relevansi solusi yang dipresentasikan.', 1.0/3.0, 3, 1.0, 10.0, TRUE)
    ON CONFLICT (id) DO UPDATE SET
      period_type = EXCLUDED.period_type,
      scoring_version = EXCLUDED.scoring_version,
      key = EXCLUDED.key,
      name = EXCLUDED.name,
      description = EXCLUDED.description,
      weight = EXCLUDED.weight,
      sort_order = EXCLUDED.sort_order,
      min_score = EXCLUDED.min_score,
      max_score = EXCLUDED.max_score,
      is_active = EXCLUDED.is_active;

    CREATE TABLE IF NOT EXISTS evaluation_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    INSERT INTO evaluation_groups (id, name, description, is_active)
    VALUES ('EVAL-GRP-SOFTWARE', 'Software', 'Kelompok penilaian mahasiswa software engineering lintas proyek', TRUE)
    ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS evaluation_group_role_mappings (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES evaluation_groups(id) ON DELETE CASCADE,
      role_pattern TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (group_id, role_pattern)
    );

    INSERT INTO evaluation_group_role_mappings (id, group_id, role_pattern, is_active)
    VALUES
      ('EVAL-MAP-FE', 'EVAL-GRP-SOFTWARE', '%Frontend%', TRUE),
      ('EVAL-MAP-BE', 'EVAL-GRP-SOFTWARE', '%Backend%', TRUE),
      ('EVAL-MAP-FS', 'EVAL-GRP-SOFTWARE', '%Fullstack%', TRUE),
      ('EVAL-MAP-SW', 'EVAL-GRP-SOFTWARE', '%Software%', TRUE),
      ('EVAL-MAP-WEB', 'EVAL-GRP-SOFTWARE', '%Web%', TRUE),
      ('EVAL-MAP-MOB', 'EVAL-GRP-SOFTWARE', '%Mobile%', TRUE)
    ON CONFLICT (group_id, role_pattern) DO NOTHING;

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

    ALTER TABLE evaluation_assignments
      ADD COLUMN IF NOT EXISTS group_id TEXT REFERENCES evaluation_groups(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS group_name TEXT;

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

    ALTER TABLE research_divisions
      ADD COLUMN IF NOT EXISTS coordinator_id TEXT REFERENCES users(id) ON DELETE SET NULL;

    ALTER TABLE research_memberships
      ADD COLUMN IF NOT EXISTS division_id TEXT REFERENCES research_divisions(id) ON DELETE SET NULL;

    ALTER TABLE evaluation_periods
      ADD COLUMN IF NOT EXISTS group_id TEXT REFERENCES evaluation_groups(id) ON DELETE SET NULL;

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
    `
  );
  evaluationTablesEnsured = true;
}

// =============================================================================
// EVALUATION GROUPS & ROLE/STUDENT MAPPINGS
// =============================================================================

async function listEvaluationGroups({ isActive = null } = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const params = [];
  let where = "";
  if (isActive !== null && isActive !== undefined) {
    params.push(Boolean(isActive));
    where = `WHERE eg.is_active = $1`;
  }
  const result = await runQuery(
    executor,
    `
    SELECT eg.*,
           (SELECT COUNT(*)::int FROM evaluation_group_role_mappings egrm WHERE egrm.group_id = eg.id AND egrm.is_active = TRUE) AS active_role_mappings_count,
           (SELECT COUNT(*)::int FROM evaluation_group_students egs WHERE egs.group_id = eg.id) AS manual_students_count,
           (SELECT COUNT(*)::int FROM evaluation_group_evaluators ege WHERE ege.group_id = eg.id AND ege.is_active = TRUE) AS evaluators_count
    FROM evaluation_groups eg
    ${where}
    ORDER BY eg.name ASC
    `,
    params
  );
  return result.rows;
}

async function getEvaluationGroupById(groupId, executor = query) {
  await ensureEvaluationTables(executor);
  const groupRes = await runQuery(
    executor,
    `
    SELECT eg.*,
           (SELECT COUNT(*)::int FROM evaluation_group_role_mappings egrm WHERE egrm.group_id = eg.id AND egrm.is_active = TRUE) AS active_role_mappings_count,
           (SELECT COUNT(*)::int FROM evaluation_group_students egs WHERE egs.group_id = eg.id) AS manual_students_count,
           (SELECT COUNT(*)::int FROM evaluation_group_evaluators ege WHERE ege.group_id = eg.id AND ege.is_active = TRUE) AS evaluators_count
    FROM evaluation_groups eg
    WHERE eg.id = $1
    LIMIT 1
    `,
    [groupId]
  );
  if (groupRes.rowCount === 0) return null;
  const group = groupRes.rows[0];

  const roleMappings = await runQuery(
    executor,
    `SELECT * FROM evaluation_group_role_mappings WHERE group_id = $1 ORDER BY created_at ASC`,
    [groupId]
  );
  group.roleMappings = roleMappings.rows;

  const manualStudents = await runQuery(
    executor,
    `
    SELECT egs.*, s.nim, u.name AS student_name, u.initials AS student_initials, u.photo_url AS student_photo_url
    FROM evaluation_group_students egs
    JOIN students s ON s.id = egs.student_id
    JOIN users u ON u.id = s.user_id
    WHERE egs.group_id = $1
    ORDER BY u.name ASC
    `,
    [groupId]
  );
  group.manualStudents = manualStudents.rows;

  const evaluators = await runQuery(
    executor,
    `
    SELECT ege.*, u.name AS evaluator_name, u.initials AS evaluator_initials, u.photo_url AS evaluator_photo_url, u.email, u.role AS user_role
    FROM evaluation_group_evaluators ege
    JOIN users u ON u.id = ege.evaluator_id
    WHERE ege.group_id = $1
    ORDER BY u.name ASC
    `,
    [groupId]
  );
  group.evaluators = evaluators.rows;

  return group;
}

async function createEvaluationGroup(payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const name = String(payload.name || "").trim();
  if (!name) throw createHttpError("Nama kelompok evaluasi wajib diisi.", 400);
  const description = payload.description ? String(payload.description).trim() : null;
  const id = payload.id ? String(payload.id).trim() : buildId("EVAL-GRP");

  const res = await runQuery(
    executor,
    `
    INSERT INTO evaluation_groups (id, name, description, is_active)
    VALUES ($1, $2, $3, TRUE)
    RETURNING *
    `,
    [id, name, description]
  );
  return res.rows[0];
}

async function updateEvaluationGroup(groupId, payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const group = await getEvaluationGroupById(groupId, executor);
  if (!group) throw createHttpError("Kelompok evaluasi tidak ditemukan.", 404);

  const name = payload.name !== undefined ? String(payload.name).trim() : group.name;
  if (!name) throw createHttpError("Nama kelompok evaluasi tidak boleh kosong.", 400);
  const description = payload.description !== undefined ? (payload.description ? String(payload.description).trim() : null) : group.description;
  const isActive = payload.isActive !== undefined ? Boolean(payload.isActive) : (payload.is_active !== undefined ? Boolean(payload.is_active) : group.is_active);

  const res = await runQuery(
    executor,
    `
    UPDATE evaluation_groups
    SET name = $2, description = $3, is_active = $4, updated_at = NOW()
    WHERE id = $1
    RETURNING *
    `,
    [groupId, name, description, isActive]
  );
  return res.rows[0];
}

async function addEvaluationGroupRole(groupId, rolePattern, executor = query) {
  await ensureEvaluationTables(executor);
  const pattern = String(rolePattern || "").trim();
  if (!pattern) throw createHttpError("rolePattern wajib diisi.", 400);
  const id = buildId("EVAL-MAP");
  const res = await runQuery(
    executor,
    `
    INSERT INTO evaluation_group_role_mappings (id, group_id, role_pattern, is_active)
    VALUES ($1, $2, $3, TRUE)
    ON CONFLICT (group_id, role_pattern) DO UPDATE SET is_active = TRUE
    RETURNING *
    `,
    [id, groupId, pattern]
  );
  return res.rows[0];
}

async function removeEvaluationGroupRole(mappingId, executor = query) {
  await ensureEvaluationTables(executor);
  const res = await runQuery(executor, "DELETE FROM evaluation_group_role_mappings WHERE id = $1 RETURNING *", [mappingId]);
  if (res.rowCount === 0) throw createHttpError("Mapping role tidak ditemukan.", 404);
  return { id: mappingId, message: "Mapping role berhasil dihapus." };
}

async function addEvaluationGroupStudent(groupId, studentIdOrUserId, notes = null, executor = query) {
  await ensureEvaluationTables(executor);
  const resolvedStdId = await resolveStudentId(studentIdOrUserId);
  if (!resolvedStdId) throw createHttpError("Mahasiswa tidak ditemukan.", 404);

  const id = buildId("EVAL-GST");
  const res = await runQuery(
    executor,
    `
    INSERT INTO evaluation_group_students (id, group_id, student_id, notes)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (group_id, student_id) DO UPDATE SET notes = EXCLUDED.notes
    RETURNING *
    `,
    [id, groupId, resolvedStdId, notes ? String(notes).trim() : null]
  );
  return res.rows[0];
}

async function removeEvaluationGroupStudent(groupId, studentIdOrUserId, executor = query) {
  await ensureEvaluationTables(executor);
  const resolvedStdId = await resolveStudentId(studentIdOrUserId);
  if (!resolvedStdId) throw createHttpError("Mahasiswa tidak ditemukan.", 404);

  const res = await runQuery(
    executor,
    "DELETE FROM evaluation_group_students WHERE group_id = $1 AND student_id = $2 RETURNING *",
    [groupId, resolvedStdId]
  );
  if (res.rowCount === 0) throw createHttpError("Mahasiswa tidak terdaftar pada kelompok ini.", 404);
  return { groupId, studentId: resolvedStdId, message: "Mahasiswa berhasil dihapus dari kelompok." };
}

async function listGroupEvaluators(groupId, executor = query) {
  await ensureEvaluationTables(executor);
  const res = await runQuery(
    executor,
    `
    SELECT ege.*, u.name AS evaluator_name, u.initials AS evaluator_initials, u.photo_url AS evaluator_photo_url, u.email, u.role AS user_role
    FROM evaluation_group_evaluators ege
    JOIN users u ON u.id = ege.evaluator_id
    WHERE ege.group_id = $1
    ORDER BY u.name ASC
    `,
    [groupId]
  );
  return res.rows;
}

async function addGroupEvaluator(groupId, evaluatorId, executor = query) {
  await ensureEvaluationTables(executor);
  const evId = String(evaluatorId || "").trim();
  if (!evId) throw createHttpError("evaluatorId wajib diisi.", 400);

  const id = buildId("EVAL-GEV");
  const res = await runQuery(
    executor,
    `
    INSERT INTO evaluation_group_evaluators (id, group_id, evaluator_id, is_active)
    VALUES ($1, $2, $3, TRUE)
    ON CONFLICT (group_id, evaluator_id) DO UPDATE SET is_active = TRUE
    RETURNING *
    `,
    [id, groupId, evId]
  );
  return res.rows[0];
}

async function removeGroupEvaluator(groupId, evaluatorId, executor = query) {
  await ensureEvaluationTables(executor);
  const res = await runQuery(
    executor,
    "DELETE FROM evaluation_group_evaluators WHERE group_id = $1 AND evaluator_id = $2 RETURNING *",
    [groupId, evaluatorId]
  );
  if (res.rowCount === 0) throw createHttpError("Evaluator tidak ditemukan pada kelompok ini.", 404);
  return { groupId, evaluatorId, message: "Evaluator berhasil dihapus dari kelompok." };
}

async function getEligibleGroupStudents(groupId = null, executor = query) {
  await ensureEvaluationTables(executor);
  const params = [];
  let groupFilter = "";
  if (groupId) {
    params.push(groupId);
    groupFilter = `WHERE eg.id = $1`;
  } else {
    groupFilter = `WHERE eg.is_active = TRUE`;
  }

  const queryText = `
    WITH group_info AS (
      SELECT eg.id AS group_id, eg.name AS group_name
      FROM evaluation_groups eg
      ${groupFilter}
    ),
    role_matched_candidates AS (
      SELECT DISTINCT ON (s.id, gi.group_id)
        s.id AS student_id,
        s.user_id,
        u.name AS student_name,
        s.nim,
        gi.group_id,
        gi.group_name,
        'ROLE_PATTERN' AS match_source,
        rm.peran AS matched_role,
        rm.project_id
      FROM students s
      JOIN users u ON u.id = s.user_id
      JOIN research_memberships rm ON rm.user_id = u.id AND rm.member_type = 'Mahasiswa' AND rm.status = 'Aktif'
      JOIN group_info gi ON TRUE
      JOIN evaluation_group_role_mappings egrm ON egrm.group_id = gi.group_id AND egrm.is_active = TRUE
      WHERE s.status = 'Aktif'
        AND s.status NOT IN ('Alumni', 'Lulus', 'Mengundurkan Diri')
        AND rm.peran IS NOT NULL
        AND rm.peran ILIKE egrm.role_pattern
      ORDER BY s.id, gi.group_id, rm.id ASC
    ),
    manual_candidates AS (
      SELECT DISTINCT ON (s.id, gi.group_id)
        s.id AS student_id,
        s.user_id,
        u.name AS student_name,
        s.nim,
        gi.group_id,
        gi.group_name,
        'MANUAL_ASSIGNMENT' AS match_source,
        egs.notes AS matched_role,
        (
          SELECT rm.project_id
          FROM research_memberships rm
          WHERE rm.user_id = s.user_id AND rm.status = 'Aktif'
          LIMIT 1
        ) AS project_id
      FROM students s
      JOIN users u ON u.id = s.user_id
      JOIN evaluation_group_students egs ON egs.student_id = s.id
      JOIN group_info gi ON gi.group_id = egs.group_id
      WHERE s.status = 'Aktif'
        AND s.status NOT IN ('Alumni', 'Lulus', 'Mengundurkan Diri')
        AND EXISTS (
          SELECT 1 FROM research_memberships rm
          WHERE rm.user_id = u.id AND rm.member_type = 'Mahasiswa' AND rm.status = 'Aktif'
        )
      ORDER BY s.id, gi.group_id ASC
    ),
    all_candidates AS (
      SELECT * FROM manual_candidates
      UNION
      SELECT * FROM role_matched_candidates
    )
    SELECT DISTINCT ON (student_id)
      student_id, user_id, student_name, nim, group_id, group_name, match_source, matched_role, project_id
    FROM all_candidates
    ORDER BY student_id, match_source DESC
  `;

  const res = await runQuery(executor, queryText, params);
  return res.rows;
}

// =============================================================================
// PERIOD EVALUATORS & ATTENDANCE
// =============================================================================

async function listPeriodEvaluators(periodId, executor = query) {
  await ensureEvaluationTables(executor);
  const res = await runQuery(
    executor,
    `
    SELECT epe.*,
           u.name AS evaluator_name, u.email, u.role AS user_role,
           u_conf.name AS confirmed_by_name,
           eg.name AS group_name,
           (
             SELECT COUNT(*)::int
             FROM evaluation_assignments ea
             WHERE ea.period_id = epe.period_id AND ea.evaluator_id = epe.evaluator_id
           ) AS total_assignments,
           (
             SELECT COUNT(*)::int
             FROM evaluation_assignments ea
             WHERE ea.period_id = epe.period_id AND ea.evaluator_id = epe.evaluator_id AND ea.status = 'SUBMITTED'
           ) AS submitted_count,
           (
             SELECT COUNT(*)::int
             FROM evaluation_assignments ea
             WHERE ea.period_id = epe.period_id AND ea.evaluator_id = epe.evaluator_id AND ea.status = 'DRAFT'
           ) AS draft_count,
           (
             SELECT COUNT(*)::int
             FROM evaluation_assignments ea
             WHERE ea.period_id = epe.period_id AND ea.evaluator_id = epe.evaluator_id AND ea.status = 'PENDING'
           ) AS pending_count
    FROM evaluation_period_evaluators epe
    JOIN users u ON u.id = epe.evaluator_id
    LEFT JOIN users u_conf ON u_conf.id = epe.confirmed_by
    LEFT JOIN evaluation_groups eg ON eg.id = epe.group_id
    WHERE epe.period_id = $1
    ORDER BY u.name ASC
    `,
    [periodId]
  );
  return res.rows.map(mapPeriodEvaluatorRow);
}

async function addPeriodEvaluator(periodId, evaluatorId, groupId = null, executor = query) {
  await ensureEvaluationTables(executor);
  const evId = String(evaluatorId || "").trim();
  if (!evId) throw createHttpError("evaluatorId wajib diisi.", 400);

  const id = buildId("EVA-PEV");
  const res = await runQuery(
    executor,
    `
    INSERT INTO evaluation_period_evaluators (id, period_id, evaluator_id, group_id, attendance_status)
    VALUES ($1, $2, $3, $4, 'PENDING')
    ON CONFLICT (period_id, evaluator_id) DO UPDATE SET group_id = COALESCE(EXCLUDED.group_id, evaluation_period_evaluators.group_id)
    RETURNING *
    `,
    [id, periodId, evId, groupId || null]
  );
  return mapPeriodEvaluatorRow(res.rows[0]);
}

async function updatePeriodEvaluatorAttendance(periodId, evaluatorId, payload = {}, confirmedBy = null, executor = pool) {
  await ensureEvaluationTables(executor);
  const client = typeof executor.connect === "function" ? await executor.connect() : executor;
  const ownsTransaction = typeof executor.connect === "function";

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const periodRes = await client.query("SELECT * FROM evaluation_periods WHERE id = $1 FOR UPDATE", [periodId]);
    if (periodRes.rowCount === 0) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
    const period = periodRes.rows[0];
    if (period.status === "CLOSED") {
      throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
    }

    const attendanceStatus = String(payload.attendanceStatus || payload.attendance_status || "").trim().toUpperCase();
    if (!["PENDING", "PRESENT", "ABSENT"].includes(attendanceStatus)) {
      throw createHttpError("Status kehadiran harus salah satu dari: PENDING, PRESENT, ABSENT.", 400);
    }

    // Check existing period evaluator
    const peRes = await client.query(
      "SELECT * FROM evaluation_period_evaluators WHERE period_id = $1 AND evaluator_id = $2 FOR UPDATE",
      [periodId, evaluatorId]
    );
    if (peRes.rowCount === 0) {
      throw createHttpError("Evaluator tidak terdaftar pada periode ini.", 404);
    }
    const currentEvaluator = peRes.rows[0];

    // If changing to ABSENT, check if evaluator already has draft or submitted evaluations
    if (attendanceStatus === "ABSENT" && currentEvaluator.attendance_status !== "ABSENT") {
      const subRes = await client.query(
        `SELECT COUNT(*)::int AS count
         FROM evaluation_submissions es
         JOIN evaluation_assignments ea ON ea.id = es.assignment_id
         WHERE ea.period_id = $1 AND ea.evaluator_id = $2 AND es.status IN ('DRAFT', 'SUBMITTED')`,
        [periodId, evaluatorId]
      );
      const subCount = subRes.rows[0].count;
      if (subCount > 0) {
        const force = Boolean(payload.force || payload.correctionConfirmed);
        const correctionReason = String(payload.correctionReason || payload.correction_reason || "").trim();
        if (!force || !correctionReason) {
          throw createHttpError(
            "Evaluator sudah memiliki submission penilaian. Perubahan menjadi ABSENT dilarang kecuali menyertakan correctionReason dan konfirmasi force: true.",
            422
          );
        }
      }
    }

    const notes = payload.notes || payload.correctionReason || currentEvaluator.notes;
    const updateRes = await client.query(
      `UPDATE evaluation_period_evaluators
       SET attendance_status = $3,
           confirmed_by = $4,
           confirmed_at = NOW(),
           notes = $5,
           updated_at = NOW()
       WHERE period_id = $1 AND evaluator_id = $2
       RETURNING *`,
      [periodId, evaluatorId, attendanceStatus, confirmedBy, notes]
    );

    if (ownsTransaction) await client.query("COMMIT");
    return mapPeriodEvaluatorRow(updateRes.rows[0]);
  } catch (err) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    if (ownsTransaction) client.release();
  }
}

async function removePeriodEvaluator(periodId, evaluatorId, executor = pool) {
  await ensureEvaluationTables(executor);
  const client = typeof executor.connect === "function" ? await executor.connect() : executor;
  const ownsTransaction = typeof executor.connect === "function";

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const periodRes = await client.query("SELECT * FROM evaluation_periods WHERE id = $1 FOR UPDATE", [periodId]);
    if (periodRes.rowCount === 0) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
    if (periodRes.rows[0].status === "CLOSED") {
      throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
    }

    const subRes = await client.query(
      `SELECT COUNT(*)::int AS count
       FROM evaluation_submissions es
       JOIN evaluation_assignments ea ON ea.id = es.assignment_id
       WHERE ea.period_id = $1 AND ea.evaluator_id = $2`,
      [periodId, evaluatorId]
    );
    if (subRes.rows[0].count > 0) {
      throw createHttpError("Evaluator sudah memiliki data penilaian dan tidak dapat dihapus dari periode.", 422);
    }

    await client.query("DELETE FROM evaluation_assignments WHERE period_id = $1 AND evaluator_id = $2", [periodId, evaluatorId]);
    await client.query("DELETE FROM evaluation_period_evaluators WHERE period_id = $1 AND evaluator_id = $2", [periodId, evaluatorId]);

    if (ownsTransaction) await client.query("COMMIT");
    return { periodId, evaluatorId, message: "Evaluator berhasil dihapus dari periode." };
  } catch (err) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    if (ownsTransaction) client.release();
  }
}

// =============================================================================
// PREVIEW & SYNC ASSIGNMENTS
// =============================================================================

async function generatePmAssignmentsForPeriod(periodId, executor = pool) {
  const periodRes = await runQuery(executor, "SELECT * FROM evaluation_periods WHERE id = $1", [periodId]);
  if (periodRes.rowCount === 0) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
  const period = periodRes.rows[0];

  const activeGroups = (await runQuery(executor, "SELECT * FROM evaluation_groups WHERE is_active = TRUE ORDER BY name ASC")).rows;
  let syncedCount = 0;

  // Explicitly scope groups for this period
  let scopedGroups = [];
  if (period.group_id) {
    scopedGroups = activeGroups.filter((g) => g.id === period.group_id);
  } else {
    const peGroups = await runQuery(
      executor,
      "SELECT DISTINCT group_id FROM evaluation_period_evaluators WHERE period_id = $1 AND group_id IS NOT NULL",
      [periodId]
    );
    if (peGroups.rowCount > 0) {
      const gIdSet = new Set(peGroups.rows.map((r) => r.group_id));
      scopedGroups = activeGroups.filter((g) => gIdSet.has(g.id));
    } else {
      const titleMatch = activeGroups.filter((g) => period.title && period.title.toLowerCase().includes(g.name.toLowerCase()));
      if (titleMatch.length > 0) {
        scopedGroups = titleMatch;
      } else {
        const groupsWithEvals = [];
        for (const g of activeGroups) {
          const geCount = await runQuery(
            executor,
            "SELECT 1 FROM evaluation_group_evaluators WHERE group_id = $1 AND is_active = TRUE LIMIT 1",
            [g.id]
          );
          if (geCount.rowCount > 0) {
            groupsWithEvals.push(g);
          }
        }
        if (groupsWithEvals.length > 0) {
          scopedGroups = groupsWithEvals;
        }
      }
    }
  }

  for (const group of scopedGroups) {
    // 1. Get evaluators for this group in this period
    let periodEvals = (await runQuery(
      executor,
      "SELECT epe.*, u.name AS evaluator_name FROM evaluation_period_evaluators epe JOIN users u ON u.id = epe.evaluator_id WHERE epe.period_id = $1 AND (epe.group_id = $2 OR epe.group_id IS NULL)",
      [periodId, group.id]
    )).rows;

    if (periodEvals.length === 0) {
      const groupEvals = (await runQuery(
        executor,
        "SELECT ege.*, u.name AS evaluator_name FROM evaluation_group_evaluators ege JOIN users u ON u.id = ege.evaluator_id WHERE ege.group_id = $1 AND ege.is_active = TRUE",
        [group.id]
      )).rows;

      for (const ge of groupEvals) {
        const peId = buildId("EVA-PEV");
        await runQuery(
          executor,
          `INSERT INTO evaluation_period_evaluators (id, period_id, evaluator_id, group_id, attendance_status)
           VALUES ($1, $2, $3, $4, 'PENDING')
           ON CONFLICT (period_id, evaluator_id) DO NOTHING`,
          [peId, periodId, ge.evaluator_id, group.id]
        );
      }

      periodEvals = (await runQuery(
        executor,
        "SELECT epe.*, u.name AS evaluator_name FROM evaluation_period_evaluators epe JOIN users u ON u.id = epe.evaluator_id WHERE epe.period_id = $1 AND (epe.group_id = $2 OR epe.group_id IS NULL)",
        [periodId, group.id]
      )).rows;
    }

    if (periodEvals.length === 0) continue;

    // 2. Get eligible students for group
    const students = await getEligibleGroupStudents(group.id, executor);

    // 3. For each student and each evaluator, create assignment
    for (const student of students) {
      for (const ev of periodEvals) {
        const asnId = buildId("EVA-ASN");
        const insRes = await runQuery(
          executor,
          `INSERT INTO evaluation_assignments (
             id, period_id, student_id, evaluator_id, group_id, group_name, division_name, project_id, status
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING')
           ON CONFLICT (period_id, student_id, evaluator_id) DO NOTHING
           RETURNING id`,
          [asnId, periodId, student.student_id, ev.evaluator_id, group.id, group.name, group.name, student.project_id || null]
        );
        if (insRes.rowCount > 0) syncedCount++;
      }
    }
  }

  // Additive support for legacy research division coordinators (only if no evaluation group was scoped)
  if (scopedGroups.length === 0) {
    const legacyCoordinators = await runQuery(
      executor,
      `
      SELECT s.id AS student_id, s.user_id, u.name AS student_name, s.nim,
             rm.project_id, rp.title AS project_title,
             COALESCE(rm.division_id, rd.id) AS division_id,
             rd.name AS division_name,
             COALESCE(rd.coordinator_id, (
               SELECT pm_m.user_id
               FROM research_memberships pm_m
               WHERE pm_m.project_id = rm.project_id
                 AND (pm_m.peran ILIKE '%PM%' OR pm_m.peran ILIKE '%Project Manager%' OR pm_m.peran ILIKE '%Koordinator%')
                 AND pm_m.status = 'Aktif'
               LIMIT 1
             )) AS coordinator_id
      FROM students s
      JOIN users u ON u.id = s.user_id
      JOIN research_memberships rm ON rm.user_id = u.id AND rm.member_type = 'Mahasiswa' AND rm.status = 'Aktif'
      JOIN research_projects rp ON rp.id = rm.project_id
      LEFT JOIN research_divisions rd ON (
        (rm.division_id IS NOT NULL AND rd.id = rm.division_id)
        OR (rm.division_id IS NULL AND rd.project_id = rm.project_id AND rd.is_active = TRUE)
      )
      WHERE s.status = 'Aktif'
        AND s.status NOT IN ('Alumni', 'Lulus', 'Mengundurkan Diri')
      ORDER BY s.id, rd.sort_order ASC
      `
    );

    const seenLegacy = new Set();
    for (const row of legacyCoordinators.rows) {
      if (!row.coordinator_id) continue;
      const key = `${periodId}:${row.student_id}:${row.coordinator_id}`;
      if (seenLegacy.has(key)) continue;
      seenLegacy.add(key);

      const peId = buildId("EVA-PEV");
      await runQuery(
        executor,
        `INSERT INTO evaluation_period_evaluators (id, period_id, evaluator_id, attendance_status)
         VALUES ($1, $2, $3, 'PENDING')
         ON CONFLICT (period_id, evaluator_id) DO NOTHING`,
        [peId, periodId, row.coordinator_id]
      );

      const asnId = buildId("EVA-ASN");
      const insRes = await runQuery(
        executor,
        `INSERT INTO evaluation_assignments (
           id, period_id, student_id, evaluator_id, division_id, division_name, project_id, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING')
         ON CONFLICT (period_id, student_id, evaluator_id) DO NOTHING
         RETURNING id`,
        [asnId, periodId, row.student_id, row.coordinator_id, row.division_id || null, row.division_name || null, row.project_id || null]
      );
      if (insRes.rowCount > 0) syncedCount++;
    }
  }

  const totalAssignmentsRes = await runQuery(
    executor,
    "SELECT COUNT(*)::int AS count, COUNT(DISTINCT student_id)::int AS unique_students FROM evaluation_assignments WHERE period_id = $1",
    [periodId]
  );

  return {
    syncedCount,
    totalAssignments: totalAssignmentsRes.rows[0]?.count || 0,
    uniqueStudents: totalAssignmentsRes.rows[0]?.unique_students || 0
  };
}

async function previewPeriodAssignments(periodId, executor = query) {
  await ensureEvaluationTables(executor);
  const period = await getEvaluationPeriodById(periodId, executor);
  if (!period) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);

  const activeGroups = (await runQuery(executor, "SELECT * FROM evaluation_groups WHERE is_active = TRUE ORDER BY name ASC")).rows;
  const evaluatorsMap = new Map();
  const studentsMap = new Map();
  const previewAssignments = [];
  const seenPair = new Set();

  // Explicitly scope groups for this period
  let scopedGroups = [];
  if (period.group_id) {
    scopedGroups = activeGroups.filter((g) => g.id === period.group_id);
  } else {
    const peGroups = await runQuery(
      executor,
      "SELECT DISTINCT group_id FROM evaluation_period_evaluators WHERE period_id = $1 AND group_id IS NOT NULL",
      [periodId]
    );
    if (peGroups.rowCount > 0) {
      const gIdSet = new Set(peGroups.rows.map((r) => r.group_id));
      scopedGroups = activeGroups.filter((g) => gIdSet.has(g.id));
    } else {
      const titleMatch = activeGroups.filter((g) => period.title && period.title.toLowerCase().includes(g.name.toLowerCase()));
      if (titleMatch.length > 0) {
        scopedGroups = titleMatch;
      } else {
        const groupsWithEvals = [];
        for (const g of activeGroups) {
          const geCount = await runQuery(
            executor,
            "SELECT 1 FROM evaluation_group_evaluators WHERE group_id = $1 AND is_active = TRUE LIMIT 1",
            [g.id]
          );
          if (geCount.rowCount > 0) {
            groupsWithEvals.push(g);
          }
        }
        if (groupsWithEvals.length > 0) {
          scopedGroups = groupsWithEvals;
        }
      }
    }
  }

  for (const group of scopedGroups) {
    let periodEvals = (await runQuery(
      executor,
      "SELECT epe.evaluator_id, u.name AS evaluator_name, u.email, epe.attendance_status, epe.group_id FROM evaluation_period_evaluators epe JOIN users u ON u.id = epe.evaluator_id WHERE epe.period_id = $1 AND (epe.group_id = $2 OR epe.group_id IS NULL)",
      [periodId, group.id]
    )).rows;

    if (periodEvals.length === 0) {
      periodEvals = (await runQuery(
        executor,
        "SELECT ege.evaluator_id, u.name AS evaluator_name, u.email, 'PENDING' AS attendance_status, ege.group_id FROM evaluation_group_evaluators ege JOIN users u ON u.id = ege.evaluator_id WHERE ege.group_id = $1 AND ege.is_active = TRUE",
        [group.id]
      )).rows;
    }

    for (const ev of periodEvals) {
      evaluatorsMap.set(ev.evaluator_id, {
        evaluatorId: ev.evaluator_id,
        evaluatorName: ev.evaluator_name,
        email: ev.email,
        attendanceStatus: ev.attendance_status,
        groupId: group.id,
        groupName: group.name
      });
    }

    const students = await getEligibleGroupStudents(group.id, executor);
    for (const st of students) {
      studentsMap.set(st.student_id, {
        studentId: st.student_id,
        studentName: st.student_name,
        nim: st.nim,
        groupId: group.id,
        groupName: group.name,
        matchSource: st.match_source,
        matchedRole: st.matched_role
      });

      for (const ev of periodEvals) {
        const pairKey = `${st.student_id}:${ev.evaluator_id}`;
        if (!seenPair.has(pairKey)) {
          seenPair.add(pairKey);
          previewAssignments.push({
            studentId: st.student_id,
            studentName: st.student_name,
            nim: st.nim,
            evaluatorId: ev.evaluator_id,
            evaluatorName: ev.evaluator_name,
            groupId: group.id,
            groupName: group.name
          });
        }
      }
    }
  }

  // Additive preview for legacy division coordinators (only if no evaluation group was scoped)
  if (scopedGroups.length === 0) {
    const legacyCoordinators = await runQuery(
      executor,
      `
      SELECT s.id AS student_id, s.user_id, u.name AS student_name, s.nim,
             rm.project_id,
             COALESCE(rm.division_id, rd.id) AS division_id,
             rd.name AS division_name,
             COALESCE(rd.coordinator_id, (
               SELECT pm_m.user_id
               FROM research_memberships pm_m
               WHERE pm_m.project_id = rm.project_id
                 AND (pm_m.peran ILIKE '%PM%' OR pm_m.peran ILIKE '%Project Manager%' OR pm_m.peran ILIKE '%Koordinator%')
                 AND pm_m.status = 'Aktif'
               LIMIT 1
             )) AS coordinator_id,
             u_coord.name AS coordinator_name
      FROM students s
      JOIN users u ON u.id = s.user_id
      JOIN research_memberships rm ON rm.user_id = u.id AND rm.member_type = 'Mahasiswa' AND rm.status = 'Aktif'
      JOIN research_projects rp ON rp.id = rm.project_id
      LEFT JOIN research_divisions rd ON (
        (rm.division_id IS NOT NULL AND rd.id = rm.division_id)
        OR (rm.division_id IS NULL AND rd.project_id = rm.project_id AND rd.is_active = TRUE)
      )
      LEFT JOIN users u_coord ON u_coord.id = COALESCE(rd.coordinator_id, (
        SELECT pm_m.user_id
        FROM research_memberships pm_m
        WHERE pm_m.project_id = rm.project_id
          AND (pm_m.peran ILIKE '%PM%' OR pm_m.peran ILIKE '%Project Manager%' OR pm_m.peran ILIKE '%Koordinator%')
          AND pm_m.status = 'Aktif'
        LIMIT 1
      ))
      WHERE s.status = 'Aktif'
        AND s.status NOT IN ('Alumni', 'Lulus', 'Mengundurkan Diri')
      `
    );

    for (const row of legacyCoordinators.rows) {
      if (!row.coordinator_id) continue;
      const pairKey = `${row.student_id}:${row.coordinator_id}`;
      if (!seenPair.has(pairKey)) {
        seenPair.add(pairKey);
        if (!evaluatorsMap.has(row.coordinator_id)) {
          evaluatorsMap.set(row.coordinator_id, {
            evaluatorId: row.coordinator_id,
            evaluatorName: row.coordinator_name || "Coordinator",
            email: null,
            attendanceStatus: "PENDING",
            groupId: null,
            groupName: row.division_name || "Tanpa Divisi"
          });
        }
        if (!studentsMap.has(row.student_id)) {
          studentsMap.set(row.student_id, {
            studentId: row.student_id,
            studentName: row.student_name,
            nim: row.nim,
            groupId: null,
            groupName: row.division_name || "Tanpa Divisi",
            matchSource: "LEGACY_DIVISION",
            matchedRole: null
          });
        }
        previewAssignments.push({
          studentId: row.student_id,
          studentName: row.student_name,
          nim: row.nim,
          evaluatorId: row.coordinator_id,
          evaluatorName: row.coordinator_name || "Coordinator",
          groupId: null,
          groupName: row.division_name || "Tanpa Divisi"
        });
      }
    }
  }

  return {
    periodId: period.id,
    periodTitle: period.title,
    periodType: period.type,
    uniqueStudents: studentsMap.size,
    totalAssignments: previewAssignments.length,
    evaluators: Array.from(evaluatorsMap.values()),
    students: Array.from(studentsMap.values()),
    previewAssignments
  };
}

async function syncPeriodAssignments(periodId, syncBy = null, executor = pool) {
  await ensureEvaluationTables(executor);
  const client = typeof executor.connect === "function" ? await executor.connect() : executor;
  const ownsTransaction = typeof executor.connect === "function";

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const periodRes = await client.query("SELECT * FROM evaluation_periods WHERE id = $1 FOR UPDATE", [periodId]);
    if (periodRes.rowCount === 0) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
    const period = periodRes.rows[0];
    if (period.status === "CLOSED") {
      throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat disinkronisasi.", 409);
    }

    const syncResult = await generatePmAssignmentsForPeriod(periodId, client);

    if (ownsTransaction) await client.query("COMMIT");

    return {
      periodId,
      message: "Assignments berhasil disinkronisasi.",
      syncedCount: syncResult.syncedCount,
      totalAssignments: syncResult.totalAssignments,
      uniqueStudents: syncResult.uniqueStudents
    };
  } catch (err) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    if (ownsTransaction) client.release();
  }
}

// =============================================================================
// EVALUATION PERIODS
// =============================================================================

async function listEvaluationPeriods({ type = null, status = null, limit = 50, offset = 0 } = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const conditions = [];
  const params = [];

  if (type) {
    const normalizedType = type === "PM_BIWEEKLY" ? "PM_EVALUATION" : type;
    params.push(normalizedType);
    conditions.push(`type = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(limit);
  const limitIndex = params.length;
  params.push(offset);
  const offsetIndex = params.length;

  const result = await runQuery(
    executor,
    `
    SELECT ep.*, eg.name AS group_name, u.name AS creator_name,
           (SELECT COUNT(*)::int FROM evaluation_assignments ea WHERE ea.period_id = ep.id) AS total_assignments,
           (SELECT COUNT(*)::int FROM presentation_sessions ps WHERE ps.period_id = ep.id) AS total_sessions
    FROM evaluation_periods ep
    LEFT JOIN evaluation_groups eg ON eg.id = ep.group_id
    LEFT JOIN users u ON u.id = ep.created_by
    ${whereClause}
    ORDER BY ep.start_date DESC, ep.created_at DESC
    LIMIT $${limitIndex} OFFSET $${offsetIndex}
    `,
    params
  );

  return result.rows.map(mapPeriodRow);
}

async function getEvaluationPeriodById(id, executor = query) {
  await ensureEvaluationTables(executor);
  const result = await runQuery(
    executor,
    `
    SELECT ep.*, eg.name AS group_name, u.name AS creator_name,
           (SELECT COUNT(*)::int FROM evaluation_assignments ea WHERE ea.period_id = ep.id) AS total_assignments,
           (SELECT COUNT(*)::int FROM presentation_sessions ps WHERE ps.period_id = ep.id) AS total_sessions
    FROM evaluation_periods ep
    LEFT JOIN evaluation_groups eg ON eg.id = ep.group_id
    LEFT JOIN users u ON u.id = ep.created_by
    WHERE ep.id = $1
    LIMIT 1
    `,
    [id]
  );
  return result.rows[0] ? mapPeriodRow(result.rows[0]) : null;
}

async function createEvaluationPeriod(payload = {}, createdBy = null, executor = query) {
  await ensureEvaluationTables(executor);
  const title = String(payload.title || "").trim();
  let type = String(payload.type || "").trim();
  if (type === "PM_BIWEEKLY") {
    type = "PM_EVALUATION";
  }
  const startDate = normalizeIsoDate(payload.startDate || payload.start_date);
  const endDate = normalizeIsoDate(payload.endDate || payload.end_date);
  const description = payload.description ? String(payload.description).trim() : null;

  if (!title) throw createHttpError("Judul periode evaluasi wajib diisi.", 400);
  if (!["PM_EVALUATION", "MONTHLY_PRESENTATION"].includes(type)) {
    throw createHttpError("type periode harus PM_EVALUATION atau MONTHLY_PRESENTATION.", 400);
  }
  if (startDate > endDate) {
    throw createHttpError("start_date tidak boleh lebih besar dari end_date.", 400);
  }

  const evaluationMonth = startDate.slice(0, 7);

  let groupId = payload.groupId || payload.group_id || null;
  if (groupId) {
    const gCheck = await runQuery(executor, "SELECT id, name FROM evaluation_groups WHERE id = $1", [groupId]);
    if (gCheck.rowCount === 0) {
      throw createHttpError("Kelompok evaluasi tidak ditemukan.", 404);
    }
  } else if (type === "PM_EVALUATION") {
    const activeGroups = await runQuery(executor, "SELECT id, name FROM evaluation_groups WHERE is_active = TRUE");
    const matched = activeGroups.rows.find((g) => title.toLowerCase().includes(g.name.toLowerCase()));
    if (matched) {
      groupId = matched.id;
    }
  }

  // Validate duplicate:
  // For PM_EVALUATION: dalam 1 bulan hanya boleh 1 periode per kelompok evaluasi (group_id).
  // For MONTHLY_PRESENTATION: dalam 1 bulan hanya boleh 1 presentasi bulanan.
  let duplicateRes;
  if (type === "PM_EVALUATION") {
    if (groupId) {
      duplicateRes = await runQuery(
        executor,
        `
        SELECT id, title, type, start_date, group_id
        FROM evaluation_periods
        WHERE type = $1 AND TO_CHAR(start_date, 'YYYY-MM') = $2 AND group_id = $3
        LIMIT 1
        `,
        [type, evaluationMonth, groupId]
      );
    } else {
      duplicateRes = await runQuery(
        executor,
        `
        SELECT id, title, type, start_date, group_id
        FROM evaluation_periods
        WHERE type = $1 AND TO_CHAR(start_date, 'YYYY-MM') = $2 AND group_id IS NULL
        LIMIT 1
        `,
        [type, evaluationMonth]
      );
    }
  } else {
    duplicateRes = await runQuery(
      executor,
      `
      SELECT id, title, type, start_date
      FROM evaluation_periods
      WHERE type = $1 AND TO_CHAR(start_date, 'YYYY-MM') = $2
      LIMIT 1
      `,
      [type, evaluationMonth]
    );
  }

  if (duplicateRes.rowCount > 0) {
    const existing = duplicateRes.rows[0];
    const groupNotice = groupId ? " untuk kelompok ini" : "";
    throw createHttpError(
      `Periode evaluasi jenis ${type}${groupNotice} untuk bulan ${evaluationMonth} sudah ada (${existing.title}). Dalam 1 bulan hanya diperbolehkan 1 periode per kelompok evaluasi.`,
      409
    );
  }

  let scoringVersion = payload.scoringVersion || payload.scoring_version || null;
  if (scoringVersion) {
    if (!VALID_PERIOD_VERSIONS[type] || !VALID_PERIOD_VERSIONS[type].includes(scoringVersion)) {
      throw createHttpError(`Versi penilaian '${scoringVersion}' tidak valid untuk tipe periode ${type}.`, 400);
    }
  } else {
    scoringVersion = DEFAULT_SCORING_VERSION[type];
  }

  const id = buildId("EVP");
  const result = await runQuery(
    executor,
    `
    INSERT INTO evaluation_periods (id, title, type, scoring_version, status, start_date, end_date, description, created_by, group_id)
    VALUES ($1, $2, $3, $4, 'DRAFT', $5::date, $6::date, $7, $8, $9)
    RETURNING *
    `,
    [id, title, type, scoringVersion, startDate, endDate, description, createdBy, groupId]
  );

  return mapPeriodRow(result.rows[0]);
}

async function updateEvaluationPeriod(id, payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const period = await getEvaluationPeriodById(id, executor);
  if (!period) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
  if (period.status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  const title = payload.title !== undefined ? String(payload.title).trim() : period.title;
  const description = payload.description !== undefined ? String(payload.description).trim() : period.description;
  const startDate = payload.startDate || payload.start_date
    ? normalizeIsoDate(payload.startDate || payload.start_date)
    : period.start_date;
  const endDate = payload.endDate || payload.end_date
    ? normalizeIsoDate(payload.endDate || payload.end_date)
    : period.end_date;

  if (startDate > endDate) {
    throw createHttpError("start_date tidak boleh lebih besar dari end_date.", 400);
  }

  let scoringVersion = period.scoring_version;
  const requestedVersion = payload.scoringVersion !== undefined ? payload.scoringVersion : payload.scoring_version;
  if (requestedVersion !== undefined && requestedVersion !== null && requestedVersion !== period.scoring_version) {
    if (period.status === "CLOSED") {
      throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
    }
    if (!VALID_PERIOD_VERSIONS[period.type] || !VALID_PERIOD_VERSIONS[period.type].includes(requestedVersion)) {
      throw createHttpError(`Versi penilaian '${requestedVersion}' tidak valid untuk tipe periode ${period.type}.`, 400);
    }
    const subCountRes = await runQuery(executor, "SELECT COUNT(*)::int AS count FROM evaluation_submissions WHERE period_id = $1", [id]);
    if (subCountRes.rows[0].count > 0) {
      throw createHttpError("Versi penilaian tidak dapat diubah karena periode sudah memiliki data penilaian.", 409);
    }
    scoringVersion = requestedVersion;
  }

  const groupId = payload.groupId !== undefined ? (payload.groupId || null) : (payload.group_id !== undefined ? (payload.group_id || null) : period.group_id);
  if (groupId && groupId !== period.group_id) {
    const gCheck = await runQuery(executor, "SELECT id FROM evaluation_groups WHERE id = $1", [groupId]);
    if (gCheck.rowCount === 0) {
      throw createHttpError("Kelompok evaluasi tidak ditemukan.", 404);
    }
  }

  if (payload.startDate || payload.start_date || payload.groupId !== undefined || payload.group_id !== undefined) {
    const targetMonth = startDate.slice(0, 7);
    let duplicateRes;
    if (period.type === "PM_EVALUATION") {
      if (groupId) {
        duplicateRes = await runQuery(
          executor,
          `
          SELECT id, title, type
          FROM evaluation_periods
          WHERE type = $1 AND TO_CHAR(start_date, 'YYYY-MM') = $2 AND group_id = $3 AND id != $4
          LIMIT 1
          `,
          [period.type, targetMonth, groupId, id]
        );
      } else {
        duplicateRes = await runQuery(
          executor,
          `
          SELECT id, title, type
          FROM evaluation_periods
          WHERE type = $1 AND TO_CHAR(start_date, 'YYYY-MM') = $2 AND group_id IS NULL AND id != $3
          LIMIT 1
          `,
          [period.type, targetMonth, id]
        );
      }
    } else {
      duplicateRes = await runQuery(
        executor,
        `
        SELECT id, title, type
        FROM evaluation_periods
        WHERE type = $1 AND TO_CHAR(start_date, 'YYYY-MM') = $2 AND id != $3
        LIMIT 1
        `,
        [period.type, targetMonth, id]
      );
    }

    if (duplicateRes.rowCount > 0) {
      const groupNotice = groupId ? " untuk kelompok ini" : "";
      throw createHttpError(
        `Periode evaluasi jenis ${period.type}${groupNotice} untuk bulan ${targetMonth} sudah ada (${duplicateRes.rows[0].title}). Dalam 1 bulan hanya diperbolehkan 1 periode per kelompok evaluasi.`,
        409
      );
    }
  }

  const result = await runQuery(
    executor,
    `
    UPDATE evaluation_periods
    SET title = $2, description = $3, start_date = $4::date, end_date = $5::date, group_id = $6, scoring_version = $7, updated_at = NOW()
    WHERE id = $1
    RETURNING *
    `,
    [id, title, description, startDate, endDate, groupId, scoringVersion]
  );

  return mapPeriodRow(result.rows[0]);
}

async function migratePeriodScoringVersion(periodId, targetVersion, { reason = null } = {}, actor = null, executor = pool) {
  await ensureEvaluationTables(executor);
  const client = typeof executor.connect === "function" ? await executor.connect() : executor;
  const ownsTransaction = typeof executor.connect === "function";

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const periodRes = await client.query("SELECT * FROM evaluation_periods WHERE id = $1 FOR UPDATE", [periodId]);
    if (periodRes.rowCount === 0) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
    const period = periodRes.rows[0];

    if (period.status === "CLOSED") {
      throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
    }

    if (!targetVersion) {
      throw createHttpError("targetVersion wajib diisi.", 400);
    }

    const validVersions = VALID_PERIOD_VERSIONS[period.type] || [];
    if (!validVersions.includes(targetVersion)) {
      throw createHttpError(`Versi penilaian '${targetVersion}' tidak valid untuk tipe periode ${period.type}.`, 400);
    }

    // Idempotent: if already targetVersion, return current period
    if (period.scoring_version === targetVersion) {
      if (ownsTransaction) await client.query("COMMIT");
      return mapPeriodRow(period);
    }

    // Check if evaluation data already exists
    const subCountRes = await client.query(
      "SELECT COUNT(*)::int AS count FROM evaluation_submissions WHERE period_id = $1",
      [periodId]
    );
    if (subCountRes.rows[0].count > 0) {
      throw createHttpError("Versi penilaian tidak dapat diubah karena periode sudah memiliki data penilaian.", 409);
    }

    const updatedRes = await client.query(
      `
      UPDATE evaluation_periods
      SET scoring_version = $2, updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [periodId, targetVersion]
    );

    if (ownsTransaction) await client.query("COMMIT");
    return mapPeriodRow(updatedRes.rows[0]);
  } catch (err) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    if (ownsTransaction) client.release();
  }
}

async function openEvaluationPeriod(id, openedBy = null, executor = pool) {
  await ensureEvaluationTables(executor);
  const client = typeof executor.connect === "function" ? await executor.connect() : executor;
  const ownsTransaction = typeof executor.connect === "function";

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const periodRes = await client.query(
      "SELECT * FROM evaluation_periods WHERE id = $1 FOR UPDATE",
      [id]
    );
    if (periodRes.rowCount === 0) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
    const period = periodRes.rows[0];

    if (period.status === "CLOSED") {
      throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat dibuka kembali.", 409);
    }
    if (period.status === "OPEN") {
      if (ownsTransaction) await client.query("COMMIT");
      return period;
    }

    // Snapshot target students if period is PM_EVALUATION
    if (period.type === "PM_EVALUATION" || period.type === "PM_BIWEEKLY") {
      await generatePmAssignmentsForPeriod(period.id, client);

      const asnCheck = await client.query(
        "SELECT COUNT(*)::int AS count FROM evaluation_assignments WHERE period_id = $1",
        [period.id]
      );
      if ((asnCheck.rows[0]?.count || 0) === 0) {
        throw createHttpError(
          "Tidak dapat membuka periode: tidak ada penugasan evaluasi mahasiswa (0 assignments). Pastikan kelompok evaluasi dan PM sudah dikonfigurasi.",
          422
        );
      }
    }

    const updatedRes = await client.query(
      `
      UPDATE evaluation_periods
      SET status = 'OPEN', opened_at = NOW(), updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [id]
    );

    if (ownsTransaction) await client.query("COMMIT");
    return mapPeriodRow(updatedRes.rows[0]);
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

async function closeEvaluationPeriod(id, closedBy = null, optionsOrExecutor = {}, possibleExecutor = pool) {
  let options = {};
  let executor = pool;
  if (typeof optionsOrExecutor === "object" && optionsOrExecutor !== null && typeof optionsOrExecutor.query !== "function" && typeof optionsOrExecutor.connect !== "function") {
    options = optionsOrExecutor;
    executor = possibleExecutor || pool;
  } else if (optionsOrExecutor) {
    executor = optionsOrExecutor;
  }

  await ensureEvaluationTables(executor);
  const client = typeof executor.connect === "function" ? await executor.connect() : executor;
  const ownsTransaction = typeof executor.connect === "function";

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const periodRes = await client.query(
      "SELECT * FROM evaluation_periods WHERE id = $1 FOR UPDATE",
      [id]
    );
    if (periodRes.rowCount === 0) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
    const period = periodRes.rows[0];

    if (period.status === "CLOSED") {
      if (ownsTransaction) await client.query("COMMIT");
      return mapPeriodRow(period);
    }

    const force = Boolean(options.force || options.override);

    if (!force && (period.type === "PM_EVALUATION" || period.type === "PM_BIWEEKLY")) {
      // 1. Validate all evaluators have attendance resolved (no PENDING)
      const pendingAttendances = await client.query(
        "SELECT COUNT(*)::int AS count FROM evaluation_period_evaluators WHERE period_id = $1 AND attendance_status = 'PENDING'",
        [id]
      );
      if ((pendingAttendances.rows[0]?.count || 0) > 0) {
        throw createHttpError(
          `Periode tidak dapat ditutup: terdapat ${pendingAttendances.rows[0].count} evaluator dengan status kehadiran PENDING yang belum dikonfirmasi.`,
          422
        );
      }

      // 2. Validate all PRESENT evaluators have submitted all their assignments
      const unsubmittedRes = await client.query(
        `SELECT COUNT(*)::int AS count
         FROM evaluation_assignments ea
         JOIN evaluation_period_evaluators epe ON epe.period_id = ea.period_id AND epe.evaluator_id = ea.evaluator_id
         WHERE ea.period_id = $1
           AND epe.attendance_status = 'PRESENT'
           AND ea.status <> 'SUBMITTED'`,
        [id]
      );
      if ((unsubmittedRes.rows[0]?.count || 0) > 0) {
        throw createHttpError(
          `Periode tidak dapat ditutup: terdapat ${unsubmittedRes.rows[0].count} penugasan evaluator PRESENT yang belum disubmit.`,
          422
        );
      }
    }

    const updatedRes = await client.query(
      `
      UPDATE evaluation_periods
      SET status = 'CLOSED', closed_at = NOW(), updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [id]
    );

    if (ownsTransaction) await client.query("COMMIT");
    return mapPeriodRow(updatedRes.rows[0]);
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

async function deleteEvaluationPeriod(id, options = {}, executor = pool) {
  await ensureEvaluationTables(executor);
  const isPool = typeof executor?.connect === "function" && typeof executor?.release !== "function";
  const client = isPool ? await executor.connect() : executor;
  const ownsTransaction = isPool;

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const period = await getEvaluationPeriodById(id, client);
    if (!period) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);

    // Protection: CLOSED periods cannot be deleted through regular deletion
    if (period.status === "CLOSED" && !options.isEmergency) {
      throw createHttpError(
        "Periode evaluasi sudah ditutup dan tidak dapat dihapus melalui operasi reguler. Gunakan prosedur darurat khusus.",
        409
      );
    }

    // Check if there are submitted evaluations
    const subRes = await runQuery(
      client,
      `SELECT COUNT(*)::int AS count FROM evaluation_submissions WHERE period_id = $1 AND status = 'SUBMITTED'`,
      [id]
    );
    const submittedCount = subRes.rows[0]?.count || 0;

    if (submittedCount > 0 && !options.force && !options.isEmergency) {
      throw createHttpError(
        `Periode evaluasi memiliki ${submittedCount} nilai yang sudah disubmit. Gunakan konfirmasi force untuk menghapus secara permanen.`,
        409
      );
    }

    // Explicitly delete all child records to guarantee cascade integrity across any environment
    await runQuery(client, `DELETE FROM evaluation_score_items WHERE submission_id IN (SELECT id FROM evaluation_submissions WHERE period_id = $1)`, [id]);
    await runQuery(client, `DELETE FROM evaluation_submissions WHERE period_id = $1`, [id]);
    await runQuery(client, `DELETE FROM presentation_evaluators WHERE session_id IN (SELECT id FROM presentation_sessions WHERE period_id = $1)`, [id]);
    await runQuery(client, `DELETE FROM presentation_slots WHERE session_id IN (SELECT id FROM presentation_sessions WHERE period_id = $1)`, [id]);
    await runQuery(client, `DELETE FROM presentation_sessions WHERE period_id = $1`, [id]);
    await runQuery(client, `DELETE FROM evaluation_assignments WHERE period_id = $1`, [id]);
    await runQuery(client, `DELETE FROM evaluation_period_evaluators WHERE period_id = $1`, [id]);
    await runQuery(client, `DELETE FROM evaluation_periods WHERE id = $1`, [id]);

    if (ownsTransaction) await client.query("COMMIT");

    return { id, title: period.title, message: `Periode evaluasi "${period.title}" berhasil dihapus.` };
  } catch (error) {
    if (ownsTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}
    }
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

// =============================================================================
// EMERGENCY HANDLING FOR CLOSED PERIODS
// =============================================================================

async function executeEmergencyActionOnPeriod(periodId, payload = {}, actor = null, executor = pool) {
  await ensureEvaluationTables(executor);

  // 1. Validate actor permission
  if (!actor || !actor.id) {
    throw createHttpError("Autentikasi diperlukan.", 401);
  }
  const actorRole = actor.role;
  if (actorRole !== "operator") {
    throw createHttpError("Akses ditolak. Prosedur darurat hanya dapat dilakukan oleh Admin/Operator.", 403);
  }

  // 2. Validate reason: non-empty, meaningful (minimum 10 characters)
  const reason = String(payload.reason || "").trim();
  if (reason.length < 10) {
    throw createHttpError("Alasan tindakan darurat wajib diisi minimal 10 karakter.", 422);
  }

  // 3. Validate action type
  const actionType = String(payload.action || "").trim().toUpperCase();
  const VALID_ACTIONS = ["EMERGENCY_DELETE", "EMERGENCY_ARCHIVE"];
  if (!VALID_ACTIONS.includes(actionType)) {
    throw createHttpError("Jenis tindakan darurat tidak valid (pilihan: EMERGENCY_DELETE, EMERGENCY_ARCHIVE).", 422);
  }

  const isPool = typeof executor?.connect === "function" && typeof executor?.release !== "function";
  const client = isPool ? await executor.connect() : executor;
  const ownsTransaction = isPool;

  try {
    if (ownsTransaction) await client.query("BEGIN");

    // Lock period row
    const periodRes = await runQuery(client, "SELECT * FROM evaluation_periods WHERE id = $1 FOR UPDATE", [periodId]);
    if (periodRes.rowCount === 0) {
      throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
    }
    const period = periodRes.rows[0];

    // Must be CLOSED
    if (period.status !== "CLOSED") {
      throw createHttpError("Tindakan darurat hanya berlaku untuk periode yang sudah berstatus CLOSED.", 409);
    }

    // 4. Validate explicit confirmation
    const confirmTitle = String(payload.confirmPeriodTitle || "").trim();
    if (confirmTitle !== period.title && payload.confirm !== true) {
      throw createHttpError(`Konfirmasi judul periode darurat tidak sesuai. Harap konfirmasi dengan judul "${period.title}".`, 422);
    }

    // 5. Gather summary of affected records
    const subCountRes = await runQuery(client, "SELECT COUNT(*)::int AS count FROM evaluation_submissions WHERE period_id = $1", [periodId]);
    const asnCountRes = await runQuery(client, "SELECT COUNT(*)::int AS count FROM evaluation_assignments WHERE period_id = $1", [periodId]);
    const sessCountRes = await runQuery(client, "SELECT COUNT(*)::int AS count FROM presentation_sessions WHERE period_id = $1", [periodId]);
    const evalCountRes = await runQuery(client, "SELECT COUNT(*)::int AS count FROM evaluation_period_evaluators WHERE period_id = $1", [periodId]);
    const scoreItemsCountRes = await runQuery(
      client,
      "SELECT COUNT(*)::int AS count FROM evaluation_score_items WHERE submission_id IN (SELECT id FROM evaluation_submissions WHERE period_id = $1)",
      [periodId]
    );

    const affectedSummary = {
      submissions_count: subCountRes.rows[0]?.count || 0,
      assignments_count: asnCountRes.rows[0]?.count || 0,
      sessions_count: sessCountRes.rows[0]?.count || 0,
      period_evaluators_count: evalCountRes.rows[0]?.count || 0,
      score_items_count: scoreItemsCountRes.rows[0]?.count || 0
    };

    const auditId = buildId("EVA-EMG");

    // 6. Record audit trail INSIDE the transaction with SUCCESS
    // NOTE: period_id has NO foreign key to evaluation_periods so that audit persists even after deletion
    await runQuery(
      client,
      `
      INSERT INTO evaluation_emergency_audits (
        id, period_id, period_title, period_type, period_status_before,
        actor_id, actor_name, actor_role, action_type, reason,
        affected_records_summary, execution_status, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'SUCCESS', NOW())
      `,
      [
        auditId,
        period.id,
        period.title,
        period.type,
        period.status,
        actor.id,
        actor.name || "Admin",
        actorRole,
        actionType,
        reason,
        JSON.stringify(affectedSummary)
      ]
    );

    // 7. Perform the specific emergency action
    if (actionType === "EMERGENCY_DELETE") {
      await deleteEvaluationPeriod(periodId, { force: true, isEmergency: true }, client);
    } else if (actionType === "EMERGENCY_ARCHIVE") {
      await runQuery(
        client,
        `
        UPDATE evaluation_periods
        SET title = CASE WHEN title LIKE '[ARCHIVED]%' THEN title ELSE '[ARCHIVED] ' || title END,
            description = COALESCE(description, '') || E'\n[Emergency Archive by ' || $2 || E' on ' || NOW()::text || E']: ' || $3,
            updated_at = NOW()
        WHERE id = $1
        `,
        [periodId, actor.name || "Admin", reason]
      );
    }

    if (ownsTransaction) await client.query("COMMIT");

    return {
      success: true,
      action: actionType,
      periodId,
      periodTitle: period.title,
      auditId,
      affectedRecordsSummary: affectedSummary,
      message: `Tindakan darurat "${actionType}" pada periode "${period.title}" berhasil dilaksanakan dan dicatat.`
    };
  } catch (error) {
    if (ownsTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch (_) {}
    }
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

async function listEmergencyAudits({ periodId = null } = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const params = [];
  let where = "";
  if (periodId) {
    params.push(periodId);
    where = "WHERE period_id = $1";
  }
  const res = await runQuery(
    executor,
    `SELECT * FROM evaluation_emergency_audits ${where} ORDER BY created_at DESC`,
    params
  );
  return res.rows;
}

// =============================================================================
// DOSEN MONITORING GRANTS (Scope-Aware Cross-PM Visibility)
// =============================================================================

async function createMonitoringGrant(
  { userId, periodId = null, groupId = null, reason = null, grantedBy = null } = {},
  executor = pool
) {
  await ensureEvaluationTables(executor);
  if (!userId) throw createHttpError("userId wajib diisi.", 400);

  const userCheck = await runQuery(executor, "SELECT id, role, name FROM users WHERE id = $1", [userId]);
  if (userCheck.rowCount === 0) throw createHttpError("User penerima izin tidak ditemukan.", 404);

  if (periodId) {
    const periodCheck = await runQuery(executor, "SELECT id FROM evaluation_periods WHERE id = $1", [periodId]);
    if (periodCheck.rowCount === 0) throw createHttpError("Periode tidak ditemukan.", 404);
  }

  if (groupId) {
    const groupCheck = await runQuery(executor, "SELECT id FROM evaluation_groups WHERE id = $1", [groupId]);
    if (groupCheck.rowCount === 0) throw createHttpError("Kelompok evaluasi tidak ditemukan.", 404);
  }

  const id = buildId("EVA-MNT");
  const res = await runQuery(
    executor,
    `
    INSERT INTO evaluation_monitoring_grants (
      id, user_id, period_id, group_id, granted_by, is_active, reason, created_at
    )
    VALUES ($1, $2, $3, $4, $5, TRUE, $6, NOW())
    RETURNING *
    `,
    [id, userId, periodId || null, groupId || null, grantedBy || null, reason ? String(reason).trim() : null]
  );

  return res.rows[0];
}

async function revokeMonitoringGrant(grantId, revokedBy = null, executor = pool) {
  await ensureEvaluationTables(executor);
  const res = await runQuery(
    executor,
    `
    UPDATE evaluation_monitoring_grants
    SET is_active = FALSE, revoked_at = NOW(), revoked_by = $2
    WHERE id = $1
    RETURNING *
    `,
    [grantId, revokedBy || null]
  );
  if (res.rowCount === 0) throw createHttpError("Izin monitoring tidak ditemukan.", 404);
  return res.rows[0];
}

async function listMonitoringGrants(
  { userId = null, periodId = null, groupId = null, isActive = null } = {},
  executor = query
) {
  await ensureEvaluationTables(executor);
  const conditions = [];
  const params = [];

  if (userId) {
    params.push(userId);
    conditions.push(`emg.user_id = $${params.length}`);
  }
  if (periodId) {
    params.push(periodId);
    conditions.push(`emg.period_id = $${params.length}`);
  }
  if (groupId) {
    params.push(groupId);
    conditions.push(`emg.group_id = $${params.length}`);
  }
  if (isActive !== null && isActive !== undefined) {
    params.push(Boolean(isActive));
    conditions.push(`emg.is_active = $${params.length}`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const res = await runQuery(
    executor,
    `
    SELECT emg.*,
           u.name AS user_name, u.email AS user_email, u.role AS user_role,
           ep.title AS period_title,
           eg.name AS group_name,
           u_by.name AS granted_by_name
    FROM evaluation_monitoring_grants emg
    JOIN users u ON u.id = emg.user_id
    LEFT JOIN evaluation_periods ep ON ep.id = emg.period_id
    LEFT JOIN evaluation_groups eg ON eg.id = emg.group_id
    LEFT JOIN users u_by ON u_by.id = emg.granted_by
    ${where}
    ORDER BY emg.created_at DESC
    `,
    params
  );
  return res.rows;
}

async function hasActiveMonitoringGrant(userId, { periodId = null, groupId = null } = {}, executor = query) {
  if (!userId) return false;
  await ensureEvaluationTables(executor);

  const res = await runQuery(
    executor,
    `
    SELECT id, period_id, group_id
    FROM evaluation_monitoring_grants
    WHERE user_id = $1
      AND is_active = TRUE
      AND (period_id IS NULL OR period_id = $2)
      AND (group_id IS NULL OR group_id = $3)
    LIMIT 1
    `,
    [userId, periodId, groupId]
  );
  return res.rowCount > 0;
}



// =============================================================================
// EVALUATION CRITERIA
// =============================================================================

async function listEvaluationCriteria(filterOrType = null, executor = query) {
  await ensureEvaluationTables(executor);
  let periodType = null;
  let scoringVersion = null;
  let isActive = true;

  if (typeof filterOrType === "string") {
    periodType = filterOrType;
  } else if (typeof filterOrType === "object" && filterOrType !== null) {
    periodType = filterOrType.periodType || filterOrType.type || null;
    scoringVersion = filterOrType.scoringVersion || filterOrType.scoring_version || null;
    if (filterOrType.isActive !== undefined) {
      isActive = filterOrType.isActive;
    }
  }

  const conditions = [];
  const params = [];

  if (isActive !== null && isActive !== undefined) {
    params.push(Boolean(isActive));
    conditions.push(`is_active = $${params.length}`);
  }

  if (periodType) {
    const normalizedType = periodType === "PM_BIWEEKLY" ? "PM_EVALUATION" : periodType;
    params.push(normalizedType);
    conditions.push(`(period_type = $${params.length} OR ($${params.length} = 'PM_EVALUATION' AND period_type = 'PM_BIWEEKLY'))`);
  }

  if (scoringVersion) {
    params.push(scoringVersion);
    conditions.push(`scoring_version = $${params.length}`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const result = await runQuery(
    executor,
    `
    SELECT *
    FROM evaluation_criteria
    ${where}
    ORDER BY period_type ASC, scoring_version ASC, sort_order ASC
    `,
    params
  );

  return result.rows.map((r) => ({
    ...r,
    weight: r.weight != null ? Number(r.weight) : (r.scoring_version?.includes("KSA") ? 1.0 / 3.0 : 1.0 / 7.0),
    sort_order: Number(r.sort_order),
    min_score: Number(r.min_score),
    max_score: Number(r.max_score)
  }));
}

async function getPeriodCriteria(periodId, executor = query) {
  await ensureEvaluationTables(executor);
  if (!periodId) throw createHttpError("periodId wajib diisi.", 400);

  const period = await getEvaluationPeriodById(periodId, executor);
  if (!period) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);

  const scoringVersion = period.scoring_version || (
    period.type === "PM_EVALUATION" ? SCORING_VERSIONS.PM_V1_7CRITERIA : SCORING_VERSIONS.PRESENTATION_V1_7CRITERIA
  );

  const criteriaRows = await listEvaluationCriteria({ scoringVersion, isActive: true }, executor);

  return {
    periodId: period.id,
    periodType: period.type,
    scoringVersion,
    scale: {
      min: 1,
      max: 10
    },
    criteria: criteriaRows.map((c) => ({
      key: c.key,
      name: c.name,
      weight: c.weight,
      sort_order: c.sort_order,
      description: c.description || null
    }))
  };
}

// =============================================================================
// PM EVALUATION ASSIGNMENTS
// =============================================================================

async function listPmAssignments({ periodId, evaluatorId = null, groupId = null, divisionId = null, status = null } = {}, executor = query) {
  await ensureEvaluationTables(executor);
  if (!periodId) throw createHttpError("periodId wajib diisi.", 400);

  const conditions = ["ea.period_id = $1"];
  const params = [periodId];

  if (evaluatorId) {
    params.push(evaluatorId);
    conditions.push(`ea.evaluator_id = $${params.length}`);
  }
  if (groupId) {
    params.push(groupId);
    conditions.push(`ea.group_id = $${params.length}`);
  }
  if (divisionId) {
    params.push(divisionId);
    conditions.push(`ea.division_id = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`ea.status = $${params.length}`);
  }

  const result = await runQuery(
    executor,
    `
    SELECT ea.*,
           s.nim, u_student.name AS student_name,
           u_evaluator.name AS evaluator_name,
           COALESCE(epe.attendance_status, 'PENDING') AS attendance_status,
           es.id AS submission_id,
           es.status AS submission_status,
           es.overall_score,
           es.strength,
           es.improvement,
           es.submitted_at
    FROM evaluation_assignments ea
    JOIN students s ON s.id = ea.student_id
    JOIN users u_student ON u_student.id = s.user_id
    JOIN users u_evaluator ON u_evaluator.id = ea.evaluator_id
    LEFT JOIN evaluation_period_evaluators epe ON epe.period_id = ea.period_id AND epe.evaluator_id = ea.evaluator_id
    LEFT JOIN evaluation_submissions es ON es.assignment_id = ea.id
    WHERE ${conditions.join(" AND ")}
    ORDER BY ea.division_name ASC NULLS LAST, u_student.name ASC
    `,
    params
  );

  return result.rows.map(mapAssignmentRow);
}

async function getPmAssignmentById(id, executor = query) {
  await ensureEvaluationTables(executor);
  const result = await runQuery(
    executor,
    `
    SELECT ea.*,
           ep.title AS period_title, ep.status AS period_status, ep.type AS period_type,
           COALESCE(ea.group_id, ep.group_id) AS group_id,
           s.nim, u_student.name AS student_name,
           u_evaluator.name AS evaluator_name,
           COALESCE(epe.attendance_status, 'PENDING') AS attendance_status,
           es.id AS submission_id,
           es.status AS submission_status,
           es.overall_score,
           es.strength,
           es.improvement,
           es.notes AS submission_notes,
           es.submitted_at
    FROM evaluation_assignments ea
    JOIN evaluation_periods ep ON ep.id = ea.period_id
    JOIN students s ON s.id = ea.student_id
    JOIN users u_student ON u_student.id = s.user_id
    JOIN users u_evaluator ON u_evaluator.id = ea.evaluator_id
    LEFT JOIN evaluation_period_evaluators epe ON epe.period_id = ea.period_id AND epe.evaluator_id = ea.evaluator_id
    LEFT JOIN evaluation_submissions es ON es.assignment_id = ea.id
    WHERE ea.id = $1
    LIMIT 1
    `,
    [id]
  );
  if (result.rowCount === 0) return null;
  const assignment = result.rows[0];
  const mapped = mapAssignmentRow(assignment);

  if (assignment.submission_id) {
    const scores = await runQuery(
      executor,
      `
      SELECT esi.*, ec.name AS criteria_name, ec.description AS criteria_description, ec.sort_order
      FROM evaluation_score_items esi
      JOIN evaluation_criteria ec ON ec.id = esi.criteria_id
      WHERE esi.submission_id = $1
      ORDER BY ec.sort_order ASC
      `,
      [assignment.submission_id]
    );
    mapped.scores = scores.rows.map(mapScoreItemRow);
  } else {
    mapped.scores = [];
  }

  return mapped;
}

async function createPmAssignment(payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const { periodId, studentId, evaluatorId, divisionId, divisionName, projectId } = payload;
  if (!periodId || !studentId || !evaluatorId) {
    throw createHttpError("periodId, studentId, dan evaluatorId wajib diisi.", 400);
  }

  const period = await getEvaluationPeriodById(periodId, executor);
  if (!period) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
  if (period.status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  const resolvedStdId = await resolveStudentId(studentId);
  if (!resolvedStdId) throw createHttpError("Mahasiswa tidak ditemukan.", 404);

  let finalDivisionName = divisionName || null;
  if (divisionId && !finalDivisionName) {
    const divRes = await runQuery(executor, "SELECT name FROM research_divisions WHERE id = $1 LIMIT 1", [divisionId]);
    finalDivisionName = divRes.rows[0]?.name || null;
  }

  const id = buildId("EVA-ASN");
  const result = await runQuery(
    executor,
    `
    INSERT INTO evaluation_assignments (
      id, period_id, student_id, evaluator_id, division_id, division_name, project_id, status
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING')
    ON CONFLICT (period_id, student_id, evaluator_id)
    DO UPDATE SET division_id = EXCLUDED.division_id,
                  division_name = EXCLUDED.division_name,
                  project_id = EXCLUDED.project_id,
                  updated_at = NOW()
    RETURNING *
    `,
    [id, periodId, resolvedStdId, evaluatorId, divisionId || null, finalDivisionName, projectId || null]
  );

  return result.rows[0];
}

// =============================================================================
// SUBMISSION: PM BIWEEKLY EVALUATION (Draft & Submit)
// =============================================================================

async function savePmEvaluationSubmission(assignmentId, evaluatorId, payload = {}, executor = pool) {
  await ensureEvaluationTables(executor);
  const client = typeof executor.connect === "function" ? await executor.connect() : executor;
  const ownsTransaction = typeof executor.connect === "function";

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const asnRes = await client.query(
      `
      SELECT ea.*, ep.status AS period_status, ep.type AS period_type, ep.scoring_version AS period_scoring_version
      FROM evaluation_assignments ea
      JOIN evaluation_periods ep ON ep.id = ea.period_id
      WHERE ea.id = $1
      FOR UPDATE OF ea
      `,
      [assignmentId]
    );

    if (asnRes.rowCount === 0) throw createHttpError("Penugasan evaluasi tidak ditemukan.", 404);
    const assignment = asnRes.rows[0];

    if (assignment.period_status === "CLOSED") {
      throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
    }
    if (assignment.period_status !== "OPEN") {
      throw createHttpError("Penilaian hanya dapat dilakukan saat periode berstatus OPEN.", 409);
    }

    // Permission: Authenticated user ID must match assigned evaluator_id
    if (!evaluatorId || assignment.evaluator_id !== evaluatorId) {
      throw createHttpError("Akses ditolak. Anda tidak berhak menilai penugasan ini.", 403);
    }

    // Immutability: Assignment and submission must not be already SUBMITTED
    if (assignment.status === "SUBMITTED") {
      throw createHttpError("Penilaian sudah disubmit dan tidak dapat diubah kembali.", 409);
    }

    // Check existing submission for this assignment
    const existingSubRes = await client.query(
      "SELECT id, status FROM evaluation_submissions WHERE assignment_id = $1 LIMIT 1",
      [assignmentId]
    );
    if (existingSubRes.rowCount > 0 && existingSubRes.rows[0].status === "SUBMITTED") {
      throw createHttpError("Penilaian sudah disubmit dan tidak dapat diubah kembali.", 409);
    }

    // Attendance validation: Evaluator must be PRESENT
    const attRes = await client.query(
      "SELECT attendance_status FROM evaluation_period_evaluators WHERE period_id = $1 AND evaluator_id = $2 LIMIT 1",
      [assignment.period_id, assignment.evaluator_id]
    );
    if (attRes.rowCount > 0) {
      const attStatus = attRes.rows[0].attendance_status;
      if (attStatus === "PENDING") {
        throw createHttpError("Evaluator belum dikonfirmasi hadir (status kehadiran: PENDING). Admin harus mengonfirmasi kehadiran sebelum pengisian nilai.", 422);
      }
      if (attStatus === "ABSENT") {
        throw createHttpError("Evaluator berstatus tidak hadir (ABSENT), penilaian tidak dapat diberikan.", 422);
      }
      if (attStatus !== "PRESENT") {
        throw createHttpError("Evaluator belum berstatus PRESENT, penilaian tidak dapat diberikan.", 422);
      }
    } else {
      const peId = buildId("EVA-PEV");
      await client.query(
        `INSERT INTO evaluation_period_evaluators (id, period_id, evaluator_id, group_id, attendance_status)
         VALUES ($1, $2, $3, $4, 'PENDING')
         ON CONFLICT (period_id, evaluator_id) DO NOTHING`,
        [peId, assignment.period_id, assignment.evaluator_id, assignment.group_id || null]
      );
      throw createHttpError("Evaluator belum dikonfirmasi hadir (status kehadiran: PENDING). Admin harus mengonfirmasi kehadiran sebelum pengisian nilai.", 422);
    }

    const targetStatus = String(payload.status || "DRAFT").toUpperCase();
    if (!["DRAFT", "SUBMITTED"].includes(targetStatus)) {
      throw createHttpError("Status evaluasi harus DRAFT atau SUBMITTED.", 400);
    }

    let rawScores = [];
    if (Array.isArray(payload.scores)) {
      rawScores = payload.scores;
    } else if (payload.scores && typeof payload.scores === "object") {
      rawScores = Object.entries(payload.scores).map(([k, val]) => {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          return {
            criteriaKey: k,
            score: val.score,
            notes: val.notes
          };
        }
        return {
          criteriaKey: k,
          score: val
        };
      });
    }

    const strength = payload.strength != null ? String(payload.strength).trim() : null;
    const improvement = payload.improvement != null ? String(payload.improvement).trim() : null;
    const notes = payload.notes != null ? String(payload.notes).trim() : null;

    const scoringVersion = assignment.period_scoring_version || (
      assignment.period_type === "PM_BIWEEKLY" || assignment.period_type === "PM_EVALUATION"
        ? SCORING_VERSIONS.PM_V1_7CRITERIA
        : SCORING_VERSIONS.PRESENTATION_V1_7CRITERIA
    );

    // Fetch active criteria for this scoring version
    let criteriaList = (await client.query(
      "SELECT * FROM evaluation_criteria WHERE scoring_version = $1 AND is_active = TRUE ORDER BY sort_order ASC",
      [scoringVersion]
    )).rows;

    if (criteriaList.length === 0) {
      criteriaList = (await client.query(
        "SELECT * FROM evaluation_criteria WHERE (period_type = 'PM_EVALUATION' OR period_type = 'PM_BIWEEKLY') AND is_active = TRUE ORDER BY sort_order ASC"
      )).rows;
    }
    const criteriaByKey = new Map(criteriaList.map((c) => [c.key, c]));

    // Validate score items
    const scoreMap = new Map();
    const seenKeys = new Set();
    for (const item of rawScores) {
      const key = String(item.criteriaKey || item.criteria_key || item.key || "").trim();
      if (!key) {
        throw createHttpError("Kriteria penilaian tidak boleh kosong.", 400);
      }
      if (seenKeys.has(key)) {
        throw createHttpError(`Duplikat kriteria '${key}' pada penilaian.`, 400);
      }
      seenKeys.add(key);

      if (!criteriaByKey.has(key)) {
        throw createHttpError(`Kriteria '${key}' tidak dikenali untuk versi penilaian ${scoringVersion}.`, 400);
      }

      const numScore = Number(item.score);
      if (item.score == null || item.score === "" || isNaN(numScore) || numScore < 1.0 || numScore > 10.0) {
        throw createHttpError(`Nilai untuk kriteria '${key}' harus berupa angka antara 1.0 dan 10.0.`, 400);
      }

      scoreMap.set(key, {
        criteria: criteriaByKey.get(key),
        score: Math.round(numScore * 100) / 100,
        notes: item.notes ? String(item.notes).trim() : null
      });
    }

    // If SUBMITTED: all criteria for this version are mandatory
    if (targetStatus === "SUBMITTED") {
      for (const criteria of criteriaList) {
        if (!scoreMap.has(criteria.key)) {
          throw createHttpError(`Seluruh kriteria (${criteriaList.length}) wajib diisi sebelum submit (kurang: ${criteria.name}).`, 422);
        }
      }
    }

    // Calculate overall score (average of provided scores)
    let overallScore = null;
    if (scoreMap.size > 0) {
      const sum = Array.from(scoreMap.values()).reduce((acc, curr) => acc + curr.score, 0);
      overallScore = Math.round((sum / scoreMap.size) * 100) / 100;
    }

    let submissionId;
    if (existingSubRes.rowCount > 0) {
      submissionId = existingSubRes.rows[0].id;
      await client.query(
        `
        UPDATE evaluation_submissions
        SET status = $2, overall_score = $3, strength = $4, improvement = $5, notes = $6,
            submitted_at = CASE WHEN $2 = 'SUBMITTED' THEN NOW() ELSE submitted_at END,
            updated_at = NOW()
        WHERE id = $1
        `,
        [submissionId, targetStatus, overallScore, strength, improvement, notes]
      );
    } else {
      submissionId = buildId("EVA-SUB");
      await client.query(
        `
        INSERT INTO evaluation_submissions (
          id, period_id, student_id, evaluator_id, assignment_id, slot_id, status,
          overall_score, strength, improvement, notes, submitted_at
        )
        VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, CASE WHEN $6 = 'SUBMITTED' THEN NOW() ELSE NULL END)
        `,
        [
          submissionId,
          assignment.period_id,
          assignment.student_id,
          assignment.evaluator_id,
          assignmentId,
          targetStatus,
          overallScore,
          strength,
          improvement,
          notes
        ]
      );
    }

    // Save individual score items
    for (const [key, item] of scoreMap.entries()) {
      const scoreItemId = buildId("EVA-SCR");
      await client.query(
        `
        INSERT INTO evaluation_score_items (id, submission_id, criteria_id, criteria_key, score, notes)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (submission_id, criteria_id)
        DO UPDATE SET score = EXCLUDED.score,
                      notes = EXCLUDED.notes,
                      updated_at = NOW()
        `,
        [scoreItemId, submissionId, item.criteria.id, key, item.score, item.notes]
      );
    }

    // Update assignment status
    await client.query(
      "UPDATE evaluation_assignments SET status = $2, updated_at = NOW() WHERE id = $1",
      [assignmentId, targetStatus]
    );

    if (ownsTransaction) await client.query("COMMIT");

    return await getPmAssignmentById(assignmentId, client);
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

async function resetPmEvaluationSubmission(assignmentId, actor, executor = pool) {
  await ensureEvaluationTables(executor);

  if (!actor || !actor.id) {
    throw createHttpError("Autentikasi diperlukan.", 401);
  }

  const isPool = typeof executor?.connect === "function" && typeof executor?.release !== "function";
  const client = isPool ? await executor.connect() : executor;
  const ownsTransaction = isPool;

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const asnRes = await runQuery(
      client,
      `
      SELECT ea.*, ep.status AS period_status, ep.title AS period_title
      FROM evaluation_assignments ea
      JOIN evaluation_periods ep ON ep.id = ea.period_id
      WHERE ea.id = $1
      FOR UPDATE OF ea
      `,
      [assignmentId]
    );

    if (asnRes.rowCount === 0) {
      throw createHttpError("Penugasan evaluasi tidak ditemukan.", 404);
    }
    const assignment = asnRes.rows[0];

    if (assignment.period_status === "CLOSED") {
      throw createHttpError("Periode evaluasi telah ditutup permanen. Nilai tidak dapat diubah atau dihapus.", 409);
    }

    const isOwner = assignment.evaluator_id === actor.id;
    const isOperator = actor.role === "operator";
    if (!isOwner && !isOperator) {
      throw createHttpError("Akses ditolak. Anda tidak berhak menghapus penilaian ini.", 403);
    }

    // Delete individual score items first
    await runQuery(
      client,
      `
      DELETE FROM evaluation_score_items
      WHERE submission_id IN (
        SELECT id FROM evaluation_submissions WHERE assignment_id = $1
      )
      `,
      [assignmentId]
    );

    // Delete submission record
    await runQuery(
      client,
      "DELETE FROM evaluation_submissions WHERE assignment_id = $1",
      [assignmentId]
    );

    // Reset assignment status to PENDING
    await runQuery(
      client,
      "UPDATE evaluation_assignments SET status = 'PENDING', updated_at = NOW() WHERE id = $1",
      [assignmentId]
    );

    if (ownsTransaction) await client.query("COMMIT");

    return await getPmAssignmentById(assignmentId, client);
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

async function dropStudentFromPeriod(periodId, studentId, actor, { reason = "" } = {}, executor = pool) {
  await ensureEvaluationTables(executor);

  if (!actor || !actor.id) {
    throw createHttpError("Autentikasi diperlukan.", 401);
  }

  const isPool = typeof executor?.connect === "function" && typeof executor?.release !== "function";
  const client = isPool ? await executor.connect() : executor;
  const ownsTransaction = isPool;

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const periodRes = await runQuery(
      client,
      "SELECT * FROM evaluation_periods WHERE id = $1 FOR UPDATE",
      [periodId]
    );
    if (periodRes.rowCount === 0) {
      throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
    }
    const period = periodRes.rows[0];

    if (period.status === "CLOSED") {
      throw createHttpError("Periode evaluasi telah ditutup permanen. Mahasiswa tidak dapat dikeluarkan dari periode ini.", 409);
    }

    const student = await resolveStudentRecord(studentId, client);
    if (!student) {
      throw createHttpError("Mahasiswa tidak ditemukan.", 404);
    }

    const isOperator = actor.role === "operator";
    if (!isOperator) {
      const isAssigned = await runQuery(
        client,
        "SELECT 1 FROM evaluation_assignments WHERE period_id = $1 AND student_id = $2 AND evaluator_id = $3 LIMIT 1",
        [periodId, student.id, actor.id]
      );
      if (isAssigned.rowCount === 0) {
        throw createHttpError("Akses ditolak. Anda tidak berhak mengeluarkan mahasiswa ini.", 403);
      }
    }

    // 1. Delete score items and submissions for this student in this period
    await runQuery(
      client,
      `
      DELETE FROM evaluation_score_items
      WHERE submission_id IN (
        SELECT id FROM evaluation_submissions
        WHERE period_id = $1 AND student_id = $2
      )
      `,
      [periodId, student.id]
    );

    await runQuery(
      client,
      "DELETE FROM evaluation_submissions WHERE period_id = $1 AND student_id = $2",
      [periodId, student.id]
    );

    // 2. Delete assignments for this student in this period
    const delAsnRes = await runQuery(
      client,
      "DELETE FROM evaluation_assignments WHERE period_id = $1 AND student_id = $2 RETURNING id",
      [periodId, student.id]
    );

    // 3. Clean up manual student mapping in group if present
    if (period.group_id) {
      await runQuery(
        client,
        "DELETE FROM evaluation_group_students WHERE group_id = $1 AND student_id = $2",
        [period.group_id, student.id]
      );
    }

    if (ownsTransaction) await client.query("COMMIT");

    return {
      success: true,
      message: `Mahasiswa ${student.name} berhasil dikeluarkan dari penilaian periode ini.`,
      studentId: student.id,
      studentName: student.name,
      periodId: period.id,
      deletedAssignmentsCount: delAsnRes.rowCount
    };
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

async function dropPmAssignment(assignmentId, actor, { reason = "" } = {}, executor = pool) {
  await ensureEvaluationTables(executor);

  if (!actor || !actor.id) {
    throw createHttpError("Autentikasi diperlukan.", 401);
  }

  const asnRes = await runQuery(
    executor,
    "SELECT period_id, student_id FROM evaluation_assignments WHERE id = $1 LIMIT 1",
    [assignmentId]
  );
  if (asnRes.rowCount === 0) {
    throw createHttpError("Penugasan evaluasi tidak ditemukan.", 404);
  }

  const assignment = asnRes.rows[0];
  return await dropStudentFromPeriod(assignment.period_id, assignment.student_id, actor, { reason }, executor);
}

// =============================================================================
// PRESENTATION SESSIONS
// =============================================================================

async function listPresentationSessions(periodId, executor = query) {
  await ensureEvaluationTables(executor);
  if (!periodId) throw createHttpError("periodId wajib diisi.", 400);

  const result = await runQuery(
    executor,
    `
    SELECT ps.*,
           (SELECT COUNT(*)::int FROM presentation_slots slot WHERE slot.session_id = ps.id) AS total_slots,
           (SELECT COUNT(*)::int FROM presentation_evaluators pe WHERE pe.session_id = ps.id) AS total_evaluators
    FROM presentation_sessions ps
    WHERE ps.period_id = $1
    ORDER BY ps.session_date ASC, ps.start_time ASC NULLS LAST
    `,
    [periodId]
  );
  return result.rows;
}

async function getPresentationSessionById(sessionId, executor = query) {
  await ensureEvaluationTables(executor);
  const result = await runQuery(
    executor,
    `
    SELECT ps.*, ep.status AS period_status, ep.title AS period_title
    FROM presentation_sessions ps
    JOIN evaluation_periods ep ON ep.id = ps.period_id
    WHERE ps.id = $1
    LIMIT 1
    `,
    [sessionId]
  );
  if (result.rowCount === 0) return null;
  const session = result.rows[0];

  const evaluators = await runQuery(
    executor,
    `
    SELECT pe.*, u.name AS evaluator_name, u.role AS user_role, u.email
    FROM presentation_evaluators pe
    JOIN users u ON u.id = pe.evaluator_id
    WHERE pe.session_id = $1
    ORDER BY u.name ASC
    `,
    [sessionId]
  );
  session.evaluators = evaluators.rows;

  return session;
}

async function createPresentationSession(periodId, payload = {}, createdBy = null, executor = query) {
  await ensureEvaluationTables(executor);
  const period = await getEvaluationPeriodById(periodId, executor);
  if (!period) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);
  if (period.status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  const title = String(payload.title || "").trim();
  const sessionDate = normalizeIsoDate(payload.sessionDate || payload.session_date);
  const startTime = payload.startTime || payload.start_time || null;
  const endTime = payload.endTime || payload.end_time || null;
  const location = payload.location ? String(payload.location).trim() : null;
  const notes = payload.notes ? String(payload.notes).trim() : null;

  if (!title) throw createHttpError("Judul sesi presentasi wajib diisi.", 400);

  const id = buildId("PRS-SES");
  const result = await runQuery(
    executor,
    `
    INSERT INTO presentation_sessions (
      id, period_id, title, session_date, start_time, end_time, location, notes, created_by
    )
    VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9)
    RETURNING *
    `,
    [id, periodId, title, sessionDate, startTime, endTime, location, notes, createdBy]
  );

  return result.rows[0];
}

async function updatePresentationSession(sessionId, payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const session = await getPresentationSessionById(sessionId, executor);
  if (!session) throw createHttpError("Sesi presentasi tidak ditemukan.", 404);
  if (session.period_status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  const title = payload.title !== undefined ? String(payload.title).trim() : session.title;
  const sessionDate = payload.sessionDate || payload.session_date
    ? normalizeIsoDate(payload.sessionDate || payload.session_date)
    : session.session_date;
  const startTime = payload.startTime !== undefined ? payload.startTime : session.start_time;
  const endTime = payload.endTime !== undefined ? payload.endTime : session.end_time;
  const location = payload.location !== undefined ? (payload.location ? String(payload.location).trim() : null) : session.location;
  const notes = payload.notes !== undefined ? (payload.notes ? String(payload.notes).trim() : null) : session.notes;

  const result = await runQuery(
    executor,
    `
    UPDATE presentation_sessions
    SET title = $2, session_date = $3::date, start_time = $4, end_time = $5, location = $6, notes = $7, updated_at = NOW()
    WHERE id = $1
    RETURNING *
    `,
    [sessionId, title, sessionDate, startTime, endTime, location, notes]
  );

  return result.rows[0];
}

async function deletePresentationSession(sessionId, executor = query) {
  await ensureEvaluationTables(executor);
  const session = await getPresentationSessionById(sessionId, executor);
  if (!session) throw createHttpError("Sesi presentasi tidak ditemukan.", 404);
  if (session.period_status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  await runQuery(executor, "DELETE FROM presentation_sessions WHERE id = $1", [sessionId]);
  return { id: sessionId, message: "Sesi presentasi berhasil dihapus." };
}

// =============================================================================
// PRESENTATION EVALUATORS
// =============================================================================

async function addPresentationEvaluator(sessionId, payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const session = await getPresentationSessionById(sessionId, executor);
  if (!session) throw createHttpError("Sesi presentasi tidak ditemukan.", 404);
  if (session.period_status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  const evaluatorId = String(payload.evaluatorId || payload.evaluator_id || "").trim();
  if (!evaluatorId) throw createHttpError("evaluatorId wajib diisi.", 400);

  const role = payload.role ? String(payload.role).trim() : null;
  const isPresent = payload.isPresent !== undefined ? Boolean(payload.isPresent) : true;
  const notes = payload.notes ? String(payload.notes).trim() : null;

  const id = buildId("PRS-EVL");
  const result = await runQuery(
    executor,
    `
    INSERT INTO presentation_evaluators (id, session_id, evaluator_id, role, is_present, notes)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (session_id, evaluator_id)
    DO UPDATE SET role = EXCLUDED.role, is_present = EXCLUDED.is_present, notes = EXCLUDED.notes
    RETURNING *
    `,
    [id, sessionId, evaluatorId, role, isPresent, notes]
  );

  return result.rows[0];
}

async function updatePresentationEvaluator(id, payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const result = await runQuery(
    executor,
    `
    UPDATE presentation_evaluators pe
    SET is_present = COALESCE($2, is_present),
        role = COALESCE($3, role),
        notes = COALESCE($4, notes)
    FROM presentation_sessions ps
    JOIN evaluation_periods ep ON ep.id = ps.period_id
    WHERE pe.id = $1 AND ps.id = pe.session_id AND ep.status <> 'CLOSED'
    RETURNING pe.*
    `,
    [
      id,
      payload.isPresent !== undefined ? Boolean(payload.isPresent) : null,
      payload.role !== undefined ? String(payload.role).trim() : null,
      payload.notes !== undefined ? String(payload.notes).trim() : null
    ]
  );

  if (result.rowCount === 0) {
    throw createHttpError("Evaluator tidak ditemukan atau periode sudah ditutup.", 404);
  }
  return result.rows[0];
}

async function removePresentationEvaluator(id, executor = query) {
  await ensureEvaluationTables(executor);
  const result = await runQuery(
    executor,
    `
    DELETE FROM presentation_evaluators pe
    USING presentation_sessions ps, evaluation_periods ep
    WHERE pe.id = $1 AND ps.id = pe.session_id AND ep.id = ps.period_id AND ep.status <> 'CLOSED'
    RETURNING pe.id
    `,
    [id]
  );
  if (result.rowCount === 0) {
    throw createHttpError("Evaluator tidak ditemukan atau periode sudah ditutup.", 404);
  }
  return { id, message: "Evaluator sesi presentasi berhasil dihapus." };
}

// =============================================================================
// PRESENTATION SLOTS
// =============================================================================

async function listPresentationSlots(sessionId, executor = query) {
  await ensureEvaluationTables(executor);
  if (!sessionId) throw createHttpError("sessionId wajib diisi.", 400);

  const result = await runQuery(
    executor,
    `
    SELECT slot.*,
           s.nim, u.name AS student_name,
           (
             SELECT COUNT(*)::int
             FROM evaluation_submissions sub
             WHERE sub.slot_id = slot.id AND sub.status = 'SUBMITTED'
           ) AS submitted_evaluators_count,
           (
             SELECT ROUND(AVG(sub.overall_score)::numeric, 2)
             FROM evaluation_submissions sub
             WHERE sub.slot_id = slot.id AND sub.status = 'SUBMITTED'
           ) AS average_score
    FROM presentation_slots slot
    JOIN students s ON s.id = slot.student_id
    JOIN users u ON u.id = s.user_id
    WHERE slot.session_id = $1
    ORDER BY slot.slot_order ASC, slot.start_time ASC NULLS LAST
    `,
    [sessionId]
  );

  return result.rows.map((row) => {
    // ABSENT status: score must NOT be 0 or populated; it must be null!
    if (row.status === "ABSENT") {
      row.average_score = null;
    }
    return row;
  });
}

async function getPresentationSlotById(slotId, executor = query) {
  await ensureEvaluationTables(executor);
  const result = await runQuery(
    executor,
    `
    SELECT slot.*,
           ps.title AS session_title, ps.session_date,
           ep.id AS period_id, ep.title AS period_title, ep.status AS period_status,
           s.nim, u.name AS student_name,
           (
             SELECT COUNT(*)::int
             FROM evaluation_submissions sub
             WHERE sub.slot_id = slot.id AND sub.status = 'SUBMITTED'
           ) AS submitted_evaluators_count,
           (
             SELECT ROUND(AVG(sub.overall_score)::numeric, 2)
             FROM evaluation_submissions sub
             WHERE sub.slot_id = slot.id AND sub.status = 'SUBMITTED'
           ) AS average_score
    FROM presentation_slots slot
    JOIN presentation_sessions ps ON ps.id = slot.session_id
    JOIN evaluation_periods ep ON ep.id = ps.period_id
    JOIN students s ON s.id = slot.student_id
    JOIN users u ON u.id = s.user_id
    WHERE slot.id = $1
    LIMIT 1
    `,
    [slotId]
  );
  if (result.rowCount === 0) return null;
  const slot = result.rows[0];
  if (slot.status === "ABSENT") {
    slot.average_score = null;
  }
  return slot;
}

async function createPresentationSlot(sessionId, payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const session = await getPresentationSessionById(sessionId, executor);
  if (!session) throw createHttpError("Sesi presentasi tidak ditemukan.", 404);
  if (session.period_status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  const studentId = await resolveStudentId(payload.studentId || payload.student_id);
  if (!studentId) throw createHttpError("Mahasiswa tidak ditemukan.", 404);

  const slotOrder = Number(payload.slotOrder || payload.slot_order || 1);
  const startTime = payload.startTime || payload.start_time || null;
  const endTime = payload.endTime || payload.end_time || null;
  const topic = payload.topic ? String(payload.topic).trim() : null;
  const notes = payload.notes ? String(payload.notes).trim() : null;
  const status = String(payload.status || "SCHEDULED").toUpperCase();

  const VALID_SLOT_STATUSES = ["SCHEDULED", "PRESENTING", "COMPLETED", "ABSENT", "RESCHEDULED"];
  if (!VALID_SLOT_STATUSES.includes(status)) {
    throw createHttpError(`Status slot harus salah satu dari: ${VALID_SLOT_STATUSES.join(", ")}.`, 400);
  }

  // Look up division snapshot if available
  let divisionId = payload.divisionId || payload.division_id || null;
  let divisionName = payload.divisionName || payload.division_name || null;
  let projectId = payload.projectId || payload.project_id || null;

  if (!divisionId || !divisionName) {
    const memRes = await runQuery(
      executor,
      `
      SELECT rm.project_id, rm.division_id, rd.name AS division_name
      FROM research_memberships rm
      JOIN students s ON s.user_id = rm.user_id
      LEFT JOIN research_divisions rd ON rd.id = rm.division_id
      WHERE s.id = $1 AND rm.status = 'Aktif'
      LIMIT 1
      `,
      [studentId]
    );
    if (memRes.rowCount > 0) {
      divisionId = divisionId || memRes.rows[0].division_id;
      divisionName = divisionName || memRes.rows[0].division_name;
      projectId = projectId || memRes.rows[0].project_id;
    }
  }

  const id = buildId("PRS-SLT");
  const result = await runQuery(
    executor,
    `
    INSERT INTO presentation_slots (
      id, session_id, student_id, slot_order, start_time, end_time, status,
      division_id, division_name, project_id, topic, notes
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    ON CONFLICT (session_id, student_id)
    DO UPDATE SET slot_order = EXCLUDED.slot_order,
                  start_time = EXCLUDED.start_time,
                  end_time = EXCLUDED.end_time,
                  status = EXCLUDED.status,
                  topic = EXCLUDED.topic,
                  notes = EXCLUDED.notes,
                  updated_at = NOW()
    RETURNING *
    `,
    [id, sessionId, studentId, slotOrder, startTime, endTime, status, divisionId, divisionName, projectId, topic, notes]
  );

  return result.rows[0];
}

async function updatePresentationSlot(slotId, payload = {}, executor = query) {
  await ensureEvaluationTables(executor);
  const slot = await getPresentationSlotById(slotId, executor);
  if (!slot) throw createHttpError("Slot presentasi tidak ditemukan.", 404);
  if (slot.period_status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  const slotOrder = payload.slotOrder !== undefined ? Number(payload.slotOrder) : slot.slot_order;
  const startTime = payload.startTime !== undefined ? payload.startTime : slot.start_time;
  const endTime = payload.endTime !== undefined ? payload.endTime : slot.end_time;
  const topic = payload.topic !== undefined ? (payload.topic ? String(payload.topic).trim() : null) : slot.topic;
  const notes = payload.notes !== undefined ? (payload.notes ? String(payload.notes).trim() : null) : slot.notes;

  const result = await runQuery(
    executor,
    `
    UPDATE presentation_slots
    SET slot_order = $2, start_time = $3, end_time = $4, topic = $5, notes = $6, updated_at = NOW()
    WHERE id = $1
    RETURNING *
    `,
    [slotId, slotOrder, startTime, endTime, topic, notes]
  );

  return result.rows[0];
}

async function updatePresentationSlotStatus(slotId, status, executor = query) {
  await ensureEvaluationTables(executor);
  const slot = await getPresentationSlotById(slotId, executor);
  if (!slot) throw createHttpError("Slot presentasi tidak ditemukan.", 404);
  if (slot.period_status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  const normalizedStatus = String(status || "").trim().toUpperCase();
  const VALID_STATUSES = ["SCHEDULED", "PRESENTING", "COMPLETED", "ABSENT", "RESCHEDULED"];
  if (!VALID_STATUSES.includes(normalizedStatus)) {
    throw createHttpError(`Status slot harus salah satu dari: ${VALID_STATUSES.join(", ")}.`, 400);
  }

  const result = await runQuery(
    executor,
    `
    UPDATE presentation_slots
    SET status = $2, updated_at = NOW()
    WHERE id = $1
    RETURNING *
    `,
    [slotId, normalizedStatus]
  );

  return result.rows[0];
}

async function deletePresentationSlot(slotId, executor = query) {
  await ensureEvaluationTables(executor);
  const slot = await getPresentationSlotById(slotId, executor);
  if (!slot) throw createHttpError("Slot presentasi tidak ditemukan.", 404);
  if (slot.period_status === "CLOSED") {
    throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
  }

  await runQuery(executor, "DELETE FROM presentation_slots WHERE id = $1", [slotId]);
  return { id: slotId, message: "Slot presentasi berhasil dihapus." };
}

// =============================================================================
// SUBMISSION: MONTHLY PRESENTATION EVALUATION (Independent Evaluators)
// =============================================================================

async function getPresentationSlotMyEvaluation(slotId, evaluatorId, executor = query) {
  await ensureEvaluationTables(executor);
  const subRes = await runQuery(
    executor,
    `
    SELECT es.*, u.name AS evaluator_name
    FROM evaluation_submissions es
    JOIN users u ON u.id = es.evaluator_id
    WHERE es.slot_id = $1 AND es.evaluator_id = $2
    LIMIT 1
    `,
    [slotId, evaluatorId]
  );

  if (subRes.rowCount === 0) return null;
  const submission = subRes.rows[0];
  const mapped = mapSubmissionRow(submission);

  const scores = await runQuery(
    executor,
    `
    SELECT esi.*, ec.name AS criteria_name, ec.description AS criteria_description, ec.sort_order
    FROM evaluation_score_items esi
    JOIN evaluation_criteria ec ON ec.id = esi.criteria_id
    WHERE esi.submission_id = $1
    ORDER BY ec.sort_order ASC
    `,
    [submission.id]
  );
  mapped.scores = scores.rows.map(mapScoreItemRow);

  return mapped;
}

async function getPresentationSlotEvaluations(slotId, executor = query) {
  await ensureEvaluationTables(executor);
  const slot = await getPresentationSlotById(slotId, executor);
  if (!slot) throw createHttpError("Slot presentasi tidak ditemukan.", 404);

  const subRes = await runQuery(
    executor,
    `
    SELECT es.*, u.name AS evaluator_name, u.role AS evaluator_role
    FROM evaluation_submissions es
    JOIN users u ON u.id = es.evaluator_id
    WHERE es.slot_id = $1
    ORDER BY u.name ASC
    `,
    [slotId]
  );

  const submissions = [];
  for (const sub of subRes.rows) {
    const mapped = mapSubmissionRow(sub);
    const scores = await runQuery(
      executor,
      `
      SELECT esi.*, ec.name AS criteria_name, ec.sort_order
      FROM evaluation_score_items esi
      JOIN evaluation_criteria ec ON ec.id = esi.criteria_id
      WHERE esi.submission_id = $1
      ORDER BY ec.sort_order ASC
      `,
      [sub.id]
    );
    mapped.scores = scores.rows.map(mapScoreItemRow);
    submissions.push(mapped);
  }

  // Aggregate only from SUBMITTED submissions
  const submittedSubs = submissions.filter((s) => s.status === "SUBMITTED" && s.overallScore != null);
  let presentationScore = null;
  if (slot.status !== "ABSENT" && submittedSubs.length > 0) {
    const sum = submittedSubs.reduce((acc, curr) => acc + Number(curr.overallScore), 0);
    presentationScore = Math.round((sum / submittedSubs.length) * 100) / 100;
  }

  return {
    slot,
    submissions,
    evaluations: submissions,
    evaluatorCount: submissions.length,
    submittedCount: submittedSubs.length,
    presentationScore
  };
}

async function savePresentationEvaluationSubmission(slotId, evaluatorId, payload = {}, executor = pool) {
  await ensureEvaluationTables(executor);
  const client = typeof executor.connect === "function" ? await executor.connect() : executor;
  const ownsTransaction = typeof executor.connect === "function";

  try {
    if (ownsTransaction) await client.query("BEGIN");

    const slotRes = await client.query(
      `
      SELECT slot.*, ps.id AS session_id, ep.id AS period_id, ep.status AS period_status, ep.type AS period_type, ep.scoring_version AS period_scoring_version
      FROM presentation_slots slot
      JOIN presentation_sessions ps ON ps.id = slot.session_id
      JOIN evaluation_periods ep ON ep.id = ps.period_id
      WHERE slot.id = $1
      FOR UPDATE OF slot
      `,
      [slotId]
    );

    if (slotRes.rowCount === 0) throw createHttpError("Slot presentasi tidak ditemukan.", 404);
    const slot = slotRes.rows[0];

    if (slot.period_status === "CLOSED") {
      throw createHttpError("Periode evaluasi sudah ditutup dan tidak dapat diubah.", 409);
    }

    if (slot.status === "ABSENT") {
      throw createHttpError("Mahasiswa berstatus tidak hadir (ABSENT), penilaian tidak dapat diberikan.", 400);
    }

    const targetStatus = String(payload.status || "DRAFT").toUpperCase();
    if (!["DRAFT", "SUBMITTED"].includes(targetStatus)) {
      throw createHttpError("Status evaluasi harus DRAFT atau SUBMITTED.", 400);
    }

    let rawScores = [];
    if (Array.isArray(payload.scores)) {
      rawScores = payload.scores;
    } else if (payload.scores && typeof payload.scores === "object") {
      rawScores = Object.entries(payload.scores).map(([k, val]) => {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          return {
            criteriaKey: k,
            score: val.score,
            notes: val.notes
          };
        }
        return {
          criteriaKey: k,
          score: val
        };
      });
    }

    const strength = payload.strength != null ? String(payload.strength).trim() : null;
    const improvement = payload.improvement != null ? String(payload.improvement).trim() : null;
    const notes = payload.notes != null ? String(payload.notes).trim() : null;

    const scoringVersion = slot.period_scoring_version || SCORING_VERSIONS.PRESENTATION_V1_7CRITERIA;

    // Fetch active criteria for this scoring version
    let criteriaList = (await client.query(
      "SELECT * FROM evaluation_criteria WHERE scoring_version = $1 AND is_active = TRUE ORDER BY sort_order ASC",
      [scoringVersion]
    )).rows;

    if (criteriaList.length === 0) {
      criteriaList = (await client.query(
        "SELECT * FROM evaluation_criteria WHERE period_type = 'MONTHLY_PRESENTATION' AND is_active = TRUE ORDER BY sort_order ASC"
      )).rows;
    }
    const criteriaByKey = new Map(criteriaList.map((c) => [c.key, c]));

    const scoreMap = new Map();
    const seenKeys = new Set();
    for (const item of rawScores) {
      const key = String(item.criteriaKey || item.criteria_key || item.key || "").trim();
      if (!key) {
        throw createHttpError("Kriteria penilaian tidak boleh kosong.", 400);
      }
      if (seenKeys.has(key)) {
        throw createHttpError(`Duplikat kriteria '${key}' pada penilaian.`, 400);
      }
      seenKeys.add(key);

      if (!criteriaByKey.has(key)) {
        throw createHttpError(`Kriteria '${key}' tidak dikenali untuk versi penilaian ${scoringVersion}.`, 400);
      }

      const numScore = Number(item.score);
      if (item.score == null || item.score === "" || isNaN(numScore) || numScore < 1.0 || numScore > 10.0) {
        throw createHttpError(`Nilai untuk kriteria '${key}' harus berupa angka antara 1.0 dan 10.0.`, 400);
      }

      scoreMap.set(key, {
        criteria: criteriaByKey.get(key),
        score: Math.round(numScore * 100) / 100,
        notes: item.notes ? String(item.notes).trim() : null
      });
    }

    // If SUBMITTED: all criteria for this version are mandatory
    if (targetStatus === "SUBMITTED") {
      for (const criteria of criteriaList) {
        if (!scoreMap.has(criteria.key)) {
          throw createHttpError(`Seluruh kriteria (${criteriaList.length}) wajib diisi sebelum submit (kurang: ${criteria.name}).`, 422);
        }
      }
    }

    let overallScore = null;
    if (scoreMap.size > 0) {
      const sum = Array.from(scoreMap.values()).reduce((acc, curr) => acc + curr.score, 0);
      overallScore = Math.round((sum / scoreMap.size) * 100) / 100;
    }

    // Independent submission per evaluator (UNIQUE per slot_id, evaluator_id)
    const existingSubRes = await client.query(
      "SELECT id FROM evaluation_submissions WHERE slot_id = $1 AND evaluator_id = $2 LIMIT 1",
      [slotId, evaluatorId]
    );

    let submissionId;
    if (existingSubRes.rowCount > 0) {
      submissionId = existingSubRes.rows[0].id;
      await client.query(
        `
        UPDATE evaluation_submissions
        SET status = $2, overall_score = $3, strength = $4, improvement = $5, notes = $6,
            submitted_at = CASE WHEN $2 = 'SUBMITTED' THEN NOW() ELSE submitted_at END,
            updated_at = NOW()
        WHERE id = $1
        `,
        [submissionId, targetStatus, overallScore, strength, improvement, notes]
      );
    } else {
      submissionId = buildId("EVA-SUB");
      await client.query(
        `
        INSERT INTO evaluation_submissions (
          id, period_id, student_id, evaluator_id, assignment_id, slot_id, status,
          overall_score, strength, improvement, notes, submitted_at
        )
        VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9, $10, CASE WHEN $6 = 'SUBMITTED' THEN NOW() ELSE NULL END)
        `,
        [
          submissionId,
          slot.period_id,
          slot.student_id,
          evaluatorId,
          slotId,
          targetStatus,
          overallScore,
          strength,
          improvement,
          notes
        ]
      );
    }

    for (const [key, item] of scoreMap.entries()) {
      const scoreItemId = buildId("EVA-SCR");
      await client.query(
        `
        INSERT INTO evaluation_score_items (id, submission_id, criteria_id, criteria_key, score, notes)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (submission_id, criteria_id)
        DO UPDATE SET score = EXCLUDED.score,
                      notes = EXCLUDED.notes,
                      updated_at = NOW()
        `,
        [scoreItemId, submissionId, item.criteria.id, key, item.score, item.notes]
      );
    }

    if (ownsTransaction) await client.query("COMMIT");

    return await getPresentationSlotMyEvaluation(slotId, evaluatorId, client);
  } catch (error) {
    if (ownsTransaction) await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (ownsTransaction) client.release();
  }
}

// =============================================================================
// PROGRESS & RECAP
// =============================================================================

async function getEvaluationPeriodProgress(periodId, executor = query) {
  await ensureEvaluationTables(executor);
  const period = await getEvaluationPeriodById(periodId, executor);
  if (!period) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);

  if (period.type === "PM_EVALUATION" || period.type === "PM_BIWEEKLY") {
    const summaryRes = await runQuery(
      executor,
      `
      SELECT
        COUNT(*)::int AS total_assignments,
        COUNT(DISTINCT ea.student_id)::int AS unique_students,
        COUNT(CASE WHEN ea.status = 'SUBMITTED' THEN 1 END)::int AS submitted_count,
        COUNT(CASE WHEN ea.status = 'DRAFT' THEN 1 END)::int AS draft_count,
        COUNT(CASE WHEN ea.status = 'PENDING' THEN 1 END)::int AS pending_count
      FROM evaluation_assignments ea
      WHERE ea.period_id = $1
      `,
      [periodId]
    );

    const evaluatorsSummaryRes = await runQuery(
      executor,
      `
      SELECT
        COUNT(*)::int AS total_evaluators,
        COUNT(CASE WHEN epe.attendance_status = 'PRESENT' THEN 1 END)::int AS present_evaluators,
        COUNT(CASE WHEN epe.attendance_status = 'ABSENT' THEN 1 END)::int AS absent_evaluators,
        COUNT(CASE WHEN epe.attendance_status = 'PENDING' THEN 1 END)::int AS pending_evaluators
      FROM evaluation_period_evaluators epe
      WHERE epe.period_id = $1
      `,
      [periodId]
    );

    const evaluatorsList = await listPeriodEvaluators(periodId, executor);

    const divisionRes = await runQuery(
      executor,
      `
      SELECT
        COALESCE(ea.group_name, ea.division_name, 'Tanpa Divisi') AS division_name,
        COUNT(*)::int AS total,
        COUNT(CASE WHEN ea.status = 'SUBMITTED' THEN 1 END)::int AS submitted,
        COUNT(CASE WHEN ea.status = 'DRAFT' THEN 1 END)::int AS draft,
        COUNT(CASE WHEN ea.status = 'PENDING' THEN 1 END)::int AS pending
      FROM evaluation_assignments ea
      WHERE ea.period_id = $1
      GROUP BY COALESCE(ea.group_name, ea.division_name, 'Tanpa Divisi')
      ORDER BY division_name ASC NULLS LAST
      `,
      [periodId]
    );

    const summary = summaryRes.rows[0];
    const evSummary = evaluatorsSummaryRes.rows[0] || {};
    const total = summary.total_assignments || 0;
    const submitted = summary.submitted_count || 0;
    const progressPct = total > 0 ? Math.round((submitted / total) * 100) : 0;

    return {
      period,
      summary: {
        totalAssignments: total,
        uniqueStudents: summary.unique_students || 0,
        totalEvaluators: evSummary.total_evaluators || 0,
        presentEvaluators: evSummary.present_evaluators || 0,
        absentEvaluators: evSummary.absent_evaluators || 0,
        pendingEvaluators: evSummary.pending_evaluators || 0,
        submittedCount: submitted,
        draftCount: summary.draft_count,
        pendingCount: summary.pending_count,
        progressPct
      },
      evaluators: evaluatorsList,
      divisionBreakdown: divisionRes.rows
    };
  } else {
    // MONTHLY_PRESENTATION
    const slotSummaryRes = await runQuery(
      executor,
      `
      SELECT
        COUNT(*)::int AS total_slots,
        COUNT(CASE WHEN slot.status = 'COMPLETED' THEN 1 END)::int AS completed_count,
        COUNT(CASE WHEN slot.status = 'PRESENTING' THEN 1 END)::int AS presenting_count,
        COUNT(CASE WHEN slot.status = 'SCHEDULED' THEN 1 END)::int AS scheduled_count,
        COUNT(CASE WHEN slot.status = 'ABSENT' THEN 1 END)::int AS absent_count,
        COUNT(CASE WHEN slot.status = 'RESCHEDULED' THEN 1 END)::int AS rescheduled_count
      FROM presentation_slots slot
      JOIN presentation_sessions ps ON ps.id = slot.session_id
      WHERE ps.period_id = $1
      `,
      [periodId]
    );

    const submissionSummaryRes = await runQuery(
      executor,
      `
      SELECT
        COUNT(*)::int AS total_submissions,
        COUNT(CASE WHEN es.status = 'SUBMITTED' THEN 1 END)::int AS submitted_evaluations,
        COUNT(CASE WHEN es.status = 'DRAFT' THEN 1 END)::int AS draft_evaluations
      FROM evaluation_submissions es
      WHERE es.period_id = $1 AND es.slot_id IS NOT NULL
      `,
      [periodId]
    );

    const slotSummary = slotSummaryRes.rows[0];
    const subSummary = submissionSummaryRes.rows[0];
    const totalSlots = slotSummary.total_slots || 0;
    const completed = slotSummary.completed_count || 0;
    const progressPct = totalSlots > 0 ? Math.round((completed / totalSlots) * 100) : 0;

    return {
      period,
      slotsSummary: {
        totalSlots,
        completedCount: completed,
        presentingCount: slotSummary.presenting_count,
        scheduledCount: slotSummary.scheduled_count,
        absentCount: slotSummary.absent_count,
        rescheduledCount: slotSummary.rescheduled_count,
        progressPct
      },
      evaluationsSummary: {
        totalEvaluations: subSummary.total_submissions || 0,
        submittedCount: subSummary.submitted_evaluations || 0,
        draftCount: subSummary.draft_evaluations || 0
      }
    };
  }
}

async function getEvaluationPeriodRecap(periodId, executor = query) {
  await ensureEvaluationTables(executor);
  const period = await getEvaluationPeriodById(periodId, executor);
  if (!period) throw createHttpError("Periode evaluasi tidak ditemukan.", 404);

  if (period.type === "PM_EVALUATION" || period.type === "PM_BIWEEKLY") {
    const rows = await runQuery(
      executor,
      `
      SELECT ea.id AS assignment_id, ea.period_id, ea.student_id, ea.evaluator_id,
             ea.group_id, ea.group_name,
             COALESCE(ea.group_name, ea.division_name, 'Tanpa Divisi') AS division_name,
             ea.status AS assignment_status,
             s.nim, u_student.name AS student_name,
             u_evaluator.name AS evaluator_name,
             COALESCE(epe.attendance_status, 'PENDING') AS attendance_status,
             es.id AS submission_id,
             es.status AS submission_status,
             es.overall_score,
             es.strength,
             es.improvement,
             es.notes,
             es.submitted_at
      FROM evaluation_assignments ea
      JOIN students s ON s.id = ea.student_id
      JOIN users u_student ON u_student.id = s.user_id
      JOIN users u_evaluator ON u_evaluator.id = ea.evaluator_id
      LEFT JOIN evaluation_period_evaluators epe ON epe.period_id = ea.period_id AND epe.evaluator_id = ea.evaluator_id
      LEFT JOIN evaluation_submissions es ON es.assignment_id = ea.id
      WHERE ea.period_id = $1
      ORDER BY ea.division_name ASC NULLS LAST, u_student.name ASC, u_evaluator.name ASC
      `,
      [periodId]
    );

    const studentMap = new Map();
    for (const row of rows.rows) {
      if (!studentMap.has(row.student_id)) {
        studentMap.set(row.student_id, {
          studentId: row.student_id,
          studentName: row.student_name,
          nim: row.nim,
          groupId: row.group_id || null,
          groupName: row.group_name || null,
          divisionName: row.division_name || "Tanpa Divisi",
          evaluations: []
        });
      }
      studentMap.get(row.student_id).evaluations.push({
        assignmentId: row.assignment_id,
        evaluatorId: row.evaluator_id,
        evaluatorName: row.evaluator_name,
        attendanceStatus: row.attendance_status,
        assignmentStatus: row.assignment_status,
        submissionId: row.submission_id,
        submissionStatus: row.submission_status || row.assignment_status || "PENDING",
        overallScore: row.overall_score != null ? Number(row.overall_score) : null,
        strength: row.strength || null,
        improvement: row.improvement || null,
        notes: row.notes || null,
        submittedAt: row.submitted_at || null
      });
    }

    const items = [];
    for (const [studentId, item] of studentMap.entries()) {
      const evals = item.evaluations;
      const totalEvaluators = evals.length;
      const presentEvaluators = evals.filter((e) => e.attendanceStatus === "PRESENT").length;
      const absentEvaluators = evals.filter((e) => e.attendanceStatus === "ABSENT").length;
      const pendingEvaluators = evals.filter((e) => e.attendanceStatus === "PENDING").length;

      // Only consider submissions from PRESENT PMs that are SUBMITTED
      const presentSubmitted = evals.filter((e) => e.attendanceStatus === "PRESENT" && e.submissionStatus === "SUBMITTED" && e.overallScore != null);
      const submittedScores = presentSubmitted.map((e) => e.overallScore);
      const avgScore = calculateAverageScore(submittedScores);

      let status = "INCOMPLETE";
      let finalScore = null;
      let provisionalScore = null;

      if (totalEvaluators > 0 && absentEvaluators === totalEvaluators) {
        status = "EXEMPT";
        finalScore = null;
        provisionalScore = null;
      } else if (pendingEvaluators === 0 && presentEvaluators > 0 && presentSubmitted.length === presentEvaluators) {
        status = "FINAL";
        finalScore = avgScore;
        provisionalScore = avgScore;
      } else if (presentSubmitted.length > 0) {
        status = "PROVISIONAL";
        finalScore = null;
        provisionalScore = avgScore;
      } else {
        status = "INCOMPLETE";
        finalScore = null;
        provisionalScore = null;
      }

      const primaryEval = presentSubmitted[0] || evals[0] || {};

      items.push({
        studentId: item.studentId,
        studentName: item.studentName,
        nim: item.nim,
        groupId: item.groupId,
        groupName: item.groupName,
        divisionName: item.divisionName,
        status, // FINAL, PROVISIONAL, INCOMPLETE, EXEMPT
        finalScore,
        provisionalScore,
        totalEvaluators,
        presentEvaluators,
        absentEvaluators,
        pendingEvaluators,
        submittedCount: presentSubmitted.length,
        evaluations: evals,

        // Flat fields for backwards-compatibility:
        assignmentId: primaryEval.assignmentId,
        evaluatorName: evals.map((e) => e.evaluatorName).join(", "),
        assignmentStatus: status === "FINAL" ? "SUBMITTED" : (primaryEval.assignmentStatus || "PENDING"),
        submissionStatus: status === "FINAL" ? "SUBMITTED" : (primaryEval.submissionStatus || "PENDING"),
        overallScore: finalScore != null ? finalScore : provisionalScore,
        strength: evals.map((e) => e.strength).filter(Boolean).join("; ") || null,
        improvement: evals.map((e) => e.improvement).filter(Boolean).join("; ") || null,
        notes: evals.map((e) => e.notes).filter(Boolean).join("; ") || null,
        submittedAt: primaryEval.submittedAt || null
      });
    }

    return {
      period,
      items,
      students: items
    };
  } else {
    // MONTHLY_PRESENTATION
    const slotsRes = await runQuery(
      executor,
      `
      SELECT slot.id AS slot_id, slot.session_id, slot.student_id, slot.status AS slot_status,
             slot.slot_order, slot.topic, slot.division_name,
             ps.title AS session_title, ps.session_date,
             s.nim, u.name AS student_name,
             (
               SELECT COUNT(*)::int
               FROM evaluation_submissions sub
               WHERE sub.slot_id = slot.id AND sub.status = 'SUBMITTED'
             ) AS evaluator_count,
             (
               SELECT ROUND(AVG(sub.overall_score)::numeric, 2)
               FROM evaluation_submissions sub
               WHERE sub.slot_id = slot.id AND sub.status = 'SUBMITTED'
             ) AS average_score
      FROM presentation_slots slot
      JOIN presentation_sessions ps ON ps.id = slot.session_id
      JOIN students s ON s.id = slot.student_id
      JOIN users u ON u.id = s.user_id
      WHERE ps.period_id = $1
      ORDER BY ps.session_date ASC, slot.slot_order ASC
      `,
      [periodId]
    );

    return {
      period,
      items: slotsRes.rows.map((row) => {
        // Crucial rule: ABSENT != 0, score is null
        const finalScore = row.slot_status === "ABSENT" ? null : (row.average_score != null ? Number(row.average_score) : null);
        return {
          slotId: row.slot_id,
          sessionId: row.session_id,
          sessionTitle: row.session_title,
          sessionDate: row.session_date,
          studentId: row.student_id,
          studentName: row.student_name,
          nim: row.nim,
          divisionName: row.division_name || "Tanpa Divisi",
          slotOrder: row.slot_order,
          slotStatus: row.slot_status,
          topic: row.topic || null,
          evaluatorCount: row.evaluator_count,
          presentationScore: finalScore
        };
      })
    };
  }
}

async function getStudentEvaluationHistory(studentIdOrUserId, optionsOrExecutor = {}, possibleExecutor = query) {
  let isStudent = false;
  let executor = query;

  if (typeof optionsOrExecutor === "function" || (optionsOrExecutor && typeof optionsOrExecutor.query === "function")) {
    executor = optionsOrExecutor;
  } else if (typeof optionsOrExecutor === "object" && optionsOrExecutor !== null) {
    if (optionsOrExecutor.isStudent !== undefined) {
      isStudent = Boolean(optionsOrExecutor.isStudent);
    }
    if (possibleExecutor && (typeof possibleExecutor === "function" || typeof possibleExecutor.query === "function")) {
      executor = possibleExecutor;
    }
  }

  await ensureEvaluationTables(executor);
  const student = await resolveStudentRecord(studentIdOrUserId);
  if (!student) throw createHttpError("Mahasiswa tidak ditemukan.", 404);

  // PM evaluations
  const pmAssignmentsRes = await runQuery(
    executor,
    `
    SELECT ea.id AS assignment_id, ea.period_id, ea.student_id, ea.evaluator_id,
           ea.group_id, ea.group_name,
           COALESCE(ea.group_name, ea.division_name, 'Tanpa Divisi') AS division_name,
           ea.status AS assignment_status,
           ep.title AS period_title, ep.status AS period_status, ep.type AS period_type,
           ep.scoring_version AS period_scoring_version,
           ep.start_date, ep.end_date,
           u.name AS evaluator_name,
           COALESCE(epe.attendance_status, 'PENDING') AS attendance_status,
           es.id AS submission_id, es.status AS submission_status,
           es.overall_score, es.strength, es.improvement, es.notes, es.submitted_at
    FROM evaluation_assignments ea
    JOIN evaluation_periods ep ON ep.id = ea.period_id
    JOIN users u ON u.id = ea.evaluator_id
    LEFT JOIN evaluation_period_evaluators epe ON epe.period_id = ea.period_id AND epe.evaluator_id = ea.evaluator_id
    LEFT JOIN evaluation_submissions es ON es.assignment_id = ea.id
    WHERE ea.student_id = $1
    ORDER BY ep.start_date DESC, u.name ASC
    `,
    [student.id]
  );

  const presentationSlots = await runQuery(
    executor,
    `
    SELECT slot.id, slot.session_id, slot.student_id, slot.slot_order, slot.status,
           slot.topic, slot.notes,
           ps.title AS session_title, ps.session_date,
           ep.id AS period_id, ep.title AS period_title, ep.status AS period_status,
           ep.scoring_version AS period_scoring_version,
           ep.start_date AS period_start_date,
           (
             SELECT COUNT(*)::int
             FROM evaluation_submissions sub
             WHERE sub.slot_id = slot.id AND sub.status = 'SUBMITTED'
           ) AS evaluator_count,
           (
             SELECT AVG(sub.overall_score)::numeric(4, 2)
             FROM evaluation_submissions sub
             WHERE sub.slot_id = slot.id AND sub.status = 'SUBMITTED'
           ) AS presentation_score
    FROM presentation_slots slot
    JOIN presentation_sessions ps ON ps.id = slot.session_id
    JOIN evaluation_periods ep ON ep.id = ps.period_id
    WHERE slot.student_id = $1
    ORDER BY ps.session_date DESC
    `,
    [student.id]
  );

  const periodMap = new Map();
  for (const row of pmAssignmentsRes.rows) {
    if (!periodMap.has(row.period_id)) {
      const formattedStartDate = formatDateOnly(row.start_date);
      const formattedEndDate = formatDateOnly(row.end_date);
      periodMap.set(row.period_id, {
        periodId: row.period_id,
        periodTitle: row.period_title,
        periodType: row.period_type === "PM_BIWEEKLY" ? "PM_EVALUATION" : (row.period_type || "PM_EVALUATION"),
        periodStatus: row.period_status,
        scoringVersion: row.period_scoring_version || null,
        scoring_version: row.period_scoring_version || null,
        startDate: formattedStartDate,
        endDate: formattedEndDate,
        evaluationMonth: formattedStartDate ? formattedStartDate.slice(0, 7) : null,
        divisionName: row.division_name,
        evaluations: []
      });
    }
    periodMap.get(row.period_id).evaluations.push(row);
  }

  const pmEvaluationsList = [];
  for (const [pId, pData] of periodMap.entries()) {
    const evals = pData.evaluations || [];
    const totalEvaluators = evals.length;
    const presentEvaluators = evals.filter((e) => e.attendance_status === "PRESENT").length;
    const absentEvaluators = evals.filter((e) => e.attendance_status === "ABSENT").length;
    const pendingEvaluators = evals.filter((e) => e.attendance_status === "PENDING").length;

    // Filter to PRESENT and SUBMITTED
    const presentSubmitted = evals.filter((e) => e.attendance_status === "PRESENT" && e.submission_status === "SUBMITTED" && e.overall_score != null);
    const submittedScores = presentSubmitted.map((e) => Number(e.overall_score));
    const avgScore = calculateAverageScore(submittedScores);

    let status = "INCOMPLETE";
    let finalScore = null;
    let provisionalScore = null;

    if (totalEvaluators > 0 && absentEvaluators === totalEvaluators) {
      status = "EXEMPT";
    } else if (pendingEvaluators === 0 && presentEvaluators > 0 && presentSubmitted.length === presentEvaluators) {
      status = "FINAL";
      finalScore = avgScore;
      provisionalScore = avgScore;
    } else if (presentSubmitted.length > 0) {
      status = "PROVISIONAL";
      provisionalScore = avgScore;
    } else {
      status = "INCOMPLETE";
    }

    const isPeriodClosed = pData.periodStatus === "CLOSED";
    const resultAvailable = !isStudent || isPeriodClosed;

    const hasAnySubmitted = evals.some((e) => e.submission_status === "SUBMITTED");
    if (!hasAnySubmitted) {
      continue;
    }

    const primarySub = presentSubmitted[0] || evals.find((e) => e.submission_status === "SUBMITTED") || evals[0] || {};

    pmEvaluationsList.push({
      submissionId: primarySub.submission_id || primarySub.assignment_id || null,
      periodId: pData.periodId,
      periodTitle: pData.periodTitle,
      periodType: pData.periodType,
      periodStatus: pData.periodStatus,
      scoringVersion: pData.scoringVersion || null,
      scoring_version: pData.scoring_version || null,
      evaluationMonth: pData.evaluationMonth,
      resultAvailable,
      startDate: pData.startDate,
      endDate: pData.endDate,
      divisionName: pData.divisionName,
      evaluatorName: evals.map((e) => e.evaluator_name).filter(Boolean).join(", "),
      status, // FINAL, PROVISIONAL, INCOMPLETE, EXEMPT
      overallScore: resultAvailable ? (finalScore != null ? finalScore : (isStudent ? null : provisionalScore)) : null,
      strength: resultAvailable ? (evals.map((e) => e.strength).filter(Boolean).join("; ") || null) : null,
      improvement: resultAvailable ? (evals.map((e) => e.improvement).filter(Boolean).join("; ") || null) : null,
      notes: resultAvailable ? (evals.map((e) => e.notes).filter(Boolean).join("; ") || null) : null,
      submittedAt: resultAvailable ? (primarySub.submitted_at || null) : null,
      evaluations: resultAvailable ? evals.map((e) => ({
        evaluatorName: e.evaluator_name,
        attendanceStatus: e.attendance_status,
        submissionStatus: e.submission_status,
        overallScore: e.overall_score != null ? Number(e.overall_score) : null,
        strength: e.strength || null,
        improvement: e.improvement || null
      })) : []
    });
  }

  return {
    student: {
      id: student.id,
      userId: student.user_id,
      name: student.name,
      nim: student.nim
    },
    pmEvaluations: pmEvaluationsList,
    presentationEvaluations: presentationSlots.rows.map((row) => {
      const isPeriodClosed = row.period_status === "CLOSED";
      const resultAvailable = !isStudent || isPeriodClosed;
      const sessionDate = formatDateOnly(row.session_date);
      const periodStartDate = formatDateOnly(row.period_start_date);
      const evaluationMonth = sessionDate ? sessionDate.slice(0, 7) : (periodStartDate ? periodStartDate.slice(0, 7) : null);

      return {
        slotId: row.id,
        sessionId: row.session_id,
        sessionTitle: row.session_title,
        sessionDate,
        periodId: row.period_id,
        periodTitle: row.period_title,
        periodType: "MONTHLY_PRESENTATION",
        periodStatus: row.period_status,
        scoringVersion: row.period_scoring_version || null,
        scoring_version: row.period_scoring_version || null,
        evaluationMonth,
        slotStatus: row.status,
        status: row.status,
        topic: row.topic,
        resultAvailable,
        evaluatorCount: resultAvailable ? row.evaluator_count : 0,
        presentationScore: resultAvailable
          ? (row.status === "ABSENT" ? null : (row.presentation_score != null ? Number(row.presentation_score) : null))
          : null
      };
    }),
    get presentationSlots() {
      return this.presentationEvaluations;
    }
  };
}

module.exports = {
  buildId,
  ensureEvaluationTables,
  listEvaluationPeriods,
  getEvaluationPeriodById,
  createEvaluationPeriod,
  updateEvaluationPeriod,
  migratePeriodScoringVersion,
  openEvaluationPeriod,
  closeEvaluationPeriod,
  deleteEvaluationPeriod,
  listEvaluationCriteria,
  getPeriodCriteria,
  listPmAssignments,
  getPmAssignmentById,
  createPmAssignment,
  savePmEvaluationSubmission,
  listPresentationSessions,
  getPresentationSessionById,
  createPresentationSession,
  updatePresentationSession,
  deletePresentationSession,
  addPresentationEvaluator,
  updatePresentationEvaluator,
  removePresentationEvaluator,
  listPresentationSlots,
  getPresentationSlotById,
  createPresentationSlot,
  updatePresentationSlot,
  updatePresentationSlotStatus,
  deletePresentationSlot,
  getPresentationSlotMyEvaluation,
  getPresentationSlotEvaluations,
  savePresentationEvaluationSubmission,
  getEvaluationPeriodProgress,
  getEvaluationPeriodRecap,
  getStudentEvaluationHistory,
  SCORING_VERSIONS,
  VALID_PERIOD_VERSIONS,
  DEFAULT_SCORING_VERSION,
  INITIAL_PM_CRITERIA,
  INITIAL_PRESENTATION_CRITERIA,
  KSA_PM_CRITERIA,
  KSA_PRESENTATION_CRITERIA,
  validateScoreRange,
  calculateAverageScore,
  checkUserIsPm,
  formatDateOnly,
  mapPeriodRow,
  mapAssignmentRow,
  mapScoreItemRow,
  listEvaluationGroups,
  getEvaluationGroupById,
  createEvaluationGroup,
  updateEvaluationGroup,
  addEvaluationGroupRole,
  removeEvaluationGroupRole,
  addEvaluationGroupStudent,
  removeEvaluationGroupStudent,
  getEligibleGroupStudents,
  listGroupEvaluators,
  addGroupEvaluator,
  removeGroupEvaluator,
  listPeriodEvaluators,
  addPeriodEvaluator,
  updatePeriodEvaluatorAttendance,
  removePeriodEvaluator,
  previewPeriodAssignments,
  syncPeriodAssignments,
  executeEmergencyActionOnPeriod,
  listEmergencyAudits,
  createMonitoringGrant,
  revokeMonitoringGrant,
  listMonitoringGrants,
  hasActiveMonitoringGrant,
  resetPmEvaluationSubmission,
  dropStudentFromPeriod,
  dropPmAssignment
};
