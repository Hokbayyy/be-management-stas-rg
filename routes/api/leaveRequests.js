const express = require("express");
const asyncHandler = require("../../utils/asyncHandler");
const { query } = require("../../db/pool");
const { buildWhereClause } = require("../../utils/queryFilters");
const { getSettingsAsync } = require("../../config/systemSettingsStore");
const { extractRole } = require("../../utils/roleGuard");
const { resolveStudentId } = require("../../utils/studentResolver");
const { createNotification } = require("../../utils/notificationService");
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { requireSafeId } = require("../../utils/securityValidation");
const { getJakartaMonthBounds } = require("../../utils/jakartaWeek");
const { syncStudentLeaveToPicket } = require("../../utils/picketService");
const { resolvePhotoUrl } = require("../../utils/photoUrl");
const {
  ensureWfhQuotaRequestsTable,
  getApprovedWfhBonusForStudent
} = require("../../utils/wfhQuotaBonus");

const router = express.Router();

const { getPrivateUploadDir, removeUploadFileFromAllRoots } = require("../../utils/privateUploadGuard");
const LEAVE_REQUEST_UPLOAD_DIR = getPrivateUploadDir("leave-requests");

const MAX_LEAVE_ATTACHMENT_SIZE = 10 * 1024 * 1024;

const ALLOWED_LEAVE_ATTACHMENT_TYPES = {
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg"
};

let ensureLeaveColumnsPromise = null;

async function ensureLeaveColumns() {
  if (!ensureLeaveColumnsPromise) {
    ensureLeaveColumnsPromise = (async () => {
      await query(`
        ALTER TABLE students
        ADD COLUMN IF NOT EXISTS wfh_quota INTEGER NOT NULL DEFAULT 0
      `);

      await query(`
        ALTER TABLE leave_requests
        ADD COLUMN IF NOT EXISTS jenis_pengajuan TEXT NOT NULL DEFAULT 'cuti',
        ADD COLUMN IF NOT EXISTS counts_against_leave_quota BOOLEAN NOT NULL DEFAULT TRUE,
        ADD COLUMN IF NOT EXISTS counts_against_wfh_quota BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS kategori_kegiatan TEXT,
        ADD COLUMN IF NOT EXISTS file_url TEXT,
        ADD COLUMN IF NOT EXISTS file_name TEXT,
        ADD COLUMN IF NOT EXISTS file_size BIGINT,
        ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      `);

      await query(`
        ALTER TABLE leave_requests
        DROP CONSTRAINT IF EXISTS leave_requests_jenis_pengajuan_check,
        ADD CONSTRAINT leave_requests_jenis_pengajuan_check
          CHECK (jenis_pengajuan IN ('cuti', 'izin', 'sakit', 'wfh', 'tugas_luar'))
      `);

      await ensureWfhQuotaRequestsTable();
    })();
  }

  await ensureLeaveColumnsPromise;
}

function normalizeLeaveType(value) {
  const normalized = String(value || "cuti").trim().toLowerCase();
  return ["cuti", "izin", "sakit", "wfh", "tugas_luar"].includes(normalized) ? normalized : null;
}

function getLeaveLabel(type) {
  if (type === "izin") return "izin";
  if (type === "sakit") return "sakit";
  if (type === "wfh") return "WFH";
  if (type === "tugas_luar") return "Tugas Luar Kampus";
  return "cuti";
}

function parseDateOnly(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function inclusiveDays(startDate, endDate) {
  const diffMs = endDate.getTime() - startDate.getTime();
  return Math.floor(diffMs / (1000 * 60 * 60 * 24)) + 1;
}

function sanitizeFilenameBase(name) {
  return (
    String(name || "lampiran-cuti")
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9-_]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "lampiran-cuti"
  );
}

function pickLeaveAttachment(body) {
  const candidates = [
    { dataUrl: body?.fileDataUrl, name: body?.fileName },
    { dataUrl: body?.attachmentDataUrl, name: body?.attachmentName },
    { dataUrl: body?.buktiPendukungDataUrl, name: body?.buktiPendukungName },
    { dataUrl: body?.lampiranDataUrl, name: body?.lampiranName }
  ];

  return candidates.find(
    (item) => typeof item.dataUrl === "string" && item.dataUrl.trim()
  ) || null;
}

async function saveLeaveAttachment(fileDataUrl, originalFileName) {
  const match = String(fileDataUrl || "").match(/^data:([^;]+);base64,(.+)$/);

  if (!match) {
    const error = new Error("Format lampiran tidak valid. Gunakan data URL base64.");
    error.statusCode = 400;
    throw error;
  }

  const mimeType = match[1];
  const base64Payload = match[2].replace(/\s/g, "");
  const extension = ALLOWED_LEAVE_ATTACHMENT_TYPES[mimeType];

  if (!extension) {
    const error = new Error("Tipe lampiran harus PDF, DOC, DOCX, PNG, atau JPG.");
    error.statusCode = 400;
    throw error;
  }

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64Payload) || base64Payload.length % 4 !== 0) {
    const error = new Error("Lampiran base64 tidak valid.");
    error.statusCode = 400;
    throw error;
  }

  let buffer;

  try {
    buffer = Buffer.from(base64Payload, "base64");
  } catch {
    const error = new Error("Lampiran base64 tidak valid.");
    error.statusCode = 400;
    throw error;
  }

  if (!buffer || buffer.length === 0) {
    const error = new Error("Lampiran kosong tidak dapat diunggah.");
    error.statusCode = 400;
    throw error;
  }

  if (buffer.length > MAX_LEAVE_ATTACHMENT_SIZE) {
    const error = new Error("Ukuran lampiran maksimal 10 MB.");
    error.statusCode = 400;
    throw error;
  }

  const { assertValidUploadedBuffer, capFilenameBase } = require("../../utils/uploadSecurity");
  assertValidUploadedBuffer(buffer, mimeType, "Isi file lampiran tidak sesuai dengan tipe yang diunggah.");

  await fs.mkdir(LEAVE_REQUEST_UPLOAD_DIR, { recursive: true });

  const baseName = capFilenameBase(sanitizeFilenameBase(originalFileName), 60);
  const fileName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${baseName}${extension}`;

  await fs.writeFile(path.join(LEAVE_REQUEST_UPLOAD_DIR, fileName), buffer);

  return {
    fileUrl: `/uploads/leave-requests/${fileName}`,
    fileName: originalFileName || `${baseName}${extension}`,
    fileSize: buffer.length
  };
}

function resolveLeaveAttachmentPath(fileUrl) {
  const normalizedUrl = String(fileUrl || "").trim();

  if (!normalizedUrl.startsWith("/uploads/leave-requests/")) {
    return null;
  }

  return path.join(LEAVE_REQUEST_UPLOAD_DIR, path.basename(normalizedUrl));
}

async function removeLeaveAttachment(fileUrl) {
  await removeUploadFileFromAllRoots("leave-requests", fileUrl);
}

function mapLeaveRequestRow(row, req = null) {
  const studentPhotoUrl = resolvePhotoUrl(req, row.student_photo_url || row.studentPhotoUrl);
  return {
    ...row,
    kategori_kegiatan: row.kategori_kegiatan || null,
    kategoriKegiatan: row.kategori_kegiatan || null,
    counts_against_wfh_quota: Boolean(row.counts_against_wfh_quota),
    countsAgainstWfhQuota: Boolean(row.counts_against_wfh_quota),
    file_url: row.file_url || null,
    fileUrl: row.file_url || null,
    file_name: row.file_name || null,
    fileName: row.file_name || null,
    created_at: row.created_at || null,
    createdAt: row.created_at || null,
    student_photo_url: studentPhotoUrl,
    studentPhotoUrl
  };
}

async function getEffectiveWfhQuotaForDate(studentId, baseWfhQuota, referenceDate = null) {
  const monthBounds = getJakartaMonthBounds(referenceDate ? new Date(referenceDate) : new Date());
  const targetMonth = monthBounds.startDate.slice(0, 7);
  const bonusWfhQuota = await getApprovedWfhBonusForStudent(studentId, targetMonth);
  const base = Math.max(0, Number(baseWfhQuota || 0));
  return {
    baseWfhQuota: base,
    bonusWfhQuota,
    effectiveWfhQuota: base + bonusWfhQuota
  };
}

async function countApprovedWfhRequests(studentId, referenceDate = null, excludeRequestId = null) {
  const monthBounds = getJakartaMonthBounds(referenceDate ? new Date(referenceDate) : new Date());
  const result = await query(
    `
    SELECT COUNT(*)::int AS used
    FROM leave_requests
    WHERE student_id = $1
      AND status = 'Disetujui'
      AND jenis_pengajuan = 'wfh'
      AND counts_against_wfh_quota = TRUE
      AND periode_start BETWEEN $2::date AND $3::date
      AND ($4::text IS NULL OR id <> $4)
    `,
    [studentId, monthBounds.startDate, monthBounds.endDate, excludeRequestId || null]
  );

  return Number(result.rows[0]?.used || 0);
}

router.get(
  "/",
  asyncHandler(async (req, res) => {
    await ensureLeaveColumns();

    const role = extractRole(req);
    const { status } = req.query;
    let requestedStudentId = req.query.studentId;

    // Mahasiswa hanya boleh lihat miliknya sendiri
    if (role === "mahasiswa") {
      const myStudentId = await resolveStudentId(req.authUser.id);
      if (!myStudentId) {
        return res.status(404).json({ message: "Data mahasiswa tidak ditemukan." });
      }
      requestedStudentId = myStudentId;
    }

    const resolvedStudentId = requestedStudentId
      ? await resolveStudentId(String(requestedStudentId))
      : null;

    if (requestedStudentId && !resolvedStudentId) {
      return res.status(404).json({ message: "Mahasiswa tidak ditemukan." });
    }

    const { whereClause, params } = buildWhereClause([
      { value: status, sql: (index) => `lr.status = $${index}` },
      { value: resolvedStudentId, sql: (index) => `lr.student_id = $${index}` }
    ]);

    const result = await query(
      `
      SELECT 
        lr.id,
        lr.student_id,
        su.name AS student_name,
        su.initials AS student_initials,
        su.photo_url AS student_photo_url,
        s.nim,
        lr.project_id,
        rp.short_title AS project_name,
        lr.periode_start,
        lr.periode_end,
        lr.durasi,
        lr.jenis_pengajuan,
        lr.jenis_pengajuan AS jenis,
        lr.counts_against_leave_quota,
        lr.counts_against_wfh_quota,
        lr.kategori_kegiatan,
        lr.alasan,
        lr.catatan,
        lr.tanggal_pengajuan,
        lr.created_at,
        lr.status,
        lr.reviewed_by,
        ru.name AS reviewed_by_name,
        lr.reviewed_at,
        lr.review_note,
        lr.file_url,
        lr.file_name,
        lr.file_size
      FROM leave_requests lr
      JOIN students s ON s.id = lr.student_id
      JOIN users su ON su.id = s.user_id
      LEFT JOIN research_projects rp ON rp.id = lr.project_id
      LEFT JOIN users ru ON ru.id = lr.reviewed_by
      ${whereClause}
      ORDER BY lr.created_at DESC, lr.tanggal_pengajuan DESC, lr.id DESC
      LIMIT 200
      `,
      params
    );

    res.json(result.rows.map((row) => mapLeaveRequestRow(row, req)));
  })
);

router.get(
  "/:id",
  asyncHandler(async (req, res) => {
    await ensureLeaveColumns();

    const role = extractRole(req);
    const leaveRequestId = requireSafeId(req.params.id, "id");

    const result = await query(
      `
      SELECT 
        lr.id,
        lr.student_id,
        su.name AS student_name,
        su.initials AS student_initials,
        su.photo_url AS student_photo_url,
        s.nim,
        lr.project_id,
        rp.short_title AS project_name,
        lr.periode_start,
        lr.periode_end,
        lr.durasi,
        lr.jenis_pengajuan,
        lr.jenis_pengajuan AS jenis,
        lr.counts_against_leave_quota,
        lr.counts_against_wfh_quota,
        lr.kategori_kegiatan,
        lr.alasan,
        lr.catatan,
        lr.tanggal_pengajuan,
        lr.created_at,
        lr.status,
        lr.reviewed_by,
        ru.name AS reviewed_by_name,
        lr.reviewed_at,
        lr.review_note,
        lr.file_url,
        lr.file_name,
        lr.file_size
      FROM leave_requests lr
      JOIN students s ON s.id = lr.student_id
      JOIN users su ON su.id = s.user_id
      LEFT JOIN research_projects rp ON rp.id = lr.project_id
      LEFT JOIN users ru ON ru.id = lr.reviewed_by
      WHERE lr.id = $1
      LIMIT 1
      `,
      [leaveRequestId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ message: "Pengajuan cuti tidak ditemukan." });
    }

    const lr = result.rows[0];

    // Mahasiswa hanya boleh lihat miliknya sendiri
    if (role === "mahasiswa") {
      const myStudentId = await resolveStudentId(req.authUser.id);
      if (!myStudentId || String(lr.student_id) !== String(myStudentId)) {
        return res.status(403).json({ message: "Akses ditolak." });
      }
    }

    res.json(mapLeaveRequestRow(lr, req));
  })
);

router.post(
  "/",
  asyncHandler(async (req, res) => {
    await ensureLeaveColumns();

    const role = extractRole(req);

    if (role !== "mahasiswa") {
      return res.status(403).json({
        message: "Hanya mahasiswa yang dapat membuat pengajuan."
      });
    }

    const {
      id,
      studentId,
      projectId,
      periodeStart,
      periodeEnd,
      jenis,
      jenisPengajuan: jenisPengajuanInput,
      kategoriKegiatan,
      kategori_kegiatan,
      countsAgainstLeaveQuota,
      alasan,
      catatan,
      tanggalPengajuan
    } = req.body;

    if (!id || !studentId || !periodeStart || !periodeEnd || !alasan || !tanggalPengajuan) {
      return res.status(400).json({
        message: "id, studentId, periodeStart, periodeEnd, alasan, tanggalPengajuan wajib diisi."
      });
    }

    const resolvedStudentId = await resolveStudentId(String(studentId));

    if (!resolvedStudentId) {
      return res.status(404).json({ message: "Mahasiswa tidak ditemukan." });
    }

    // Mahasiswa hanya boleh membuat pengajuan untuk dirinya sendiri.
    const ownStudentId = await resolveStudentId(String(req.authUser?.id || ""));
    if (!ownStudentId || ownStudentId !== resolvedStudentId) {
      return res.status(403).json({ message: "Anda hanya dapat membuat pengajuan untuk akun sendiri." });
    }

    const startDate = parseDateOnly(periodeStart);
    const endDate = parseDateOnly(periodeEnd);

    if (!startDate || !endDate) {
      return res.status(400).json({ message: "Format tanggal pengajuan tidak valid." });
    }

    if (endDate < startDate) {
      return res.status(400).json({
        message: "Tanggal selesai tidak boleh sebelum tanggal mulai."
      });
    }

    const requestedDays = inclusiveDays(startDate, endDate);
    const jenisPengajuan = normalizeLeaveType(jenisPengajuanInput || jenis);

    if (!jenisPengajuan) {
      return res.status(400).json({
        message: "jenisPengajuan harus cuti, izin, sakit, wfh, atau tugas_luar."
      });
    }

    const studentResult = await query(
      `
      SELECT tipe, wfh_quota, pembimbing
      FROM students
      WHERE id = $1
      LIMIT 1
      `,
      [resolvedStudentId]
    );

    const studentRow = studentResult.rows[0] || {};
    const studentType = studentRow.tipe;
    const isRisetStudent = String(studentType || "").trim().toLowerCase() === "riset";
    const wfhQuota = Number(studentRow.wfh_quota || 0);

    if (isRisetStudent && (jenisPengajuan === "cuti" || jenisPengajuan === "wfh")) {
      return res.status(400).json({
        message: "Mahasiswa Riset hanya dapat mengajukan izin, sakit, atau tugas luar."
      });
    }

    if (jenisPengajuan === "wfh") {
      if (requestedDays !== 1) {
        return res.status(400).json({
          message: "Pengajuan WFH hanya berlaku 1 hari."
        });
      }

      const { effectiveWfhQuota } = await getEffectiveWfhQuotaForDate(
        resolvedStudentId,
        wfhQuota,
        periodeStart
      );

      if (effectiveWfhQuota <= 0) {
        return res.status(400).json({
          message: "Anda tidak punya jatah WFH."
        });
      }

      const wfhUsed = await countApprovedWfhRequests(resolvedStudentId, periodeStart);

      if (wfhUsed >= effectiveWfhQuota) {
        return res.status(400).json({
          message: "Jatah WFH tidak mencukupi."
        });
      }
    }

    const finalKategoriKegiatan = jenisPengajuan === "tugas_luar"
      ? (String(kategoriKegiatan || kategori_kegiatan || "").trim() || "Tugas Luar Kampus")
      : null;

    // Ditentukan sepenuhnya oleh server; flag countsAgainstLeaveQuota dari client diabaikan.
    void countsAgainstLeaveQuota;
    const countsAgainstQuota = jenisPengajuan === "cuti";
    const countsAgainstWfh = jenisPengajuan === "wfh";

    const settings = await getSettingsAsync();
    const maxSemesterDays = Number(settings?.cuti?.maxSemesterDays || 0);
    const maxMonthDays = Number(settings?.cuti?.maxMonthDays || 0);
    const minAttendancePct = Number(settings?.cuti?.minAttendancePct || 0);

    if (countsAgainstQuota && maxSemesterDays > 0 && requestedDays > maxSemesterDays) {
      return res.status(400).json({
        message: `Durasi cuti melebihi batas semester (${maxSemesterDays} hari).`
      });
    }

    if (countsAgainstQuota && maxMonthDays > 0 && requestedDays > maxMonthDays) {
      return res.status(400).json({
        message: `Durasi cuti melebihi batas bulanan (${maxMonthDays} hari).`
      });
    }

    const monthStart = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), 1));
    const monthEnd = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + 1, 0));

    if (countsAgainstQuota) {
      const monthUsageResult = await query(
        `
        SELECT COALESCE(SUM(durasi), 0)::int AS used_days
        FROM leave_requests
        WHERE student_id = $1
          AND status IN ('Menunggu', 'Disetujui')
          AND jenis_pengajuan = 'cuti'
          AND counts_against_leave_quota = TRUE
          AND periode_start <= $3
          AND periode_end >= $2
        `,
        [
          resolvedStudentId,
          monthStart.toISOString().slice(0, 10),
          monthEnd.toISOString().slice(0, 10)
        ]
      );

      const usedMonthDays = Number(monthUsageResult.rows[0]?.used_days || 0);

      if (maxMonthDays > 0 && usedMonthDays + requestedDays > maxMonthDays) {
        return res.status(400).json({
          message: `Kuota cuti bulanan terlampaui. Sisa kuota bulan ini ${Math.max(
            0,
            maxMonthDays - usedMonthDays
          )} hari.`
        });
      }

      const semesterUsageResult = await query(
        `
        SELECT COALESCE(SUM(durasi), 0)::int AS used_days
        FROM leave_requests
        WHERE student_id = $1
          AND status IN ('Menunggu', 'Disetujui')
          AND jenis_pengajuan = 'cuti'
          AND counts_against_leave_quota = TRUE
          AND periode_start >= (CURRENT_DATE - INTERVAL '6 months')
        `,
        [resolvedStudentId]
      );

      const usedSemesterDays = Number(semesterUsageResult.rows[0]?.used_days || 0);

      if (maxSemesterDays > 0 && usedSemesterDays + requestedDays > maxSemesterDays) {
        return res.status(400).json({
          message: `Kuota cuti semester terlampaui. Sisa kuota semester ${Math.max(
            0,
            maxSemesterDays - usedSemesterDays
          )} hari.`
        });
      }
    }

    if (countsAgainstQuota && minAttendancePct > 0) {
      const attendanceResult = await query(
        `
        SELECT kehadiran, total_hari
        FROM students
        WHERE id = $1
        LIMIT 1
        `,
        [resolvedStudentId]
      );

      const attendanceRow = attendanceResult.rows[0] || {};
      const totalHari = Number(attendanceRow.total_hari || 0);
      const kehadiran = Number(attendanceRow.kehadiran || 0);
      const attendancePct = totalHari > 0 ? (kehadiran / totalHari) * 100 : 100;

      if (attendancePct < minAttendancePct) {
        return res.status(400).json({
          message: `Pengajuan ditolak. Kehadiran ${attendancePct.toFixed(
            1
          )}% masih di bawah batas minimum ${minAttendancePct}%.`
        });
      }
    }

    const attachmentInput = pickLeaveAttachment(req.body);
    let uploadedAttachment = null;

    if (attachmentInput) {
      try {
        uploadedAttachment = await saveLeaveAttachment(
          attachmentInput.dataUrl.trim(),
          attachmentInput.name
        );
      } catch (error) {
        const statusCode = error?.statusCode || 400;
        return res.status(statusCode).json({
          message: error?.message || "Gagal upload lampiran pengajuan."
        });
      }
    }

    try {
      await query(
        `
        INSERT INTO leave_requests (
          id,
          student_id,
          project_id,
          periode_start,
          periode_end,
          durasi,
          jenis_pengajuan,
          counts_against_leave_quota,
          counts_against_wfh_quota,
          kategori_kegiatan,
          alasan,
          catatan,
          tanggal_pengajuan,
          status,
          file_url,
          file_name,
          file_size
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
          $9,
          $10,
          $11,
          $12,
          $13,
          'Menunggu',
          $14,
          $15,
          $16
        )
        `,
        [
          id,
          resolvedStudentId,
          projectId || null,
          periodeStart,
          periodeEnd,
          requestedDays,
          jenisPengajuan,
          countsAgainstQuota,
          countsAgainstWfh,
          finalKategoriKegiatan,
          alasan,
          catatan || null,
          tanggalPengajuan,
          uploadedAttachment?.fileUrl || null,
          uploadedAttachment?.fileName || null,
          uploadedAttachment?.fileSize || null
        ]
      );
    } catch (error) {
      if (uploadedAttachment?.fileUrl) {
        try {
          await removeLeaveAttachment(uploadedAttachment.fileUrl);
        } catch {
          // Ignore attachment cleanup failure.
        }
      }

      throw error;
    }

    const studentNameResult = await query(
      `
      SELECT u.name
      FROM students s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = $1
      LIMIT 1
      `,
      [resolvedStudentId]
    );

    const studentName = studentNameResult.rows[0]?.name || "Mahasiswa";
    const operatorsResult = await query(
      "SELECT id FROM users WHERE role = 'operator' AND is_active = TRUE"
    );

    await Promise.all(
      operatorsResult.rows.map((row) =>
        createNotification({
          recipientUserId: row.id,
          title: `Pengajuan ${getLeaveLabel(jenisPengajuan)} Baru`,
          body: `${studentName} mengajukan ${getLeaveLabel(
            jenisPengajuan
          )} ${requestedDays} hari (${periodeStart} s.d. ${periodeEnd}).`,
          senderUserId: null,
          type: "cuti",
          eventId: "cuti_request"
        })
      )
    );

    res.status(201).json({
      message: "Pengajuan cuti berhasil dibuat."
    });
  })
);

router.patch(
  "/:id/status",
  asyncHandler(async (req, res) => {
    await ensureLeaveColumns();

    const role = extractRole(req);

    if (role !== "operator") {
      return res.status(403).json({
        message: "Hanya operator yang dapat mengubah status cuti."
      });
    }

    const leaveRequestId = requireSafeId(req.params.id, "id");
    const { status, reviewedBy, reviewNote } = req.body;

    if (!status || !["Menunggu", "Disetujui", "Ditolak"].includes(status)) {
      return res.status(400).json({
        message: "status harus Menunggu/Disetujui/Ditolak."
      });
    }

    const existingRequest = await query(
      `
      SELECT
        lr.id,
        lr.student_id,
        lr.jenis_pengajuan,
        lr.counts_against_wfh_quota,
        TO_CHAR(lr.periode_start, 'YYYY-MM-DD') AS periode_start,
        TO_CHAR(lr.periode_end, 'YYYY-MM-DD') AS periode_end,
        COALESCE(s.wfh_quota, 0)::int AS wfh_quota,
        s.tipe AS student_tipe
      FROM leave_requests lr
      JOIN students s ON s.id = lr.student_id
      WHERE lr.id = $1
      LIMIT 1
      `,
      [leaveRequestId]
    );

    if (existingRequest.rowCount === 0) {
      return res.status(404).json({
        message: "Pengajuan cuti tidak ditemukan."
      });
    }

    const requestRow = existingRequest.rows[0];
    // Reviewer selalu berasal dari sesi terverifikasi (tidak boleh dipalsukan dari req.body).
    void reviewedBy;
    const effectiveReviewerId = req.authUser?.id || null;

    if (
      status === "Disetujui" &&
      requestRow.jenis_pengajuan === "wfh" &&
      requestRow.counts_against_wfh_quota !== false
    ) {
      const { effectiveWfhQuota } = await getEffectiveWfhQuotaForDate(
        requestRow.student_id,
        requestRow.wfh_quota,
        requestRow.periode_start
      );
      const usedWfh = await countApprovedWfhRequests(requestRow.student_id, requestRow.periode_start, leaveRequestId);

      if (effectiveWfhQuota <= 0 || usedWfh + 1 > effectiveWfhQuota) {
        return res.status(400).json({
          message: "Jatah WFH tidak mencukupi."
        });
      }
    }

    const picketSync = await syncStudentLeaveToPicket({
      leaveRequestId,
      studentId: requestRow.student_id,
      leaveType: requestRow.jenis_pengajuan,
      status,
      startDate: requestRow.periode_start,
      endDate: requestRow.periode_end,
      reviewedBy: effectiveReviewerId
    });

    const result = await query(
      `
      UPDATE leave_requests
      SET 
        status = $2,
        reviewed_by = COALESCE($3, reviewed_by),
        reviewed_at = NOW(),
        review_note = COALESCE($4, review_note),
        updated_at = NOW()
      WHERE id = $1
      RETURNING id
      `,
      [leaveRequestId, status, effectiveReviewerId, reviewNote || null]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        message: "Pengajuan cuti tidak ditemukan."
      });
    }

    const leaveRow = await query(
      `
      SELECT 
        s.user_id,
        u.name AS student_name,
        lr.jenis_pengajuan
      FROM leave_requests lr
      JOIN students s ON s.id = lr.student_id
      JOIN users u ON u.id = s.user_id
      WHERE lr.id = $1
      LIMIT 1
      `,
      [leaveRequestId]
    );

    const recipientUserId = leaveRow.rows[0]?.user_id;

    if (recipientUserId) {
      await createNotification({
        recipientUserId,
        title: `Status ${getLeaveLabel(leaveRow.rows[0]?.jenis_pengajuan)} Diperbarui`,
        body: `Pengajuan ${getLeaveLabel(
          leaveRow.rows[0]?.jenis_pengajuan
        )} Anda untuk ID ${leaveRequestId} telah ${status.toLowerCase()}.`,
        senderUserId: effectiveReviewerId,
        type: "cuti",
        eventId: "cuti_request"
      });
    }

    await query(
      `
      INSERT INTO audit_logs (id, user_id, user_role, action, target, detail)
      VALUES ($1, $2, 'Operator', $3, 'leave_request', $4)
      `,
      [
        `AUD-${crypto.randomUUID()}`,
        effectiveReviewerId,
        status === "Disetujui" ? "Approve" : "Update",
        JSON.stringify({
          leave_request_id: leaveRequestId,
          student_id: requestRow.student_id,
          student_name: leaveRow.rows[0]?.student_name || null,
          jenis_pengajuan: leaveRow.rows[0]?.jenis_pengajuan || requestRow.jenis_pengajuan,
          status,
          review_note: reviewNote || null,
          picket_sync: picketSync
        })
      ]
    );

    res.json({
      message: "Status cuti berhasil diperbarui.",
      picketSync
    });
  })
);

router.put(
  "/:id",
  asyncHandler(async (req, res) => {
    await ensureLeaveColumns();

    const role = extractRole(req);
    const leaveRequestId = requireSafeId(req.params.id, "id");

    const existingResult = await query(
      `
      SELECT id, student_id, status, file_url, file_name, file_size, jenis_pengajuan,
             alasan, catatan,
             TO_CHAR(periode_start, 'YYYY-MM-DD') AS periode_start,
             TO_CHAR(periode_end, 'YYYY-MM-DD') AS periode_end
      FROM leave_requests
      WHERE id = $1
      LIMIT 1
      `,
      [leaveRequestId]
    );

    if (existingResult.rowCount === 0) {
      return res.status(404).json({ message: "Pengajuan tidak ditemukan." });
    }

    const existing = existingResult.rows[0];

    // Ownership and role check
    if (role === "mahasiswa") {
      const myStudentId = await resolveStudentId(req.authUser.id);
      if (!myStudentId || String(existing.student_id) !== String(myStudentId)) {
        return res.status(403).json({ message: "Akses ditolak." });
      }
    } else if (role !== "operator") {
      return res.status(403).json({ message: "Akses ditolak." });
    }

    // Only allow editing if status is 'Menunggu'
    if (existing.status !== "Menunggu") {
      return res.status(400).json({
        message: "Hanya pengajuan dengan status Menunggu yang dapat diedit."
      });
    }

    const {
      periodeStart,
      periodeEnd,
      jenis,
      jenisPengajuan: jenisPengajuanInput,
      kategoriKegiatan,
      kategori_kegiatan,
      alasan,
      catatan
    } = req.body;

    const jenisPengajuan = normalizeLeaveType(jenisPengajuanInput || jenis || existing.jenis_pengajuan);
    if (!jenisPengajuan) {
      return res.status(400).json({ message: "Jenis pengajuan tidak valid." });
    }

    const finalStartDateStr = periodeStart || existing.periode_start;
    const finalEndDateStr = jenisPengajuan === "wfh"
      ? finalStartDateStr
      : (periodeEnd || existing.periode_end || finalStartDateStr);
    const startDate = parseDateOnly(finalStartDateStr);
    const endDate = parseDateOnly(finalEndDateStr);

    if (!startDate || !endDate) {
      return res.status(400).json({ message: "Format tanggal tidak valid." });
    }

    if (endDate < startDate) {
      return res.status(400).json({ message: "Tanggal selesai tidak boleh sebelum tanggal mulai." });
    }

    const requestedDays = inclusiveDays(startDate, endDate);

    // Validate student type rules
    const studentResult = await query(
      "SELECT tipe, wfh_quota FROM students WHERE id = $1 LIMIT 1",
      [existing.student_id]
    );
    const studentRow = studentResult.rows[0] || {};
    const isRisetStudent = String(studentRow.tipe || "").trim().toLowerCase() === "riset";

    if (isRisetStudent && (jenisPengajuan === "cuti" || jenisPengajuan === "wfh")) {
      return res.status(400).json({
        message: "Mahasiswa Riset hanya dapat mengajukan izin, sakit, atau tugas luar."
      });
    }

    if (jenisPengajuan === "wfh") {
      if (requestedDays !== 1) {
        return res.status(400).json({ message: "Pengajuan WFH hanya berlaku 1 hari." });
      }
      const { effectiveWfhQuota } = await getEffectiveWfhQuotaForDate(
        existing.student_id,
        studentRow.wfh_quota,
        finalStartDateStr
      );
      if (effectiveWfhQuota <= 0) {
        return res.status(400).json({ message: "Anda tidak punya jatah WFH." });
      }
      const wfhUsed = await countApprovedWfhRequests(existing.student_id, finalStartDateStr, leaveRequestId);
      if (wfhUsed >= effectiveWfhQuota) {
        return res.status(400).json({ message: "Jatah WFH tidak mencukupi." });
      }
    }

    const finalKategoriKegiatan = jenisPengajuan === "tugas_luar"
      ? (String(kategoriKegiatan || kategori_kegiatan || "").trim() || "Tugas Luar Kampus")
      : null;

    const attachmentInput = pickLeaveAttachment(req.body);
    let uploadedAttachment = null;
    let newFileUrl = existing.file_url;
    let newFileName = existing.file_name;
    let newFileSize = existing.file_size;

    if (attachmentInput) {
      try {
        uploadedAttachment = await saveLeaveAttachment(
          attachmentInput.dataUrl.trim(),
          attachmentInput.name
        );
        newFileUrl = uploadedAttachment.fileUrl;
        newFileName = uploadedAttachment.fileName;
        newFileSize = uploadedAttachment.fileSize;
      } catch (error) {
        const statusCode = error?.statusCode || 400;
        return res.status(statusCode).json({
          message: error?.message || "Gagal upload lampiran pengajuan."
        });
      }
    }

    const finalAlasan = (alasan !== undefined ? String(alasan).trim() : null) || existing.alasan;

    await query(
      `
      UPDATE leave_requests
      SET
        jenis_pengajuan = $2,
        kategori_kegiatan = $3,
        periode_start = $4,
        periode_end = $5,
        durasi = $6,
        alasan = $7,
        catatan = COALESCE($8, catatan),
        file_url = $9,
        file_name = $10,
        file_size = $11,
        counts_against_leave_quota = $12,
        counts_against_wfh_quota = $13,
        updated_at = NOW()
      WHERE id = $1
      `,
      [
        leaveRequestId,
        jenisPengajuan,
        finalKategoriKegiatan,
        finalStartDateStr,
        finalEndDateStr,
        requestedDays,
        finalAlasan,
        catatan || null,
        newFileUrl,
        newFileName,
        newFileSize,
        jenisPengajuan === "cuti",
        jenisPengajuan === "wfh"
      ]
    );

    if (uploadedAttachment && existing.file_url && existing.file_url !== newFileUrl) {
      try {
        await removeLeaveAttachment(existing.file_url);
      } catch {
        // Ignore file cleanup failure
      }
    }

    res.json({ message: "Pengajuan berhasil diperbarui." });
  })
);

router.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    await ensureLeaveColumns();

    const role = extractRole(req);
    const leaveRequestId = requireSafeId(req.params.id, "id");

    const existingRequest = await query(
      `
      SELECT id, student_id, jenis_pengajuan, periode_start, periode_end, status, file_url
      FROM leave_requests
      WHERE id = $1
      LIMIT 1
      `,
      [leaveRequestId]
    );

    if (existingRequest.rowCount === 0) {
      return res.status(404).json({
        message: "Pengajuan cuti tidak ditemukan."
      });
    }

    const requestRow = existingRequest.rows[0];

    if (role === "mahasiswa") {
      const myStudentId = await resolveStudentId(req.authUser.id);
      if (!myStudentId || String(requestRow.student_id) !== String(myStudentId)) {
        return res.status(403).json({ message: "Akses ditolak." });
      }
      if (requestRow.status !== "Menunggu") {
        return res.status(400).json({
          message: "Hanya pengajuan dengan status Menunggu yang dapat dibatalkan."
        });
      }
    } else if (role !== "operator") {
      return res.status(403).json({
        message: "Akses ditolak."
      });
    }

    await syncStudentLeaveToPicket({
      leaveRequestId,
      studentId: requestRow.student_id,
      leaveType: requestRow.jenis_pengajuan,
      status: "Ditolak",
      startDate: requestRow.periode_start,
      endDate: requestRow.periode_end,
      reviewedBy: req.authUser?.id || null
    });

    await query(
      "DELETE FROM leave_requests WHERE id = $1",
      [leaveRequestId]
    );

    try {
      await removeLeaveAttachment(requestRow.file_url);
    } catch {
      // Row sudah terhapus; abaikan kegagalan cleanup file.
    }

    res.json({
      message: role === "mahasiswa" ? "Pengajuan berhasil dibatalkan." : "Pengajuan cuti berhasil dihapus."
    });
  })
);

module.exports = router;
