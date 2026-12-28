const express = require("express");
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const asyncHandler = require("../../utils/asyncHandler");
const { pool, query } = require("../../db/pool");
const { getSettingsAsync } = require("../../config/systemSettingsStore");
const { extractRole } = require("../../utils/roleGuard");
const { requireSafeId } = require("../../utils/securityValidation");
const { createNotification } = require("../../utils/notificationService");
const {
  formatAttendanceTime,
  getJakartaDateIso,
  getMonthBounds,
  maxIsoDate
} = require("../../utils/attendanceHistory");
const {
  URGENCY_CATEGORIES,
  addIsoDays,
  buildWfhQuotaSummary,
  ensureWfhQuotaRequestsTable,
  evaluateSessionEligibility,
  getApprovedWfhBonusForStudent,
  getWfhBonusRules
} = require("../../utils/wfhQuotaBonus");

const {
  validStart, readHistory, computeHistory, issuePreview, verifyPreview, insertAllocations
} = require("../../utils/wfhOvertimeHistory");

const router = express.Router();
const HISTORY_FIELDS = new Set([
  "claimType", "overtimeFrom", "previewToken", "projectId", "projectName", "urgencyCategory",
  "workSummary", "deliverableOutput", "blockersNextSteps", "supportingLink", "evidenceDataUrl", "evidenceName"
]);

const allocationStatus = `(
  SELECT r.status FROM wfh_overtime_allocations a
  JOIN wfh_quota_requests r ON r.id = a.request_id
  WHERE a.attendance_record_id = attendance_records.id AND r.student_id = attendance_records.student_id
    AND r.status IN ('Menunggu','Disetujui')
  ORDER BY (r.status = 'Disetujui') DESC LIMIT 1
)`;

const { getPrivateUploadDir, removeUploadFileFromAllRoots } = require("../../utils/privateUploadGuard");
const {
  assertValidUploadedBuffer,
  capFilenameBase,
  resolveContainedUploadPath
} = require("../../utils/uploadSecurity");
const EVIDENCE_UPLOAD_DIR = getPrivateUploadDir("wfh-quota-requests");

const MAX_EVIDENCE_SIZE = 5 * 1024 * 1024;

const ALLOWED_EVIDENCE_TYPES = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx"
};

const STATUS_PRIORITY = { Disetujui: 3, Menunggu: 2, Ditolak: 1 };

function isAdminOrOperator(role) {
  return role === "operator" || role === "admin";
}

function sanitizeFilenameBase(name) {
  return (
    String(name || "bukti-kerja")
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9-_]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "bukti-kerja"
  );
}

function pickEvidenceInput(body) {
  const candidates = [
    { dataUrl: body?.evidenceDataUrl, name: body?.evidenceName },
    { dataUrl: body?.fileDataUrl, name: body?.fileName },
    { dataUrl: body?.attachmentDataUrl, name: body?.attachmentName },
    { dataUrl: body?.photoDataUrl, name: body?.photoName }
  ];

  return (
    candidates.find((item) => typeof item.dataUrl === "string" && item.dataUrl.trim()) ||
    null
  );
}

function validateEvidencePayload(fileDataUrl, originalFileName) {
  const match = String(fileDataUrl || "").match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    const error = new Error("Format bukti kerja tidak valid. Gunakan data URL base64.");
    error.statusCode = 400;
    throw error;
  }

  const rawMime = String(match[1] || "").trim().toLowerCase();
  const base64Payload = match[2].replace(/\s/g, "");
  const extension = ALLOWED_EVIDENCE_TYPES[rawMime];

  if (!extension) {
    const error = new Error("Tipe bukti kerja harus JPG, PNG, WEBP, PDF, DOC, atau DOCX.");
    error.statusCode = 400;
    throw error;
  }

  const maxBase64Len = Math.ceil((MAX_EVIDENCE_SIZE * 4) / 3) + 4;
  if (base64Payload.length > maxBase64Len) {
    const error = new Error("Ukuran bukti kerja maksimal 5 MB.");
    error.statusCode = 400;
    throw error;
  }

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64Payload) || base64Payload.length % 4 !== 0) {
    const error = new Error("Payload bukti kerja base64 tidak valid.");
    error.statusCode = 400;
    throw error;
  }

  const buffer = Buffer.from(base64Payload, "base64");
  if (!buffer || buffer.length === 0) {
    const error = new Error("File bukti kerja kosong tidak dapat diunggah.");
    error.statusCode = 400;
    throw error;
  }

  if (buffer.length > MAX_EVIDENCE_SIZE) {
    const error = new Error("Ukuran bukti kerja maksimal 5 MB.");
    error.statusCode = 400;
    throw error;
  }

  const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  assertValidUploadedBuffer(buffer, mimeType, "Isi file bukti kerja tidak sesuai dengan tipe yang diunggah.");

  const baseName = capFilenameBase(sanitizeFilenameBase(originalFileName), 60);
  const storedFileName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${baseName}${extension}`;
  const displayName = String(originalFileName || `${baseName}${extension}`).trim().slice(0, 200);

  return {
    buffer,
    storedFileName,
    evidenceUrl: `/uploads/wfh-quota-requests/${storedFileName}`,
    evidenceName: displayName || `${baseName}${extension}`,
    evidenceMimeType: mimeType
  };
}

async function writeEvidenceFile(validated) {
  const targetPath = resolveContainedUploadPath(
    EVIDENCE_UPLOAD_DIR,
    "/uploads/wfh-quota-requests/",
    validated?.evidenceUrl
  );
  if (!targetPath) {
    const error = new Error("Path bukti kerja tidak valid.");
    error.stage = "write_evidence_file";
    throw error;
  }
  try {
    await fs.mkdir(EVIDENCE_UPLOAD_DIR, { recursive: true });
    await fs.writeFile(targetPath, validated.buffer);
  } catch (err) {
    if (err && typeof err === "object" && !err.stage) {
      err.stage = "write_evidence_file";
    }
    throw err;
  }
}

async function removeEvidenceFile(evidenceUrl) {
  try {
    await removeUploadFileFromAllRoots("wfh-quota-requests", evidenceUrl);
  } catch {
    // Ignore cleanup errors so primary operation result stays consistent
  }
}

function validateSupportingLink(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.length > 500) {
    const error = new Error("supportingLink maksimal 500 karakter.");
    error.statusCode = 400;
    throw error;
  }
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol)) {
      const error = new Error("supportingLink harus berupa URL http atau https yang valid.");
      error.statusCode = 400;
      throw error;
    }
  } catch (err) {
    if (err.statusCode) throw err;
    const error = new Error("supportingLink harus berupa URL http atau https yang valid.");
    error.statusCode = 400;
    throw error;
  }
  return trimmed;
}

async function resolveActiveMagangStudent(studentIdOrUserId, allowStudentId = false) {
  const lookup = String(studentIdOrUserId || "").trim();
  if (!lookup) {
    const error = new Error("Autentikasi mahasiswa diperlukan.");
    error.statusCode = 401;
    throw error;
  }

  const result = await query(
    `
    SELECT s.id, s.user_id, s.nim, s.tipe, s.status, COALESCE(s.wfh_quota, 0)::int AS wfh_quota, u.name
    FROM students s
    JOIN users u ON u.id = s.user_id
    WHERE s.user_id = $1 OR s.id = $1
    ORDER BY CASE WHEN s.user_id = $1 THEN 0 ELSE 1 END
    LIMIT 1
    `,
    [lookup]
  );

  if (result.rowCount === 0) {
    const error = new Error("Data mahasiswa tidak ditemukan.");
    error.statusCode = 404;
    throw error;
  }

  const student = result.rows[0];
  if (!allowStudentId && student.user_id !== lookup) {
    throw Object.assign(new Error("Data mahasiswa tidak ditemukan."), { statusCode: 404 });
  }
  if (String(student.status || "").trim() !== "Aktif") {
    const error = new Error("Fitur pengajuan tambahan kuota WFH hanya untuk mahasiswa aktif.");
    error.statusCode = 403;
    error.code = "STUDENT_NOT_ACTIVE";
    throw error;
  }

  if (String(student.tipe || "").trim().toLowerCase() !== "magang") {
    const error = new Error("Fitur pengajuan tambahan kuota WFH khusus untuk mahasiswa Magang.");
    error.statusCode = 403;
    error.code = "MAGANG_ONLY";
    throw error;
  }

  return student;
}

function claimPeriod(item) {
  return item.claimType === "overtime_history"
    ? `periode ${item.overtimeFrom} sampai ${item.overtimeThrough}`
    : `absensi ${item.attendanceDate}`;
}

function mapRequestRow(row) {
  return {
    id: row.id,
    studentId: row.student_id,
    studentName: row.student_name || null,
    nim: row.nim || null,
    tipe: row.tipe || null,
    attendanceRecordId: row.attendance_record_id,
    attendanceDate: row.attendance_date_text || null,
    ...(row.claim_type === "overtime_history" ? {
      overtimeFrom: row.overtime_from,
      overtimeThrough: row.overtime_through,
      overtimeSessions: row.overtime_sessions || []
    } : {}),
    targetMonth: row.target_month,
    claimType: row.claim_type,
    requestedDays: Number(row.requested_days || 1),
    checkInAt: row.check_in_at || null,
    checkOutAt: row.check_out_at || null,
    checkIn: formatAttendanceTime(row.check_in_at),
    checkOut: formatAttendanceTime(row.check_out_at),
    totalWorkHours: Number(row.total_work_hours || 0),
    overtimeHours: row.claim_type === "overtime_history"
      ? (row.overtime_sessions || []).reduce((sum, session) => sum + session.minutes, 0) / 60
      : Number(row.overtime_hours || 0),
    autoCheckout: Boolean(row.auto_checkout),
    checkoutSource: row.checkout_source || null,
    projectId: row.project_id || null,
    projectName: row.project_name,
    urgencyCategory: row.urgency_category,
    workSummary: row.work_summary,
    deliverableOutput: row.deliverable_output,
    blockersNextSteps: row.blockers_next_steps || null,
    supportingLink: row.supporting_link || null,
    evidenceUrl: row.evidence_url,
    evidenceName: row.evidence_name,
    evidenceMimeType: row.evidence_mime_type,
    status: row.status,
    reviewedBy: row.reviewed_by || null,
    reviewedByName: row.reviewed_by_name || null,
    reviewedAt: row.reviewed_at || null,
    reviewNote: row.review_note || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  };
}

const REQUEST_SELECT_SQL = `
  SELECT
    wqr.id,
    wqr.student_id,
    su.name AS student_name,
    s.nim,
    s.tipe,
    wqr.attendance_record_id,
    TO_CHAR(wqr.attendance_date, 'YYYY-MM-DD') AS attendance_date_text,
    TO_CHAR(wqr.overtime_from, 'YYYY-MM-DD') AS overtime_from,
    TO_CHAR(wqr.overtime_through, 'YYYY-MM-DD') AS overtime_through,
    (SELECT json_agg(json_build_object(
        'attendanceDate', to_char(a.attendance_date, 'YYYY-MM-DD'), 'minutes', a.minutes
      ) ORDER BY a.attendance_date, a.check_in_at, a.attendance_record_id)
      FROM wfh_overtime_allocations a WHERE a.request_id = wqr.id) AS overtime_sessions,
    wqr.target_month,
    wqr.claim_type,
    wqr.requested_days,
    wqr.total_work_hours,
    wqr.overtime_hours,
    wqr.project_id,
    wqr.project_name,
    wqr.urgency_category,
    wqr.work_summary,
    wqr.deliverable_output,
    wqr.blockers_next_steps,
    wqr.supporting_link,
    wqr.evidence_url,
    wqr.evidence_name,
    wqr.evidence_mime_type,
    wqr.status,
    wqr.reviewed_by,
    ru.name AS reviewed_by_name,
    wqr.reviewed_at,
    wqr.review_note,
    wqr.created_at,
    wqr.updated_at,
    ar.check_in_at,
    ar.check_out_at,
    ar.auto_checkout,
    ar.checkout_source
  FROM wfh_quota_requests wqr
  JOIN students s ON s.id = wqr.student_id
  JOIN users su ON su.id = s.user_id
  LEFT JOIN attendance_records ar ON ar.id = wqr.attendance_record_id
  LEFT JOIN users ru ON ru.id = wqr.reviewed_by
`;

async function fetchMappedRequestById(id, executor = query) {
  const run = typeof executor === "function" ? executor : (sql, params) => executor.query(sql, params);
  const result = await run(`${REQUEST_SELECT_SQL} WHERE wqr.id = $1 LIMIT 1`, [id]);
  return result.rowCount > 0 ? mapRequestRow(result.rows[0]) : null;
}

router.param("id", (req, res, next, value) => {
  try {
    req.params.id = requireSafeId(value, "id");
    next();
  } catch (error) {
    next(error);
  }
});

router.get(
  "/eligible-sessions",
  asyncHandler(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const role = extractRole(req);
    if (!["mahasiswa", "operator", "admin"].includes(role)) {
      return res.status(403).json({ message: "Akses ditolak." });
    }

    await ensureWfhQuotaRequestsTable();

    let student;
    try {
      const lookupId = role === "mahasiswa" ? req.authUser?.id : req.query.studentId;
      if (!lookupId) {
        return res.status(400).json({ message: "studentId wajib diisi." });
      }
      student = await resolveActiveMagangStudent(lookupId, isAdminOrOperator(role));
    } catch (error) {
      return res.status(error.statusCode || 403).json({
        message: error.message,
        ...(error.code ? { code: error.code } : {})
      });
    }

    const settings = await getSettingsAsync(pool);
    const rules = getWfhBonusRules(settings);
    const todayIso = getJakartaDateIso();
    const from = req.query.overtimeFrom;
    if (from !== undefined && (role !== "mahasiswa" || Object.keys(req.query).some(key => key !== "overtimeFrom" && key !== "_") ||
        !validStart(from, todayIso))) {
      return res.status(400).json({ message: "Gunakan hanya overtimeFrom (YYYY-MM-DD) sampai hari ini untuk akun mahasiswa sendiri." });
    }
    const targetMonth = todayIso.slice(0, 7);
    const monthStartIso = `${targetMonth}-01`;
    const windowStartIso = maxIsoDate(monthStartIso, addIsoDays(todayIso, -rules.wfhBonusClaimWindowDays));

    const [attendanceResult, existingRequestsResult] = await Promise.all([
      query(
        `
        SELECT id,
               TO_CHAR(attendance_date, 'YYYY-MM-DD') AS attendance_date_text,
               status,
               check_in_at,
               check_out_at,
               auto_checkout,
               checkout_source,
               ${allocationStatus} AS allocated_status
        FROM attendance_records
        WHERE student_id = $1
          AND attendance_date >= $2::date
          AND attendance_date <= $3::date
        ORDER BY attendance_date DESC, id DESC
        `,
        [student.id, windowStartIso, todayIso]
      ),
      query(
        `
        SELECT attendance_record_id, status, requested_days
        FROM wfh_quota_requests
        WHERE student_id = $1
          AND target_month = $2
        `,
        [student.id, targetMonth]
      )
    ]);

    let monthlyBonusUsed = 0;
    let monthlyBonusPending = 0;
    const statusByAttendanceId = new Map();

    for (const row of existingRequestsResult.rows || []) {
      if (row.status === "Disetujui") {
        monthlyBonusUsed += Number(row.requested_days || 1);
      } else if (row.status === "Menunggu") {
        monthlyBonusPending += Number(row.requested_days || 1);
      }

      if (row.attendance_record_id != null) {
        const prev = statusByAttendanceId.get(row.attendance_record_id);
        if (!prev || (STATUS_PRIORITY[row.status] || 0) > (STATUS_PRIORITY[prev] || 0)) {
          statusByAttendanceId.set(row.attendance_record_id, row.status);
        }
      }
    }

    const maxMonthlyBonusDays = rules.wfhBonusMaxMonthlyDays;
    const monthlyBonusRemaining = Math.max(0, maxMonthlyBonusDays - monthlyBonusUsed - monthlyBonusPending);
    const capReached = monthlyBonusUsed + monthlyBonusPending >= maxMonthlyBonusDays;

    const sessions = (attendanceResult.rows || []).map((record) => {
      const existingStatus = record.allocated_status || statusByAttendanceId.get(record.id) || null;
      const evaluation = evaluateSessionEligibility({
        record,
        settings,
        todayIso,
        existingRequestStatus: existingStatus
      });

      let eligible = evaluation.eligible;
      let ineligibleReason = evaluation.ineligibleReason;

      if (eligible && capReached) {
        eligible = false;
        ineligibleReason = `Batas maksimal tambahan WFH bulan ini (${maxMonthlyBonusDays} hari) telah tercapai.`;
      }

      return {
        attendanceRecordId: evaluation.attendanceRecordId,
        attendanceDate: evaluation.attendanceDate,
        claimType: evaluation.claimType,
        checkIn: formatAttendanceTime(record.check_in_at),
        checkOut: formatAttendanceTime(record.check_out_at),
        checkInAt: record.check_in_at || null,
        checkOutAt: record.check_out_at || null,
        totalWorkHours: evaluation.totalWorkHours,
        overtimeHours: evaluation.overtimeHours,
        autoCheckout: evaluation.autoCheckout,
        checkoutSource: evaluation.checkoutSource,
        isHoliday: evaluation.isHoliday,
        eligible,
        ineligibleReason,
        alreadyClaimed: evaluation.alreadyClaimed,
        existingRequestStatus: evaluation.existingRequestStatus
      };
    });

    let overtimePreview;
    if (from !== undefined) {
      try {
        const records = await readHistory(pool, student.id, from, todayIso);
        overtimePreview = issuePreview(computeHistory({
          studentId: student.id, userId: student.user_id, from, today: todayIso, settings, records,
          used: monthlyBonusUsed, pending: monthlyBonusPending
        }));
      } catch (error) {
        console.error("[WFH Overtime History] Preview error", {
          method: req.method,
          path: req.originalUrl || req.url,
          studentId: student.id,
          overtimeFrom: from,
          todayIso,
          pgCode: error?.code || null,
          constraint: error?.constraint || null,
          detail: error?.detail || null,
          table: error?.table || null,
          column: error?.column || null,
          syscall: error?.syscall || null,
          message: error?.message,
          stack: error?.stack
        });
        throw error;
      }
    }
    res.json({
      manualOvertimeEnabled: true,
      ...(overtimePreview ? { overtimePreview } : {}),
      targetMonth,
      monthlyBonusUsed,
      monthlyBonusPending,
      maxMonthlyBonusDays,
      monthlyBonusRemaining,
      rules,
      sessions
    });
  })
);

router.get(
  "/",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (!["mahasiswa", "operator", "admin"].includes(role)) {
      return res.status(403).json({ message: "Akses ditolak." });
    }

    await ensureWfhQuotaRequestsTable();

    const conditions = [];
    const params = [];

    if (role === "mahasiswa") {
      try {
        const student = await resolveActiveMagangStudent(req.authUser?.id);
        params.push(student.id);
        conditions.push(`wqr.student_id = $${params.length}`);
      } catch (error) {
        return res.status(error.statusCode || 403).json({
          message: error.message,
          ...(error.code ? { code: error.code } : {})
        });
      }
    } else if (req.query.studentId) {
      const safeStudentId = requireSafeId(String(req.query.studentId), "studentId");
      params.push(safeStudentId);
      conditions.push(`(wqr.student_id = $${params.length} OR s.user_id = $${params.length})`);
    }

    if (req.query.status) {
      const statusFilter = String(req.query.status).trim();
      if (!["Menunggu", "Disetujui", "Ditolak"].includes(statusFilter)) {
        return res.status(400).json({ message: "Filter status harus Menunggu, Disetujui, atau Ditolak." });
      }
      params.push(statusFilter);
      conditions.push(`wqr.status = $${params.length}`);
    }

    if (req.query.month) {
      const monthFilter = String(req.query.month).trim();
      if (!/^\d{4}-\d{2}$/.test(monthFilter)) {
        return res.status(400).json({ message: "Filter month wajib format YYYY-MM." });
      }
      params.push(monthFilter);
      conditions.push(`wqr.target_month = $${params.length}`);
    }

    if (req.query.claimType) {
      const claimTypeFilter = String(req.query.claimType).trim().toLowerCase();
      if (!["overtime", "holiday", "overtime_history"].includes(claimTypeFilter)) {
        return res.status(400).json({ message: "Filter claimType harus overtime, holiday, atau overtime_history." });
      }
      params.push(claimTypeFilter);
      conditions.push(`wqr.claim_type = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await query(
      `
      ${REQUEST_SELECT_SQL}
      ${whereClause}
      ORDER BY wqr.created_at DESC, wqr.id DESC
      LIMIT 200
      `,
      params
    );

    res.json({
      items: result.rows.map(mapRequestRow)
    });
  })
);

router.post(
  "/",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (role !== "mahasiswa") {
      return res.status(403).json({
        message: "Hanya mahasiswa Magang aktif yang dapat mengajukan tambahan kuota WFH."
      });
    }

    await ensureWfhQuotaRequestsTable();

    let student;
    try {
      student = await resolveActiveMagangStudent(req.authUser?.id);
    } catch (error) {
      return res.status(error.statusCode || 403).json({
        message: error.message,
        ...(error.code ? { code: error.code } : {})
      });
    }

    const body = req.body || {};
    const rawAttendanceRecordId = body.attendanceRecordId ?? body.attendance_record_id;
    const historyClaim = body.claimType === "overtime_history";
    if (historyClaim) {
      if (Object.keys(body).some(key => !HISTORY_FIELDS.has(key) ||
          (body[key] != null && typeof body[key] !== "string")) || Object.keys(req.query || {}).some(key => key !== "_") ||
          !validStart(body.overtimeFrom, getJakartaDateIso()) || !body.previewToken) {
        return res.status(400).json({ message: "Gunakan tanggal mulai yang valid dan token pratinjau tanpa data sesi tambahan." });
      }
    } else if (Object.hasOwn(body, "overtimeFrom") || Object.hasOwn(body, "previewToken")) {
      return res.status(400).json({ message: "Jangan gabungkan klaim per sesi dan akumulasi lembur." });
    } else if (!rawAttendanceRecordId) {
      return res.status(400).json({ message: "attendanceRecordId wajib diisi." });
    }
    const attendanceRecordId = historyClaim ? null : requireSafeId(String(rawAttendanceRecordId), "attendanceRecordId");

    const urgencyCategory = String(body.urgencyCategory ?? body.urgency_category ?? "").trim();
    if (!URGENCY_CATEGORIES.includes(urgencyCategory)) {
      return res.status(400).json({
        message: `urgencyCategory wajib salah satu dari: ${URGENCY_CATEGORIES.join(", ")}.`
      });
    }

    const workSummary = String(body.workSummary ?? body.work_summary ?? "").trim();
    if (!workSummary) {
      return res.status(400).json({ message: "workSummary (ringkasan pekerjaan) wajib diisi." });
    }
    if (workSummary.length > 2000) {
      return res.status(400).json({ message: "workSummary maksimal 2000 karakter." });
    }

    const deliverableOutput = String(body.deliverableOutput ?? body.deliverable_output ?? "").trim();
    if (!deliverableOutput) {
      return res.status(400).json({ message: "deliverableOutput (output/hasil nyata) wajib diisi." });
    }
    if (deliverableOutput.length > 2000) {
      return res.status(400).json({ message: "deliverableOutput maksimal 2000 karakter." });
    }

    const blockersNextStepsRaw = String(body.blockersNextSteps ?? body.blockers_next_steps ?? "").trim();
    if (blockersNextStepsRaw.length > 2000) {
      return res.status(400).json({ message: "blockersNextSteps maksimal 2000 karakter." });
    }
    const blockersNextSteps = blockersNextStepsRaw || null;

    let supportingLink = null;
    try {
      supportingLink = validateSupportingLink(body.supportingLink ?? body.supporting_link);
    } catch (error) {
      return res.status(error.statusCode || 400).json({ message: error.message });
    }

    const rawProjectId = String(body.projectId ?? body.project_id ?? "").trim();
    const rawProjectName = String(body.projectName ?? body.project_name ?? "").trim();
    let finalProjectId = null;
    let finalProjectName = rawProjectName;

    if (rawProjectId) {
      const safeProjectId = requireSafeId(rawProjectId, "projectId");
      const projectResult = await query(
        `SELECT id, COALESCE(short_title, title) AS name FROM research_projects WHERE id = $1 LIMIT 1`,
        [safeProjectId]
      );
      if (projectResult.rowCount === 0) {
        return res.status(400).json({ message: "Project riset tidak ditemukan." });
      }
      finalProjectId = projectResult.rows[0].id;
      finalProjectName = projectResult.rows[0].name || rawProjectName || "Kegiatan Riset";
    } else if (!finalProjectName) {
      return res.status(400).json({
        message: "projectId atau projectName (mis. 'Kegiatan Lab Umum') wajib diisi."
      });
    }

    const evidenceInput = pickEvidenceInput(body);
    if (!evidenceInput) {
      return res.status(400).json({
        message: "Bukti kerja wajib diunggah (JPG/PNG/WEBP/PDF/DOC/DOCX, maks 5 MB)."
      });
    }

    let validatedEvidence;
    try {
      validatedEvidence = validateEvidencePayload(evidenceInput.dataUrl.trim(), evidenceInput.name);
    } catch (error) {
      return res.status(error.statusCode || 400).json({ message: error.message });
    }

    const requestId = `WFHREQ-${Date.now()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const client = await pool.connect();
    let createdItem;
    let evidencePath;
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        "SELECT id, user_id, tipe, status FROM students WHERE id = $1 FOR UPDATE", [student.id]
      );
      const owner = locked.rows[0];
      if (!owner || owner.user_id !== req.authUser.id || String(owner.status).trim() !== "Aktif" ||
          String(owner.tipe).trim().toLowerCase() !== "magang") {
        await client.query("ROLLBACK");
        return res.status(403).json({ message: "Hanya mahasiswa Magang aktif yang dapat mengajukan." });
      }

      const settings = await getSettingsAsync(client);
      const rules = getWfhBonusRules(settings);
      const todayIso = getJakartaDateIso();
      const targetMonth = todayIso.slice(0, 7);
      const usage = await client.query(
        `SELECT COALESCE(SUM(requested_days), 0)::int AS total_days,
                COALESCE(SUM(requested_days) FILTER (WHERE status = 'Disetujui'), 0)::int AS approved
         FROM wfh_quota_requests WHERE student_id = $1 AND target_month = $2
           AND status IN ('Menunggu', 'Disetujui')`, [student.id, targetMonth]
      );
      const totalDays = Number(usage.rows[0]?.total_days || 0);
      const approved = Number(usage.rows[0]?.approved || 0);
      let evaluation;
      let allocations;
      let requestedDays = 1;

      if (historyClaim) {
        const records = await readHistory(client, student.id, body.overtimeFrom, todayIso, true);
        const history = computeHistory({
          studentId: student.id, userId: student.user_id, from: body.overtimeFrom, today: todayIso, settings, records,
          used: approved, pending: totalDays - approved
        });
        const verification = verifyPreview(history, body.previewToken);
        const dayRolledOver = todayIso !== getJakartaDateIso();
        if (!verification.ok || dayRolledOver) {
          console.warn("[WFH Overtime History] Stale preview rejected", {
            reason: dayRolledOver ? "DAY_ROLLOVER" : verification.reason,
            studentId: student.id,
            overtimeFrom: body.overtimeFrom,
            todayIso,
            targetMonth,
            used: approved,
            pending: totalDays - approved,
            requestedDays: history.preview.requestedDays,
            totalMinutes: history.preview.totalMinutes,
            sessionCount: history.preview.sessions.length,
            expiresAt: verification.expiresAt || null
          });
          await client.query("ROLLBACK");
          return res.status(409).json({
            code: "STALE_OVERTIME_PREVIEW",
            message: "Pratinjau kedaluwarsa atau saldo berubah. Silakan hitung ulang akumulasi lembur."
          });
        }
        allocations = history.allocations;
        requestedDays = history.preview.requestedDays;
        evaluation = {
          claimType: "overtime_history", attendanceDate: null, targetMonth, totalWorkHours: 0,
          overtimeHours: requestedDays * history.preview.minutesPerDay / 60
        };
      } else {
        const attendance = await client.query(
          `SELECT id, student_id, TO_CHAR(attendance_date, 'YYYY-MM-DD') AS attendance_date_text,
                  status, check_in_at, check_out_at, auto_checkout, checkout_source,
                  ${allocationStatus} AS allocated_status
           FROM attendance_records WHERE id = $1 AND student_id = $2 FOR UPDATE`,
          [attendanceRecordId, student.id]
        );
        const record = attendance.rows[0];
        if (!record) {
          await client.query("ROLLBACK");
          return res.status(404).json({ message: "Sesi absensi tidak ditemukan." });
        }
        evaluation = evaluateSessionEligibility({ record, settings, todayIso });
        if (!evaluation.eligible) {
          await client.query("ROLLBACK");
          return res.status(400).json({ message: evaluation.ineligibleReason, code: evaluation.ineligibleCode });
        }
        const existing = await client.query(
          `SELECT id, status FROM wfh_quota_requests WHERE student_id = $1 AND attendance_record_id = $2
           AND status IN ('Menunggu', 'Disetujui') LIMIT 1`, [student.id, attendanceRecordId]
        );
        if (record.allocated_status || existing.rowCount) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            message: "Sesi absensi ini sudah memiliki pengajuan aktif atau disetujui.",
            code: "DUPLICATE_SESSION_CLAIM"
          });
        }
        if (totalDays >= rules.wfhBonusMaxMonthlyDays) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            message: `Batas maksimal pengajuan tambahan WFH bulan ini (${rules.wfhBonusMaxMonthlyDays} hari) telah tercapai.`,
            code: "MONTHLY_BONUS_CAP_REACHED"
          });
        }
      }

      evidencePath = validatedEvidence.evidenceUrl;
      await writeEvidenceFile(validatedEvidence);
      await client.query(
        `
        INSERT INTO wfh_quota_requests (
          id,
          student_id,
          attendance_record_id,
          claim_type,
          attendance_date,
          target_month,
          requested_days,
          total_work_hours,
          overtime_hours,
          project_id,
          project_name,
          urgency_category,
          work_summary,
          deliverable_output,
          blockers_next_steps,
          supporting_link,
          evidence_url,
          evidence_name,
          evidence_mime_type,
          status, overtime_from, overtime_through
        )
        VALUES (
          $1, $2, $3, $4, $5::date, $6, $19, $7, $8,
          $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, 'Menunggu', $20::date, $21::date
        )
        `,
        [
          requestId,
          student.id,
          attendanceRecordId,
          evaluation.claimType,
          evaluation.attendanceDate,
          evaluation.targetMonth,
          evaluation.totalWorkHours,
          evaluation.overtimeHours,
          finalProjectId,
          finalProjectName,
          urgencyCategory,
          workSummary,
          deliverableOutput,
          blockersNextSteps,
          supportingLink,
          validatedEvidence.evidenceUrl,
          validatedEvidence.evidenceName,
          validatedEvidence.evidenceMimeType,
          requestedDays,
          historyClaim ? body.overtimeFrom : null,
          historyClaim ? todayIso : null
        ]
      );

      if (allocations) await insertAllocations(client, requestId, allocations);
      createdItem = await fetchMappedRequestById(requestId, client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (evidencePath) await removeEvidenceFile(evidencePath);
      if (error?.code === "23505") {
        return res.status(409).json({
          message: "Sesi absensi ini sudah memiliki pengajuan aktif atau disetujui.",
          code: "DUPLICATE_SESSION_CLAIM"
        });
      }
      console.error("[WFH Quota Request] Create error", {
        method: req.method,
        path: req.originalUrl || req.url,
        claimType: historyClaim ? "overtime_history" : "session",
        studentId: student.id,
        overtimeFrom: historyClaim ? body.overtimeFrom : null,
        pgCode: error?.code || null,
        constraint: error?.constraint || null,
        detail: error?.detail || null,
        table: error?.table || null,
        column: error?.column || null,
        syscall: error?.syscall || null,
        errno: error?.errno || null,
        stage: error?.stage || null,
        message: error?.message,
        stack: error?.stack
      });
      throw error;
    } finally {
      client.release();
    }

    const operatorsResult = await query(
      "SELECT id FROM users WHERE role = 'operator' AND is_active = TRUE"
    );
    const claimLabel = historyClaim ? "Akumulasi Lembur" : createdItem.claimType === "holiday" ? "Hadir Hari Libur" : "Lembur Hari Kerja";
    await Promise.all(
      (operatorsResult.rows || []).map((op) =>
        createNotification({
          recipientUserId: op.id,
          senderUserId: student.user_id,
          type: "cuti",
          eventId: "cuti_request",
          title: "Pengajuan Tambahan Kuota WFH Baru",
          body: `${student.name} (${student.nim}) mengajukan tambahan kuota WFH (+${createdItem.requestedDays} hari) jalur ${claimLabel} untuk ${claimPeriod(createdItem)}.`
        }).catch(() => {})
      )
    );

    res.status(201).json({
      message: "Pengajuan tambahan kuota WFH berhasil dikirim.",
      item: createdItem
    });
  })
);

router.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (role !== "mahasiswa") {
      return res.status(403).json({
        message: "Hanya mahasiswa pemilik yang dapat membatalkan pengajuan."
      });
    }

    await ensureWfhQuotaRequestsTable();

    let student;
    try {
      student = await resolveActiveMagangStudent(req.authUser?.id);
    } catch (error) {
      return res.status(error.statusCode || 403).json({
        message: error.message,
        ...(error.code ? { code: error.code } : {})
      });
    }

    const existingResult = await query(
      `
      SELECT id, student_id, status, evidence_url
      FROM wfh_quota_requests
      WHERE id = $1
      LIMIT 1
      `,
      [req.params.id]
    );

    if (existingResult.rowCount === 0) {
      return res.status(404).json({ message: "Pengajuan tambahan kuota WFH tidak ditemukan." });
    }

    const existing = existingResult.rows[0];
    if (String(existing.student_id) !== String(student.id)) {
      return res.status(403).json({ message: "Anda hanya dapat membatalkan pengajuan milik sendiri." });
    }

    if (existing.status !== "Menunggu") {
      return res.status(400).json({
        message: "Hanya pengajuan dengan status Menunggu yang dapat dibatalkan."
      });
    }

    const deleted = await query(
      `
      WITH owner AS (
        SELECT id FROM students WHERE id = $2 AND user_id = $3 FOR UPDATE
      )
      DELETE FROM wfh_quota_requests
      WHERE id = $1
        AND student_id = (SELECT id FROM owner)
        AND status = 'Menunggu'
      RETURNING id
      `,
      [req.params.id, student.id, req.authUser.id]
    );

    if (deleted.rowCount === 0) {
      return res.status(409).json({
        message: "Pengajuan tidak dapat dibatalkan karena statusnya sudah berubah."
      });
    }

    await removeEvidenceFile(existing.evidence_url);

    res.json({
      message: "Pengajuan tambahan kuota WFH berhasil dibatalkan.",
      id: req.params.id
    });
  })
);

router.patch(
  "/:id/status",
  asyncHandler(async (req, res) => {
    const role = extractRole(req);
    if (!isAdminOrOperator(role)) {
      return res.status(403).json({
        message: "Hanya admin atau operator yang dapat memproses pengajuan tambahan kuota WFH."
      });
    }

    await ensureWfhQuotaRequestsTable();

    const status = String(req.body?.status || "").trim();
    const reviewNoteRaw = String(req.body?.reviewNote ?? req.body?.review_note ?? "").trim();

    if (!["Disetujui", "Ditolak"].includes(status)) {
      return res.status(400).json({
        message: "status harus 'Disetujui' atau 'Ditolak'."
      });
    }

    if (status === "Ditolak" && !reviewNoteRaw) {
      return res.status(400).json({
        message: "Alasan penolakan (reviewNote) wajib diisi saat menolak pengajuan."
      });
    }

    const reviewNote = reviewNoteRaw || null;
    const reviewerId = req.authUser?.id || null;

    const client = await pool.connect();
    let requestRow = null;
    let updatedItem = null;
    let studentBaseWfhQuota = 0;

    try {
      await client.query("BEGIN");

      // Acquire student lock BEFORE locking wfh_quota_requests to match POST / lock order (prevents deadlocks)
      const ownerLookup = await client.query(
        `SELECT student_id FROM wfh_quota_requests WHERE id = $1 LIMIT 1`,
        [req.params.id]
      );

      if (ownerLookup.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Pengajuan tambahan kuota WFH tidak ditemukan." });
      }

      const studentLock = await client.query(
        `SELECT COALESCE(wfh_quota, 0)::int AS wfh_quota FROM students WHERE id = $1 FOR UPDATE`,
        [ownerLookup.rows[0].student_id]
      );
      studentBaseWfhQuota = Number(studentLock.rows[0]?.wfh_quota || 0);

      const existingResult = await client.query(
        `
        SELECT
          wqr.id,
          wqr.student_id,
          wqr.attendance_record_id,
          TO_CHAR(wqr.attendance_date, 'YYYY-MM-DD') AS attendance_date_text,
          wqr.target_month,
          wqr.claim_type,
          wqr.requested_days,
          wqr.status,
          s.user_id AS student_user_id,
          COALESCE(s.wfh_quota, 0)::int AS base_wfh_quota,
          u.name AS student_name
        FROM wfh_quota_requests wqr
        JOIN students s ON s.id = wqr.student_id
        JOIN users u ON u.id = s.user_id
        WHERE wqr.id = $1
        FOR UPDATE OF wqr
        `,
        [req.params.id]
      );

      if (existingResult.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Pengajuan tambahan kuota WFH tidak ditemukan." });
      }

      requestRow = existingResult.rows[0];
      studentBaseWfhQuota = Number(requestRow.base_wfh_quota || studentBaseWfhQuota);

      if (requestRow.status !== "Menunggu") {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message: `Pengajuan sudah berstatus '${requestRow.status}' dan tidak dapat diubah lagi.`,
          code: "REQUEST_IMMUTABLE"
        });
      }

      if (status === "Disetujui") {
        const rules = getWfhBonusRules(await getSettingsAsync(client));
        const approvedResult = await client.query(
          `
          SELECT COALESCE(SUM(requested_days), 0)::int AS approved_days
          FROM wfh_quota_requests
          WHERE student_id = $1
            AND target_month = $2
            AND status = 'Disetujui'
          `,
          [requestRow.student_id, requestRow.target_month]
        );

        const approvedDays = Number(approvedResult.rows[0]?.approved_days || 0);
        const requestedDays = Number(requestRow.requested_days || 1);

        if (approvedDays + requestedDays > rules.wfhBonusMaxMonthlyDays) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            message: `Persetujuan ditolak karena melebihi batas maksimal tambahan WFH bulan ini (${rules.wfhBonusMaxMonthlyDays} hari).`,
            code: "MONTHLY_BONUS_CAP_REACHED"
          });
        }
      }

      await client.query(
        `
        UPDATE wfh_quota_requests
        SET status = $2,
            reviewed_by = $3,
            reviewed_at = NOW(),
            review_note = $4,
            updated_at = NOW()
        WHERE id = $1
        `,
        [req.params.id, status, reviewerId, reviewNote]
      );

      updatedItem = await fetchMappedRequestById(req.params.id, client);
      await client.query(
        `
        INSERT INTO audit_logs (id, user_id, user_role, action, target, ip, detail)
        VALUES ($1, $2, 'Operator', $3, 'wfh_quota_request', $4, $5::jsonb)
        `,
        [
          `AUD-WFH-${Date.now()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          reviewerId,
          status === "Disetujui" ? "Approve" : "Update",
          req.ip || null,
          JSON.stringify({
            wfh_quota_request_id: requestRow.id,
            student_id: requestRow.student_id,
            student_name: requestRow.student_name || null,
            attendance_record_id: requestRow.attendance_record_id,
            attendance_date: requestRow.attendance_date_text,
            target_month: requestRow.target_month,
            claim_type: requestRow.claim_type,
            requested_days: Number(requestRow.requested_days || 1),
            overtime_from: updatedItem.overtimeFrom,
            overtime_through: updatedItem.overtimeThrough,
            overtime_sessions: updatedItem.overtimeSessions,
            previous_status: "Menunggu",
            status,
            review_note: reviewNote
          })
        ]
      );

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    if (requestRow?.student_user_id) {
      const notifTitle =
        status === "Disetujui"
          ? "Tambahan Kuota WFH Disetujui"
          : "Pengajuan Tambahan Kuota WFH Ditolak";
      const notifBody =
        status === "Disetujui"
          ? `Pengajuan tambahan kuota WFH (+${Number(requestRow.requested_days || 1)} hari) untuk ${claimPeriod(updatedItem)} telah disetujui dan berlaku pada bulan ${requestRow.target_month}.`
          : `Pengajuan tambahan kuota WFH untuk ${claimPeriod(updatedItem)} ditolak. Catatan: ${reviewNote}.`;

      await createNotification({
        recipientUserId: requestRow.student_user_id,
        senderUserId: reviewerId,
        type: "cuti",
        eventId: "cuti_request",
        title: notifTitle,
        body: notifBody
      }).catch(() => {});
    }

    const monthBounds = getMonthBounds(`${requestRow.target_month}-01`);
    const [bonusWfhQuota, wfhUsedResult] = await Promise.all([
      getApprovedWfhBonusForStudent(requestRow.student_id, requestRow.target_month),
      query(
        `
        SELECT COUNT(*)::int AS used
        FROM leave_requests
        WHERE student_id = $1
          AND status = 'Disetujui'
          AND jenis_pengajuan = 'wfh'
          AND counts_against_wfh_quota IS NOT FALSE
          AND periode_start BETWEEN $2::date AND $3::date
        `,
        [requestRow.student_id, monthBounds.startDate, monthBounds.endDate]
      )
    ]);

    const wfhSummary = {
      targetMonth: requestRow.target_month,
      ...buildWfhQuotaSummary({
        baseWfhQuota: studentBaseWfhQuota,
        bonusWfhQuota,
        wfhUsed: Number(wfhUsedResult.rows[0]?.used || 0)
      })
    };

    res.json({
      message:
        status === "Disetujui"
          ? "Pengajuan tambahan kuota WFH berhasil disetujui."
          : "Pengajuan tambahan kuota WFH berhasil ditolak.",
      item: updatedItem,
      wfhSummary
    });
  })
);

module.exports = router;
