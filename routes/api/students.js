const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const { pool, query } = require("../../db/pool");
const bcrypt = require("bcrypt");
const {
  parseBoundedLimit,
  parseBoundedOffset,
  requireSafeId,
  resolveSortColumn,
  resolveSortDirection
} = require("../../utils/securityValidation");
const { getJakartaMonthBounds } = require("../../utils/jakartaWeek");
const { resolvePhotoUrl } = require("../../utils/photoUrl");
const crypto = require("crypto");
const { createNotification } = require("../../utils/notificationService");
const { revokeAllUserJwtSessions } = require("../../utils/jwtSessionStore");
const { requireRoleStrict: requireStudentRole } = require("../../utils/roleGuard");
// Mutasi data mahasiswa (buat/ubah/reset password/hapus/periode) hanya untuk operator/admin.
const requireStudentWriteOperator = requireStudentRole(["operator", "admin"]);
const {
  assignPicketDayForStudent,
  cleanupAlumniPicketData,
  ensurePicketTables
} = require("../../utils/picketService");
const {
  ensureStudentDocumentsTable,
  fetchStudentDocuments,
  fetchStudentDocumentsMap,
  getStudentDocumentDefinition,
  removeStudentDocumentFile,
  saveStudentDocumentFile
} = require("../../utils/studentDocuments");
const {
  ensureGraduationSubmissionsTables
} = require("../../utils/graduationSubmissions");
const {
  healStudentFinalActivityCases
} = require("../../utils/documentCenterFinalActivity");
const {
  SQL_GENERIC_ROLES_LIST,
  buildResolvedProjectRoleSql,
  ensureSpecificStudentResearchRoles,
  invalidateSpecificStudentResearchRolesCache
} = require("../../utils/studentResearchRoleResolver");
const {
  buildWfhQuotaSummary,
  ensureWfhQuotaRequestsTable,
  getApprovedWfhBonusForStudent,
  getApprovedWfhBonusMap
} = require("../../utils/wfhQuotaBonus");

const router = express.Router();
let ensureStudentColumnsPromise = null;
let ensureStudentPeriodsPromise = null;

async function notifyOperatorsStudentDocumentUpload({ student, definition, uploaded, senderUserId }) {
  const operatorsResult = await query(
    "SELECT id FROM users WHERE role IN ('operator', 'admin') AND is_active = TRUE"
  );

  if (operatorsResult.rowCount === 0) return;

  const studentName = student?.student_name || student?.nim || "Mahasiswa";
  const fileSuffix = uploaded?.fileName ? ` (${uploaded.fileName})` : "";

  await Promise.all(
    operatorsResult.rows.map((row) =>
      createNotification({
        recipientUserId: row.id,
        senderUserId,
        type: "dokumen",
        title: "Dokumen Mahasiswa Baru",
        body: `${studentName} mengunggah ${definition.label}${fileSuffix}.`,
        eventId: "dokumen"
      }).catch(() => null)
    )
  );
}

async function ensureStudentColumns() {
  if (!ensureStudentColumnsPromise) {
    ensureStudentColumnsPromise = (async () => {
      await query(`
        ALTER TABLE students
        ADD COLUMN IF NOT EXISTS fakultas TEXT,
        ADD COLUMN IF NOT EXISTS bergabung DATE,
        ADD COLUMN IF NOT EXISTS wfh_quota INTEGER NOT NULL DEFAULT 0
      `);

      await query(`
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS photo_url TEXT
      `);

      await query(`
        ALTER TABLE research_memberships
        ADD COLUMN IF NOT EXISTS selesai DATE
      `);

      await ensureStudentDocumentsTable();
      await ensureWfhQuotaRequestsTable();
    })();
  }

  await ensureStudentColumnsPromise;
  await ensureSpecificStudentResearchRoles();
}

async function ensureStudentPeriodsTable() {
  if (!ensureStudentPeriodsPromise) {
    ensureStudentPeriodsPromise = query(`
      CREATE TABLE IF NOT EXISTS student_periods (
        id          TEXT PRIMARY KEY,
        student_id  TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        tipe        TEXT NOT NULL CHECK (tipe IN ('Riset', 'Magang')),
        mulai       DATE NOT NULL,
        selesai     DATE,
        keterangan  TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_student_periods_student
        ON student_periods(student_id, mulai ASC);
    `);
  }
  await ensureStudentPeriodsPromise;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function normalizeOptionalDateField(value, fieldLabel) {
  if (value == null) return null;

  const normalized = String(value).trim();
  if (
    normalized === "" ||
    normalized === "-" ||
    normalized.toLowerCase() === "null" ||
    normalized.toLowerCase() === "undefined"
  ) {
    return null;
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    const error = new Error(`${fieldLabel} wajib format YYYY-MM-DD.`);
    error.statusCode = 400;
    throw error;
  }

  return normalized;
}

function normalizeOptionalDate(value) {
  return normalizeOptionalDateField(value, "bergabung");
}

function normalizeNonNegativeInteger(value, fieldName) {
  if (value == null || value === "") return null;

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < 0) {
    const error = new Error(`${fieldName} wajib berupa integer minimal 0.`);
    error.statusCode = 400;
    throw error;
  }

  return parsed;
}

function normalizeOptionalEmail(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (
    !normalized ||
    normalized === "-" ||
    normalized === "null" ||
    normalized === "undefined"
  ) {
    return null;
  }

  if (normalized.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    const error = new Error("Email mahasiswa wajib berupa alamat email valid.");
    error.statusCode = 400;
    throw error;
  }

  return normalized;
}

function runQuery(executor, text, params) {
  if (typeof executor === "function") return executor(text, params);
  return executor.query(text, params);
}

async function ensureEmailAvailable(email, excludeUserId = null, executor = query) {
  if (!email) return;

  const result = await runQuery(
    executor,
    `
    SELECT id
    FROM users
    WHERE LOWER(email) = LOWER($1)
      AND ($2::text IS NULL OR id <> $2)
    LIMIT 1
    `,
    [email, excludeUserId || null]
  );

  if (result.rowCount > 0) {
    const error = new Error("Email sudah digunakan oleh akun lain.");
    error.statusCode = 409;
    throw error;
  }
}

function isEmailUniqueViolation(error) {
  return error?.code === "23505" && String(error?.constraint || "").includes("users_email_key");
}

function normalizeResearchMembershipInputs(input, fallbackBergabung) {
  const items = Array.isArray(input)
    ? input
    : input == null || input === ""
      ? []
      : [input];

  const normalized = [];
  const seen = new Set();

  for (const item of items) {
    const isObject = item && typeof item === "object" && !Array.isArray(item);
    const rawProjectId = isObject
      ? item.projectId ?? item.project_id ?? item.id ?? item.value ?? item.title ?? item.short_title
      : item;
    const selection = String(rawProjectId || "").trim();

    if (!selection) continue;

    const rawPeran = isObject
      ? item.peran ?? item.role ?? item.position ?? item.positionLabel ?? item.position_label
      : null;
    const trimmedPeran = rawPeran != null ? String(rawPeran).trim() : "";
    const peran = trimmedPeran && !["alumni", "anggota", "anggota riset", "peserta magang", "mahasiswa", "peserta"].includes(trimmedPeran.toLowerCase()) ? trimmedPeran : null;

    const joinedAt = isObject
      ? normalizeOptionalDateField(item.bergabung ?? item.joinedAt ?? item.startDate ?? item.mulai, "Tanggal bergabung riset")
      : null;
    const finishedAt = isObject
      ? normalizeOptionalDateField(item.selesai ?? item.finishedAt ?? item.endDate, "Tanggal selesai riset")
      : null;
    const effectiveJoinedAt = joinedAt || fallbackBergabung || null;

    if (effectiveJoinedAt && finishedAt && finishedAt < effectiveJoinedAt) {
      const error = new Error("Tanggal selesai riset tidak boleh sebelum tanggal bergabung riset.");
      error.statusCode = 400;
      throw error;
    }

    if (seen.has(selection)) {
      const existing = normalized.find((entry) => entry.selection === selection);
      if (existing) {
        existing.bergabung = joinedAt || existing.bergabung;
        existing.selesai = finishedAt;
        existing.peran = peran || existing.peran;
      }
      continue;
    }

    seen.add(selection);
    normalized.push({ selection, bergabung: joinedAt, selesai: finishedAt, peran });
  }

  return normalized;
}

async function resolveResearchMemberships(input, fallbackBergabung) {
  const selections = normalizeResearchMembershipInputs(input, fallbackBergabung);

  if (selections.length === 0) return [];

  const selectionValues = selections.map((item) => item.selection);
  const result = await query(
    `
    SELECT id, title, COALESCE(short_title, '') AS short_title
    FROM research_projects
    WHERE id = ANY($1::text[])
       OR title = ANY($1::text[])
       OR COALESCE(short_title, '') = ANY($1::text[])
    `,
    [selectionValues]
  );

  const lookup = new Map();

  for (const row of result.rows) {
    lookup.set(row.id, row.id);
    if (row.title) lookup.set(row.title, row.id);
    if (row.short_title) lookup.set(row.short_title, row.id);
  }

  const resolved = [];
  const missing = [];
  const seenProjectIds = new Set();

  for (const item of selections) {
    const projectId = lookup.get(item.selection);

    if (!projectId) {
      missing.push(item.selection);
      continue;
    }

    if (seenProjectIds.has(projectId)) continue;
    seenProjectIds.add(projectId);

    resolved.push({
      projectId,
      bergabung: item.bergabung || fallbackBergabung || null,
      selesai: item.selesai || null,
      peran: item.peran || null
    });
  }

  if (missing.length > 0) {
    console.warn(`[resolveResearchMemberships] Beberapa riset tidak ditemukan di sistem: ${missing.join(", ")}`);
  }

  return resolved;
}

async function syncStudentResearchMemberships({ userId, studentStatus = null, researchMemberships, executor = query }) {
  if (!userId) return;

  const memberships = Array.isArray(researchMemberships) ? researchMemberships : [];
  const projectIds = memberships.map((item) => item.projectId);

  if (projectIds.length === 0) {
    await runQuery(
      executor,
      `
      DELETE FROM research_memberships
      WHERE user_id = $1 AND member_type = 'Mahasiswa'
      `,
      [userId]
    );
    return;
  }

  // 1. Fetch existing student research memberships to identify historical roles and statuses
  const existingRes = await runQuery(
    executor,
    `
    SELECT project_id, peran, status
    FROM research_memberships
    WHERE user_id = $1 AND member_type = 'Mahasiswa'
    `,
    [userId]
  );
  const existingMembershipMap = new Map();
  for (const row of existingRes.rows) {
    if (row.project_id) existingMembershipMap.set(row.project_id, { peran: row.peran, status: row.status });
  }

  // 2. Fetch active roles eligible for PROJECT scope
  // Exclude division roles and exclusive Dosen roles
  const activeRolesRes = await runQuery(
    executor,
    `
    SELECT id, code, name, category, allowed_scope_types
    FROM rbac_roles
    WHERE is_active = TRUE
      AND 'PROJECT' = ANY(allowed_scope_types)
      AND category <> 'DIVISION'
      AND code <> 'KETUA_RISET'
    `
  );
  const activeRoleNames = new Set();
  let canonicalContributorName = null;
  for (const r of activeRolesRes.rows) {
    if (r.name) activeRoleNames.add(r.name.trim().toLowerCase());
    if (r.code) activeRoleNames.add(r.code.trim().toLowerCase());
    if (r.code === "CONTRIBUTOR" && r.name) {
      canonicalContributorName = r.name.trim();
    }
  }

  // 3. Validate each submitted role
  for (const item of memberships) {
    let rawPeran = typeof item.peran === "string" ? item.peran.trim() : "";
    const existing = existingMembershipMap.get(item.projectId);

    // If role is omitted on edit, preserve existing role
    if (!rawPeran && existing?.peran) {
      rawPeran = existing.peran;
      item.peran = rawPeran;
    }

    // Explicit role is strictly required for every assigned project (no silent guessing)
    if (!rawPeran) {
      const err = new Error(`Peran riset mahasiswa wajib dipilih untuk proyek "${item.projectId}".`);
      err.status = 400;
      err.statusCode = 400;
      throw err;
    }

    // If peran is unchanged from existing record, allow preserving historical role
    if (existing?.peran && existing.peran.trim().toLowerCase() === rawPeran.toLowerCase()) {
      continue;
    }

    const lowerPeran = rawPeran.toLowerCase();
    // Resolve legacy contributor aliases ('anggota', 'member', 'anggota riset') to active CONTRIBUTOR role
    const LEGACY_CONTRIBUTOR_ALIASES = new Set(["anggota", "member", "anggota riset"]);
    if (LEGACY_CONTRIBUTOR_ALIASES.has(lowerPeran) && canonicalContributorName) {
      item.peran = canonicalContributorName;
      continue;
    }

    // New assignment or changed role must be an active PROJECT-eligible role
    if (!activeRoleNames.has(lowerPeran)) {
      const err = new Error(`Peran "${rawPeran}" tidak aktif atau tidak diizinkan untuk mahasiswa.`);
      err.status = 400;
      err.statusCode = 400;
      throw err;
    }
  }

  await runQuery(
    executor,
    `
    DELETE FROM research_memberships
    WHERE user_id = $1
      AND member_type = 'Mahasiswa'
      AND NOT (project_id = ANY($2::text[]))
    `,
    [userId, projectIds]
  );

  await runQuery(
    executor,
    `
    INSERT INTO research_memberships (project_id, user_id, member_type, peran, status, bergabung, selesai)
    SELECT selected.project_id,
           $1,
           'Mahasiswa',
           BTRIM(selected.peran),
           CASE
             WHEN $6::text = 'Alumni' THEN 'Nonaktif'
             WHEN selected.selesai IS NOT NULL AND selected.selesai < CURRENT_DATE THEN 'Nonaktif'
             ELSE 'Aktif'
           END,
           selected.bergabung,
           selected.selesai
    FROM UNNEST($2::text[], $3::date[], $4::date[], $5::text[]) AS selected(project_id, bergabung, selesai, peran)
    LEFT JOIN research_projects rp ON rp.id = selected.project_id
    ON CONFLICT (project_id, user_id)
    DO UPDATE SET member_type = EXCLUDED.member_type,
                  peran = COALESCE(
                    NULLIF(BTRIM(COALESCE(EXCLUDED.peran, '')), ''),
                    research_memberships.peran
                  ),
                  status = CASE
                    WHEN $6::text = 'Alumni' THEN 'Nonaktif'
                    WHEN EXCLUDED.selesai IS NOT NULL AND EXCLUDED.selesai < CURRENT_DATE THEN 'Nonaktif'
                    WHEN research_memberships.status = 'Nonaktif' AND (EXCLUDED.selesai IS NULL OR EXCLUDED.selesai >= CURRENT_DATE) THEN 'Nonaktif'
                    ELSE EXCLUDED.status
                  END,
                  bergabung = COALESCE(EXCLUDED.bergabung, research_memberships.bergabung),
                  selesai = EXCLUDED.selesai
    `,
    [
      userId,
      projectIds,
      memberships.map((item) => item.bergabung || null),
      memberships.map((item) => item.selesai || null),
      memberships.map((item) => item.peran || null),
      studentStatus || null
    ]
  );

  await runQuery(
    executor,
    `
    UPDATE graduation_submission_projects gsp
    SET position_label = rm.peran
    FROM students s, research_memberships rm
    WHERE s.user_id = $1
      AND gsp.student_id = s.id
      AND rm.user_id = $1
      AND rm.project_id = gsp.project_id
      AND rm.member_type = 'Mahasiswa'
      AND LOWER(BTRIM(COALESCE(rm.peran, ''))) NOT IN (${SQL_GENERIC_ROLES_LIST})
    `,
    [userId]
  ).catch(() => {});

  await runQuery(
    executor,
    `
    UPDATE research_memberships rm
    SET division_id = rd.id
    FROM research_divisions rd
    WHERE rm.user_id = $1
      AND rm.member_type = 'Mahasiswa'
      AND rd.project_id = rm.project_id
      AND LOWER(BTRIM(rd.name)) = LOWER(BTRIM(COALESCE(rm.peran, '')))
      AND rm.division_id IS DISTINCT FROM rd.id
    `,
    [userId]
  ).catch(() => {});

  invalidateSpecificStudentResearchRolesCache();
}

function mapStudentRow(row, req) {
  const wfhSummary = buildWfhQuotaSummary({
    baseWfhQuota: row.wfh_quota,
    bonusWfhQuota: row.bonus_wfh_quota,
    wfhUsed: row.wfh_used
  });
  const photoUrl = resolvePhotoUrl(req, row.photo_url || row.photoUrl);
  const researchProjectIds = Array.isArray(row.research_project_ids) ? row.research_project_ids : [];
  const researchMemberships = Array.isArray(row.research_memberships) ? row.research_memberships : [];
  const studentDocuments = Array.isArray(row.student_documents) ? row.student_documents : [];

  return {
    ...row,

    photo_url: photoUrl,
    photoUrl,

    user_id: row.user_id,
    userId: row.user_id,

    research_project_ids: researchProjectIds,
    researchProjectIds,
    research_memberships: researchMemberships,
    researchMemberships,
    student_documents: studentDocuments,
    studentDocuments,

    base_wfh_quota: wfhSummary.baseWfhQuota,
    baseWfhQuota: wfhSummary.baseWfhQuota,
    bonus_wfh_quota: wfhSummary.bonusWfhQuota,
    bonusWfhQuota: wfhSummary.bonusWfhQuota,
    wfh_quota: wfhSummary.wfhQuota,
    wfhQuota: wfhSummary.wfhQuota,
    manual_wfh_quota: wfhSummary.baseWfhQuota,
    manualWfhQuota: wfhSummary.baseWfhQuota,
    mentor_wfh_quota: null,
    mentorWfhQuota: null,
    effective_wfh_quota: wfhSummary.effectiveWfhQuota,
    effectiveWfhQuota: wfhSummary.effectiveWfhQuota,
    wfh_quota_source: "student",
    wfhQuotaSource: "student",
    wfh_used: wfhSummary.wfhUsed,
    wfhUsed: wfhSummary.wfhUsed,
    wfh_remaining: wfhSummary.wfhRemaining,
    wfhRemaining: wfhSummary.wfhRemaining
  };
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    await ensureStudentColumns();

    const { search, sortBy = "name", sortDirection = "ASC", limit, offset } = req.query;
    const searchValue = String(search || "").trim();

    const allowedSort = {
      name: "u.name",
      nim: "s.nim",
      createdAt: "s.created_at",
      wfhQuota: "s.wfh_quota"
    };

    const sortColumn = resolveSortColumn(sortBy, allowedSort, "name");
    const sortDir = resolveSortDirection(sortDirection, "ASC");
    const rowLimit = parseBoundedLimit(limit, 200, 500);
    const rowOffset = parseBoundedOffset(offset, 0, 10000);

    const params = [];
    const where = [];

    if (searchValue) {
      params.push(`%${searchValue}%`);
      where.push(`(u.name ILIKE $${params.length} OR s.nim ILIKE $${params.length} OR u.email ILIKE $${params.length})`);
    }

    const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const monthBounds = getJakartaMonthBounds(new Date());
    params.push(monthBounds.startDate);
    const monthStartPlaceholder = `$${params.length}`;
    params.push(monthBounds.endDate);
    const monthEndPlaceholder = `$${params.length}`;

    params.push(rowLimit);
    const limitPlaceholder = `$${params.length}`;

    params.push(rowOffset);
    const offsetPlaceholder = `$${params.length}`;

    const result = await query(
      `
      SELECT 
        s.id,
        s.user_id,
        s.nim,
        u.name,
        u.initials,
        u.photo_url,
        u.prodi,
        s.angkatan,
        u.email,
        s.phone,
        s.fakultas,
        s.status,
        s.tipe,
        TO_CHAR(s.bergabung, 'YYYY-MM-DD') AS bergabung,
        s.pembimbing,
        s.kehadiran,
        s.total_hari,
        s.logbook_count,
        s.jam_minggu_ini,
        s.jam_minggu_target,
        s.wfh_quota,
        COALESCE(wfh.wfh_used, 0) AS wfh_used,
        COALESCE(mem.research_project_ids, ARRAY[]::text[]) AS research_project_ids,
        COALESCE(mem.research_projects, ARRAY[]::text[]) AS research_projects,
        COALESCE(mem.research_memberships, '[]'::jsonb) AS research_memberships
      FROM students s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS wfh_used
        FROM leave_requests lr
        WHERE lr.student_id = s.id
          AND lr.jenis_pengajuan = 'wfh'
          AND lr.status = 'Disetujui'
          AND lr.periode_start BETWEEN ${monthStartPlaceholder}::date AND ${monthEndPlaceholder}::date
      ) wfh ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(array_agg(rp.id), ARRAY[]::text[]) AS research_project_ids,
          COALESCE(array_agg(rp.title), ARRAY[]::text[]) AS research_projects,
          COALESCE(
            jsonb_agg(jsonb_build_object(
              'project_id', rp.id,
              'projectId', rp.id,
              'title', rp.title,
              'short_title', COALESCE(rp.short_title, rp.title),
              'peran', ${buildResolvedProjectRoleSql({
                studentIdExpr: "s.id",
                userIdExpr: "u.id",
                projectIdExpr: "rp.id"
              })},
              'bergabung', TO_CHAR(rm.bergabung, 'YYYY-MM-DD'),
              'selesai', TO_CHAR(rm.selesai, 'YYYY-MM-DD'),
              'status', rm.status
            )),
            '[]'::jsonb
          ) AS research_memberships
        FROM research_memberships rm
        JOIN research_projects rp ON rp.id = rm.project_id
        WHERE rm.user_id = u.id AND LOWER(COALESCE(rm.member_type, 'mahasiswa')) = 'mahasiswa'
      ) mem ON TRUE
      ${whereClause}
      ORDER BY ${sortColumn} ${sortDir}, s.id ASC
      LIMIT ${limitPlaceholder}
      OFFSET ${offsetPlaceholder}
      `,
      params
    );

    const targetMonth = monthBounds.startDate.slice(0, 7);
    const [documentsByStudent, bonusByStudent] = await Promise.all([
      fetchStudentDocumentsMap(result.rows),
      getApprovedWfhBonusMap(result.rows.map((r) => r.id), targetMonth)
    ]);

    res.json(result.rows.map((row) => mapStudentRow({
      ...row,
      bonus_wfh_quota: bonusByStudent.get(row.id) || 0,
      student_documents: documentsByStudent.get(row.id) || []
    }, req)));
  })
);

router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    await ensureStudentColumns();

    const studentId = requireSafeId(req.params.id);
    const monthBounds = getJakartaMonthBounds(new Date());

    const result = await query(
      `
      SELECT 
        s.id,
        s.user_id,
        s.nim,
        u.name,
        u.initials,
        u.photo_url,
        u.prodi,
        s.angkatan,
        u.email,
        s.phone,
        s.fakultas,
        s.status,
        s.tipe,
        TO_CHAR(s.bergabung, 'YYYY-MM-DD') AS bergabung,
        s.pembimbing,
        s.kehadiran,
        s.total_hari,
        s.logbook_count,
        s.jam_minggu_ini,
        s.jam_minggu_target,
        s.wfh_quota,
        COALESCE(wfh.wfh_used, 0) AS wfh_used,
        COALESCE(mem.research_project_ids, ARRAY[]::text[]) AS research_project_ids,
        COALESCE(mem.research_projects, ARRAY[]::text[]) AS research_projects,
        COALESCE(mem.research_memberships, '[]'::jsonb) AS research_memberships
      FROM students s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS wfh_used
        FROM leave_requests lr
        WHERE lr.student_id = s.id
          AND lr.jenis_pengajuan = 'wfh'
          AND lr.status = 'Disetujui'
          AND lr.periode_start BETWEEN $2::date AND $3::date
      ) wfh ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          COALESCE(array_agg(rp.id), ARRAY[]::text[]) AS research_project_ids,
          COALESCE(array_agg(rp.title), ARRAY[]::text[]) AS research_projects,
          COALESCE(
            jsonb_agg(jsonb_build_object(
              'project_id', rp.id,
              'projectId', rp.id,
              'title', rp.title,
              'short_title', COALESCE(rp.short_title, rp.title),
              'peran', ${buildResolvedProjectRoleSql({
                studentIdExpr: "s.id",
                userIdExpr: "u.id",
                projectIdExpr: "rp.id"
              })},
              'bergabung', TO_CHAR(rm.bergabung, 'YYYY-MM-DD'),
              'selesai', TO_CHAR(rm.selesai, 'YYYY-MM-DD'),
              'status', rm.status
            )),
            '[]'::jsonb
          ) AS research_memberships
        FROM research_memberships rm
        JOIN research_projects rp ON rp.id = rm.project_id
        WHERE rm.user_id = u.id AND LOWER(COALESCE(rm.member_type, 'mahasiswa')) = 'mahasiswa'
      ) mem ON TRUE
      WHERE s.id = $1
      `,
      [studentId, monthBounds.startDate, monthBounds.endDate]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ message: "Mahasiswa tidak ditemukan." });
    }

    const targetMonth = monthBounds.startDate.slice(0, 7);
    const [studentDocuments, bonusWfhQuota] = await Promise.all([
      fetchStudentDocuments(studentId, result.rows[0].status),
      getApprovedWfhBonusForStudent(studentId, targetMonth)
    ]);

    res.json(mapStudentRow({
      ...result.rows[0],
      bonus_wfh_quota: bonusWfhQuota,
      student_documents: studentDocuments
    }, req));
  })
);

router.post(
  "/",
  requireStudentWriteOperator,
  asyncHandler(async (req, res) => {
    const {
      nim,
      name,
      initials,
      prodi,
      angkatan,
      fakultas,
      email,
      phone,
      status,
      tipe,
      bergabung,
      pembimbing,
      wfhQuota,
      wfh_quota: wfhQuotaSnake,
      riset,
      researchProjectIds,
      research_project_ids: researchProjectIdsSnake,
      password
    } = req.body;

    if (!nim || !name || !initials || !status || !tipe || !password) {
      return res.status(400).json({
        message: "nim, name, initials, status, tipe, password wajib diisi."
      });
    }

    await ensureStudentColumns();

    let normalizedEmail;
    try {
      normalizedEmail = normalizeOptionalEmail(email);
    } catch (error) {
      return res.status(error?.statusCode || 400).json({ message: error.message });
    }

    const normalizedBergabung = normalizeOptionalDate(bergabung);
    const membershipBergabung = normalizedBergabung || new Date().toISOString().slice(0, 10);
    const resolvedResearchMemberships = await resolveResearchMemberships(
      riset ?? researchProjectIds ?? researchProjectIdsSnake,
      membershipBergabung
    );

    let normalizedWfhQuota;
    try {
      normalizedWfhQuota = normalizeNonNegativeInteger(wfhQuota ?? wfhQuotaSnake, "wfhQuota");
    } catch (error) {
      return res.status(error?.statusCode || 400).json({ message: error.message });
    }

    if (status === "Aktif") {
      await ensurePicketTables();
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      const timestamp = Date.now();
      const randomSuffix = crypto.randomUUID().slice(0, 8);
      const userId = `usr_mhs_${timestamp}${randomSuffix}`;
      const studentId = `stu_${timestamp}${randomSuffix}`;

      const passwordHash = await bcrypt.hash(password, 10);

      await ensureEmailAvailable(normalizedEmail, null, client);

      await client.query(
        `
        INSERT INTO users (id, name, initials, role, email, prodi, password_hash)
        VALUES ($1, $2, $3, 'mahasiswa', $4, $5, $6)
        `,
        [userId, name, initials, normalizedEmail, prodi || null, passwordHash]
      );

      await client.query(
        `
        INSERT INTO students (
          id,
          user_id,
          nim,
          angkatan,
          fakultas,
          phone,
          status,
          tipe,
          bergabung,
          pembimbing,
          wfh_quota
        )
        VALUES (
          $1,
          $2,
          $3,
          $4,
          $5,
          $6,
          $7,
          $8,
          COALESCE($9::date, CURRENT_DATE),
          $10,
          COALESCE($11, 0)
        )
        `,
        [
          studentId,
          userId,
          nim,
          angkatan || null,
          fakultas || null,
          phone || null,
          status,
          tipe,
          normalizedBergabung,
          pembimbing || null,
          normalizedWfhQuota
        ]
      );

      await syncStudentResearchMemberships({
        userId,
        studentStatus: status,
        researchMemberships: resolvedResearchMemberships,
        executor: client
      });

      const picketDay = status === "Aktif"
        ? await assignPicketDayForStudent({
            studentId,
            assignedBy: req.authUser?.id || null,
            executor: client
          })
        : null;

      await client.query("COMMIT");

      return res.status(201).json({
        message: picketDay
          ? "Mahasiswa berhasil ditambahkan dan mendapatkan hari piket tetap."
          : "Mahasiswa berhasil ditambahkan.",
        data: {
          userId,
          studentId,
          picket_day: picketDay,
          picketDay
        }
      });
    } catch (error) {
      await client.query("ROLLBACK");
      if (error?.statusCode) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      if (isEmailUniqueViolation(error)) {
        return res.status(409).json({ message: "Email sudah digunakan oleh akun lain." });
      }
      throw error;
    } finally {
      client.release();
    }
  })
);

router.put(
  "/:id",
  requireStudentWriteOperator,
  asyncHandler(async (req, res) => {
    const id = requireSafeId(req.params.id);

    const {
      nim,
      name,
      initials,
      prodi,
      angkatan,
      fakultas,
      email,
      phone,
      status,
      tipe,
      bergabung,
      pembimbing,
      wfhQuota,
      wfh_quota: wfhQuotaSnake,
      riset,
      researchProjectIds,
      research_project_ids: researchProjectIdsSnake,
      password
    } = req.body;

    await ensureStudentColumns();
    await ensureGraduationSubmissionsTables();

    let normalizedEmail;
    const hasEmail = hasOwn(req.body || {}, "email");
    if (hasEmail) {
      try {
        normalizedEmail = normalizeOptionalEmail(email);
      } catch (error) {
        return res.status(error?.statusCode || 400).json({ message: error.message });
      }
    }

    const normalizedBergabung = hasOwn(req.body || {}, "bergabung")
      ? normalizeOptionalDate(bergabung)
      : null;
    const hasResearchSelections =
      hasOwn(req.body || {}, "riset") ||
      hasOwn(req.body || {}, "researchProjectIds") ||
      hasOwn(req.body || {}, "research_project_ids");
    const resolvedResearchMemberships = hasResearchSelections
      ? await resolveResearchMemberships(riset ?? researchProjectIds ?? researchProjectIdsSnake, normalizedBergabung)
      : null;

    let normalizedWfhQuota = null;
    const hasWfhQuota = hasOwn(req.body || {}, "wfhQuota") || hasOwn(req.body || {}, "wfh_quota");

    if (hasWfhQuota) {
      try {
        normalizedWfhQuota = normalizeNonNegativeInteger(wfhQuota ?? wfhQuotaSnake, "wfhQuota");
      } catch (error) {
        return res.status(error?.statusCode || 400).json({ message: error.message });
      }
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const studentRecord = await client.query(
        `
        SELECT 
          s.id AS student_id,
          s.user_id,
          s.status AS current_status,
          TO_CHAR(s.bergabung, 'YYYY-MM-DD') AS current_bergabung
        FROM students s
        WHERE s.id = $1 OR s.user_id = $1
        LIMIT 1
        FOR UPDATE OF s
        `,
        [id]
      );

      if (studentRecord.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Mahasiswa tidak ditemukan." });
      }

      const {
        student_id: studentId,
        user_id: userId,
        current_status: previousStatus,
        current_bergabung: currentBergabung
      } = studentRecord.rows[0];

      let passwordHash = null;

      if (password && String(password).trim() !== "") {
        passwordHash = await bcrypt.hash(password, 10);
      }

      if (hasEmail) {
        await ensureEmailAvailable(normalizedEmail, userId, client);
      }

      await client.query(
        `
        UPDATE users
        SET 
          name = COALESCE($2, name),
          initials = COALESCE($3, initials),
          prodi = COALESCE($4, prodi),
          email = CASE WHEN $5::boolean THEN $6 ELSE email END,
          password_hash = COALESCE($7, password_hash),
          updated_at = NOW()
        WHERE id = $1 AND role = 'mahasiswa'
        `,
        [userId, name, initials, prodi, hasEmail, normalizedEmail ?? null, passwordHash]
      );

      const isWithdrawing = previousStatus !== "Mengundurkan Diri" && status === "Mengundurkan Diri";

      await client.query(
        `
        UPDATE students
        SET 
          nim = COALESCE($2, nim),
          angkatan = COALESCE($3, angkatan),
          fakultas = CASE WHEN $4::boolean THEN $5 ELSE fakultas END,
          phone = COALESCE($6, phone),
          status = COALESCE($7, status),
          tipe = COALESCE($8, tipe),
          bergabung = CASE WHEN $9::boolean THEN $10::date ELSE bergabung END,
          pembimbing = COALESCE($11, pembimbing),
          withdrawal_at = CASE WHEN $12 THEN NOW() ELSE withdrawal_at END,
          scheduled_deletion_at = CASE WHEN $12 THEN NOW() + INTERVAL '30 days' ELSE scheduled_deletion_at END,
          wfh_quota = CASE WHEN $13::boolean THEN $14 ELSE wfh_quota END,
          updated_at = NOW()
        WHERE id = $1
        `,
        [
          studentId,
          nim,
          angkatan,
          hasOwn(req.body || {}, "fakultas"),
          fakultas == null || fakultas === "" ? null : String(fakultas),
          phone,
          status,
          tipe,
          hasOwn(req.body || {}, "bergabung"),
          normalizedBergabung,
          pembimbing,
          isWithdrawing,
          hasWfhQuota,
          normalizedWfhQuota
        ]
      );

      if (isWithdrawing) {
        const auditId = `aud_withdrawal_${Date.now()}`;
        const authUser = req.authUser;
        const roleMap = { mahasiswa: "Mahasiswa", dosen: "Dosen", operator: "Operator" };
        const auditRole = roleMap[authUser?.role] || "Operator";

        await client.query(
          `
          INSERT INTO audit_logs (id, user_id, user_role, action, target, detail)
          VALUES ($1, $2, $3, 'Update', 'student_withdrawal', $4)
          `,
          [
            auditId,
            authUser?.id || null,
            auditRole,
            JSON.stringify({
              student_id: studentId,
              previous_status: previousStatus,
              new_status: "Mengundurkan Diri",
              withdrawal_at: new Date().toISOString(),
              scheduled_deletion_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
              message: "Student withdrawn - account set to Temporary HOLD for 30 days"
            })
          ]
        );
      }

      if (hasResearchSelections) {
        await syncStudentResearchMemberships({
          userId,
          studentStatus: status || previousStatus,
          researchMemberships: resolvedResearchMemberships,
          executor: client
        });
      }

      const isGraduating = previousStatus !== "Alumni" && status === "Alumni";

      if (status && status !== "Aktif") {
        await cleanupAlumniPicketData(studentId, client);
        await client.query(
          `
          UPDATE student_access_locks
          SET status = 'UNLOCKED',
              locked = FALSE,
              active = FALSE,
              unlocked_at = COALESCE(unlocked_at, NOW()),
              unlocked_by = $2,
              updated_at = NOW()
          WHERE student_id = $1
            AND active = TRUE
          `,
          [studentId, req.authUser?.id || null]
        );
      }

      if (isGraduating) {
        // 1. Update research memberships
        await client.query(
          `
          UPDATE research_memberships
          SET status = 'Nonaktif',
              selesai = COALESCE(selesai, CURRENT_DATE)
          WHERE user_id = $1
            AND LOWER(COALESCE(member_type, 'mahasiswa')) = 'mahasiswa'
          `,
          [userId]
        );

        // 2. Update existing graduation submission or insert new one
        const subCheck = await client.query(
          `SELECT id FROM graduation_submissions WHERE student_id = $1 LIMIT 1 FOR UPDATE`,
          [studentId]
        );

        if (subCheck.rowCount > 0) {
          await client.query(
            `
            UPDATE graduation_submissions
            SET status = 'Valid',
                graduation_allowed_by = COALESCE(graduation_allowed_by, $2),
                graduation_allowed_at = COALESCE(graduation_allowed_at, NOW()),
                graduation_completed_by = $2,
                graduation_completed_at = NOW(),
                review_note = 'Diluluskan langsung oleh Admin melalui Database Mahasiswa (Sertifikat ditangguhkan).',
                certificate_eligible = FALSE,
                is_archived = TRUE,
                updated_at = NOW()
            WHERE student_id = $1
            `,
            [studentId, req.authUser?.id || null]
          );
        } else {
          await client.query(
            `
            INSERT INTO graduation_submissions (
              id, student_id, user_id, status, submitted_at,
              graduation_allowed_by, graduation_allowed_at,
              graduation_completed_by, graduation_completed_at,
              review_note, certificate_eligible, is_archived, created_at, updated_at
            )
            VALUES (
              $1, $2, $3, 'Valid', NOW(),
              $4, NOW(),
              $4, NOW(),
              'Diluluskan langsung oleh Admin melalui Database Mahasiswa (Sertifikat ditangguhkan).',
              FALSE, TRUE, NOW(), NOW()
            )
            `,
            [`GRD-${crypto.randomUUID()}`, studentId, userId, req.authUser?.id || null]
          );
        }

        // 3. Audit log
        await client.query(
          `
          INSERT INTO audit_logs (id, user_id, user_role, action, target, detail)
          VALUES ($1, $2, 'Operator', 'Update', 'graduation_by_admin', $3)
          `,
          [
            `aud_grad_${Date.now()}`,
            req.authUser?.id || null,
            JSON.stringify({
              student_id: studentId,
              previous_status: previousStatus,
              new_status: "Alumni",
              source: "database_mahasiswa",
              certificate_eligible: false
            })
          ]
        );
      }

      await client.query("COMMIT");

      if (passwordHash || isWithdrawing) {
        await revokeAllUserJwtSessions(userId).catch(() => null);
      }

      if (hasResearchSelections || isGraduating) {
        await healStudentFinalActivityCases(studentId).catch(() => null);
      }

      if (isGraduating) {
        createNotification({
          recipientUserId: userId,
          senderUserId: req.authUser?.id || null,
          type: "kelulusan",
          title: "Kelulusan STAS-RG Disetujui",
          body: "Selamat! Admin telah meluluskan Anda dan status Anda kini resmi menjadi Alumni STAS-RG. Catatan: Sertifikat kelulusan belum diterbitkan karena berkas kelulusan belum lengkap.",
          eventId: `graduation_by_admin:${studentId}:${Date.now()}`
        }).catch(() => null);
      }

      return res.json({
        message: "Data mahasiswa berhasil diperbarui.",
        ...(isWithdrawing && {
          warning:
            "Mahasiswa telah mengundurkan diri. Akun dalam status Temporary HOLD dan akan dihapus dalam 30 hari.",
          scheduled_deletion_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
        })
      });
    } catch (error) {
      await client.query("ROLLBACK");
      if (error?.statusCode) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      if (isEmailUniqueViolation(error)) {
        return res.status(409).json({ message: "Email sudah digunakan oleh akun lain." });
      }
      throw error;
    } finally {
      client.release();
    }
  })
);


router.put(
  "/:id/documents/:documentType",
  asyncHandler(async (req, res) => {
    await ensureStudentColumns();

    const role = req.authUser?.role;
    const isMahasiswa = role === "mahasiswa";
    const isOperator = role === "operator";

    if (!isMahasiswa && !isOperator) {
      return res.status(403).json({ message: "Upload dokumen mahasiswa hanya bisa dilakukan oleh mahasiswa (dokumen sendiri) atau operator." });
    }

    const id = requireSafeId(req.params.id);
    const definition = getStudentDocumentDefinition(req.params.documentType);

    if (!definition) {
      return res.status(400).json({ message: "Jenis dokumen mahasiswa tidak valid." });
    }

    const { fileDataUrl, fileName, clearFile } = req.body || {};

    const studentResult = await query(
      `
      SELECT s.id, s.user_id, s.status, s.nim, u.name AS student_name
      FROM students s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = $1 OR s.user_id = $1
      LIMIT 1
      `,
      [id]
    );

    if (studentResult.rowCount === 0) {
      return res.status(404).json({ message: "Mahasiswa tidak ditemukan." });
    }

    // Mahasiswa hanya boleh upload dokumen milik dirinya sendiri
    if (isMahasiswa && studentResult.rows[0].user_id !== req.authUser.id) {
      return res.status(403).json({ message: "Anda hanya bisa mengupload dokumen milik Anda sendiri." });
    }

    const student = studentResult.rows[0];
    const isAlumni = String(student.status || "").toLowerCase() === "alumni";

    if (definition.requiresAlumni && !isAlumni) {
      return res.status(423).json({
        message: "Dokumen ini baru bisa diunggah setelah mahasiswa berstatus Alumni.",
        locked: true,
        requiresAlumni: true
      });
    }

    const existing = await query(
      `
      SELECT id, file_url
      FROM student_documents
      WHERE student_id = $1 AND document_type = $2
      LIMIT 1
      `,
      [student.id, definition.type]
    );

    if (clearFile === true) {
      await query(
        "DELETE FROM student_documents WHERE student_id = $1 AND document_type = $2",
        [student.id, definition.type]
      );

      if (existing.rows[0]?.file_url) {
        await removeStudentDocumentFile(existing.rows[0].file_url);
      }

      const documents = await fetchStudentDocuments(student.id, student.status);
      return res.json({ message: "Dokumen mahasiswa berhasil dihapus.", documents });
    }

    if (!fileDataUrl || !fileName) {
      return res.status(400).json({ message: "fileDataUrl dan fileName wajib diisi." });
    }

    const uploaded = await saveStudentDocumentFile(fileDataUrl, fileName);
    const documentId = existing.rows[0]?.id || `std_doc_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;

    try {
      await query(
        `
        INSERT INTO student_documents (id, student_id, document_type, file_url, file_name, file_size, mime_type, uploaded_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (student_id, document_type)
        DO UPDATE SET file_url = EXCLUDED.file_url,
                      file_name = EXCLUDED.file_name,
                      file_size = EXCLUDED.file_size,
                      mime_type = EXCLUDED.mime_type,
                      uploaded_by = EXCLUDED.uploaded_by,
                      uploaded_at = NOW(),
                      updated_at = NOW()
        `,
        [
          documentId,
          student.id,
          definition.type,
          uploaded.fileUrl,
          uploaded.fileName,
          uploaded.fileSize,
          uploaded.mimeType,
          req.authUser?.id || null
        ]
      );
    } catch (error) {
      await removeStudentDocumentFile(uploaded.fileUrl).catch(() => {});
      throw error;
    }

    if (existing.rows[0]?.file_url && existing.rows[0].file_url !== uploaded.fileUrl) {
      await removeStudentDocumentFile(existing.rows[0].file_url).catch(() => {});
    }

    const documents = await fetchStudentDocuments(student.id, student.status);

    if (isMahasiswa) {
      await notifyOperatorsStudentDocumentUpload({
        student,
        definition,
        uploaded,
        senderUserId: req.authUser?.id || student.user_id || null
      }).catch(() => null);
    }

    res.json({
      message: "Dokumen mahasiswa berhasil diunggah.",
      documentType: definition.type,
      documents
    });
  })
);

router.delete(
  "/:id",
  requireStudentWriteOperator,
  asyncHandler(async (req, res) => {
    const id = requireSafeId(req.params.id);

    let result = await query(
      "DELETE FROM users WHERE id = $1 AND role = 'mahasiswa' RETURNING id",
      [id]
    );

    if (result.rowCount === 0) {
      const studentCheck = await query(
        "SELECT user_id FROM students WHERE id = $1",
        [id]
      );

      if (studentCheck.rowCount > 0) {
        result = await query(
          "DELETE FROM users WHERE id = $1 AND role = 'mahasiswa' RETURNING id",
          [studentCheck.rows[0].user_id]
        );
      }
    }

    if (result.rowCount === 0) {
      return res.status(404).json({ message: "Mahasiswa tidak ditemukan." });
    }

    return res.json({ message: "Mahasiswa berhasil dihapus." });
  })
);

// ──────────────────────────────────────────────────────────────
// Student Periods (riwayat keanggotaan per tipe)
// ──────────────────────────────────────────────────────────────

router.get(
  "/:id/periods",
  asyncHandler(async (req, res) => {
    const studentId = requireSafeId(req.params.id);
    await ensureStudentPeriodsTable();

    const check = await query("SELECT id FROM students WHERE id = $1", [studentId]);
    if (check.rowCount === 0) {
      return res.status(404).json({ message: "Mahasiswa tidak ditemukan." });
    }

    const result = await query(
      `
      SELECT
        id,
        student_id,
        tipe,
        TO_CHAR(mulai,   'YYYY-MM-DD') AS mulai,
        TO_CHAR(selesai, 'YYYY-MM-DD') AS selesai,
        keterangan,
        created_at,
        updated_at
      FROM student_periods
      WHERE student_id = $1
      ORDER BY mulai ASC, created_at ASC
      `,
      [studentId]
    );

    res.json(result.rows);
  })
);

router.post(
  "/:id/periods",
  requireStudentWriteOperator,
  asyncHandler(async (req, res) => {
    const studentId = requireSafeId(req.params.id);
    await ensureStudentPeriodsTable();

    const { tipe, mulai, selesai, keterangan } = req.body;

    if (!tipe || !mulai) {
      return res.status(400).json({ message: "tipe dan mulai wajib diisi." });
    }

    if (!["Riset", "Magang"].includes(tipe)) {
      return res.status(400).json({ message: "tipe harus 'Riset' atau 'Magang'." });
    }

    const normalizedMulai = normalizeOptionalDate(mulai);
    const normalizedSelesai = selesai ? normalizeOptionalDate(selesai) : null;

    const check = await query("SELECT id FROM students WHERE id = $1", [studentId]);
    if (check.rowCount === 0) {
      return res.status(404).json({ message: "Mahasiswa tidak ditemukan." });
    }

    const timestamp = Date.now();
    const suffix = require("crypto").randomUUID().slice(0, 8);
    const periodId = `per_${timestamp}${suffix}`;

    const result = await query(
      `
      INSERT INTO student_periods (id, student_id, tipe, mulai, selesai, keterangan)
      VALUES ($1, $2, $3, $4::date, $5::date, $6)
      RETURNING
        id, student_id, tipe,
        TO_CHAR(mulai,   'YYYY-MM-DD') AS mulai,
        TO_CHAR(selesai, 'YYYY-MM-DD') AS selesai,
        keterangan, created_at
      `,
      [periodId, studentId, tipe, normalizedMulai, normalizedSelesai, keterangan || null]
    );

    res.status(201).json({
      message: "Periode berhasil ditambahkan.",
      data: result.rows[0]
    });
  })
);

router.patch(
  "/:id/periods/:periodId",
  requireStudentWriteOperator,
  asyncHandler(async (req, res) => {
    const studentId = requireSafeId(req.params.id);
    const periodId  = requireSafeId(req.params.periodId);
    await ensureStudentPeriodsTable();

    const { tipe, mulai, selesai, keterangan } = req.body;

    if (tipe !== undefined && !["Riset", "Magang"].includes(tipe)) {
      return res.status(400).json({ message: "tipe harus 'Riset' atau 'Magang'." });
    }

    const sets   = [];
    const params = [periodId, studentId];

    if (tipe !== undefined) {
      params.push(tipe);
      sets.push(`tipe = $${params.length}`);
    }

    if (hasOwn(req.body, "mulai")) {
      if (!mulai) return res.status(400).json({ message: "mulai tidak boleh kosong." });
      params.push(normalizeOptionalDate(mulai));
      sets.push(`mulai = $${params.length}::date`);
    }

    if (hasOwn(req.body, "selesai")) {
      params.push(selesai ? normalizeOptionalDate(selesai) : null);
      sets.push(`selesai = $${params.length}::date`);
    }

    if (hasOwn(req.body, "keterangan")) {
      params.push(keterangan || null);
      sets.push(`keterangan = $${params.length}`);
    }

    if (sets.length === 0) {
      return res.status(400).json({ message: "Tidak ada field yang diperbarui." });
    }

    sets.push("updated_at = NOW()");

    const result = await query(
      `
      UPDATE student_periods
      SET ${sets.join(", ")}
      WHERE id = $1 AND student_id = $2
      RETURNING
        id, student_id, tipe,
        TO_CHAR(mulai,   'YYYY-MM-DD') AS mulai,
        TO_CHAR(selesai, 'YYYY-MM-DD') AS selesai,
        keterangan, updated_at
      `,
      params
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ message: "Periode tidak ditemukan." });
    }

    res.json({
      message: "Periode berhasil diperbarui.",
      data: result.rows[0]
    });
  })
);

router.delete(
  "/:id/periods/:periodId",
  requireStudentWriteOperator,
  asyncHandler(async (req, res) => {
    const studentId = requireSafeId(req.params.id);
    const periodId  = requireSafeId(req.params.periodId);
    await ensureStudentPeriodsTable();

    const result = await query(
      "DELETE FROM student_periods WHERE id = $1 AND student_id = $2 RETURNING id",
      [periodId, studentId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ message: "Periode tidak ditemukan." });
    }

    res.json({ message: "Periode berhasil dihapus." });
  })
);

// ──────────────────────────────────────────────────────────────
// Dynamic Student Role Assignments & Effective Permissions
// ──────────────────────────────────────────────────────────────
const {
  listStudentRoleAssignments,
  assignStudentRole,
  revokeStudentRoleAssignment,
  resolveStudentEffectivePermissions
} = require("../../utils/rbacService");
const { extractRole, requireRoleStrict } = require("../../utils/roleGuard");
const { resolveStudentRecord } = require("../../utils/studentResolver");
const requireOperator = requireRoleStrict(["operator", "admin"]);

function getActorContext(req) {
  return {
    actorId: req.authUser?.id || null,
    actorRole: extractRole(req) || "ANONYMOUS",
    ip: req.ip || null
  };
}

async function assertCanReadStudentPermissions(req, studentId) {
  const actorRole = extractRole(req);
  if (actorRole === "operator" || actorRole === "admin" || actorRole === "dosen") {
    return;
  }
  const student = await resolveStudentRecord(studentId);
  if (!student || student.user_id !== req.authUser?.id) {
    const err = new Error("Akses ditolak. Anda hanya dapat melihat hak akses milik sendiri.");
    err.statusCode = 403;
    throw err;
  }
}

router.get(
  "/:id/role-assignments",
  asyncHandler(async (req, res) => {
    const studentId = requireSafeId(req.params.id);
    await assertCanReadStudentPermissions(req, studentId);

    const includeRevoked = req.query.includeRevoked === "true";
    const assignments = await listStudentRoleAssignments(studentId, { includeRevoked });
    res.json(assignments);
  })
);

router.post(
  "/:id/role-assignments",
  requireOperator,
  asyncHandler(async (req, res) => {
    const studentId = requireSafeId(req.params.id);
    const result = await assignStudentRole(studentId, req.body, getActorContext(req));
    res.status(201).json({
      message: "Penugasan role berhasil disimpan.",
      data: result
    });
  })
);

router.delete(
  "/:id/role-assignments/:assignmentId",
  requireOperator,
  asyncHandler(async (req, res) => {
    const assignmentId = requireSafeId(req.params.assignmentId);
    const reason = req.body?.reason || req.query?.reason;
    const result = await revokeStudentRoleAssignment(assignmentId, { reason }, getActorContext(req));
    res.json({
      message: "Penugasan role berhasil dicabut.",
      data: result
    });
  })
);

router.post(
  "/:id/role-assignments/:assignmentId/revoke",
  requireOperator,
  asyncHandler(async (req, res) => {
    const assignmentId = requireSafeId(req.params.assignmentId);
    const reason = req.body?.reason || req.query?.reason;
    const result = await revokeStudentRoleAssignment(assignmentId, { reason }, getActorContext(req));
    res.json({
      message: "Penugasan role berhasil dicabut.",
      data: result
    });
  })
);

router.get(
  "/:id/effective-permissions",
  asyncHandler(async (req, res) => {
    const studentId = requireSafeId(req.params.id);
    await assertCanReadStudentPermissions(req, studentId);

    const { projectId, divisionId } = req.query;
    const effective = await resolveStudentEffectivePermissions(studentId, {
      projectId: projectId ? String(projectId).trim() : null,
      divisionId: divisionId ? String(divisionId).trim() : null
    });
    res.json(effective);
  })
);

router._syncStudentResearchMemberships = syncStudentResearchMemberships;

module.exports = router;
