const crypto = require("crypto");
const { pool, query } = require("../db/pool");
const { createNotification } = require("./notificationService");
const { resolveStudentId } = require("./studentResolver");
const { requireSafeId } = require("./securityValidation");
const { getJakartaDateIso } = require("./jakartaWeek");
const {
  pickLeaveAttachment,
  saveUploadedAttachment,
  removeUploadedAttachment
} = require("./leaveAttachmentStorage");

const ATTACHMENT_SUBDIR = "wfh-quota-requests";
const MAX_ADDITIONAL_DAYS = 31;
const DISALLOWED_STUDENT_STATUSES = new Set(["Alumni", "Mengundurkan Diri"]);

let ensureWfhQuotaRequestsPromise = null;

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function ensureWfhQuotaRequestsTable(executor = pool) {
  if (executor !== pool) {
    await executor.query(`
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
    `);
    return;
  }

  if (!ensureWfhQuotaRequestsPromise) {
    ensureWfhQuotaRequestsPromise = (async () => {
      await pool.query(`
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
      `);
    })().catch((err) => {
      ensureWfhQuotaRequestsPromise = null;
      throw err;
    });
  }

  await ensureWfhQuotaRequestsPromise;
}

function parseRequestedAdditionalDays(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_ADDITIONAL_DAYS) {
    throw httpError(400, `Jumlah penambahan WFH harus bilangan bulat antara 1 sampai ${MAX_ADDITIONAL_DAYS} hari.`);
  }
  return parsed;
}

function parseReason(value) {
  const normalized = String(value ?? "").trim();
  if (!normalized) {
    throw httpError(400, "Alasan penambahan WFH wajib diisi.");
  }
  if (normalized.length > 2000) {
    throw httpError(400, "Alasan maksimal 2000 karakter.");
  }
  return normalized;
}

function parseOptionalReviewNote(value) {
  if (value == null) return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  if (normalized.length > 1000) {
    throw httpError(400, "Catatan review maksimal 1000 karakter.");
  }
  return normalized;
}

function assertStudentCanRequestWfhQuota(studentRow) {
  if (!studentRow) {
    throw httpError(404, "Data mahasiswa tidak ditemukan.");
  }
  if (DISALLOWED_STUDENT_STATUSES.has(String(studentRow.status || "").trim())) {
    throw httpError(403, "Mahasiswa berstatus Alumni atau Mengundurkan Diri tidak dapat mengajukan penambahan WFH.");
  }
}

function computeApprovedWfhQuotaAfter(currentQuota, additionalDays) {
  const base = Math.max(0, Math.floor(Number(currentQuota) || 0));
  const add = parseRequestedAdditionalDays(additionalDays);
  return base + add;
}

function mapWfhQuotaRequestRow(row) {
  const currentQuota = Number(row.current_quota_snapshot || 0);
  const additionalDays = Number(row.requested_additional_days || 0);
  const liveQuota = row.student_wfh_quota == null ? null : Number(row.student_wfh_quota);
  const approvedAfter = row.approved_quota_after == null ? null : Number(row.approved_quota_after);

  return {
    id: row.id,
    studentId: row.student_id,
    student_id: row.student_id,
    studentName: row.student_name || null,
    student_name: row.student_name || null,
    studentInitials: row.student_initials || null,
    student_initials: row.student_initials || null,
    studentPhotoUrl: row.student_photo_url || null,
    student_photo_url: row.student_photo_url || null,
    nim: row.nim || null,
    studentType: row.student_tipe || null,
    student_tipe: row.student_tipe || null,
    studentWfhQuota: liveQuota,
    student_wfh_quota: liveQuota,
    requestedAdditionalDays: additionalDays,
    requested_additional_days: additionalDays,
    currentQuotaSnapshot: currentQuota,
    current_quota_snapshot: currentQuota,
    approvedQuotaAfter: approvedAfter,
    approved_quota_after: approvedAfter,
    alasan: row.alasan,
    fileUrl: row.file_url || null,
    file_url: row.file_url || null,
    fileName: row.file_name || null,
    file_name: row.file_name || null,
    fileSize: row.file_size == null ? null : Number(row.file_size),
    file_size: row.file_size == null ? null : Number(row.file_size),
    status: row.status,
    reviewedBy: row.reviewed_by || null,
    reviewed_by: row.reviewed_by || null,
    reviewedByName: row.reviewed_by_name || null,
    reviewed_by_name: row.reviewed_by_name || null,
    reviewedAt: row.reviewed_at || null,
    reviewed_at: row.reviewed_at || null,
    reviewNote: row.review_note || null,
    review_note: row.review_note || null,
    appliedAt: row.applied_at || null,
    applied_at: row.applied_at || null,
    tanggalPengajuan: row.tanggal_pengajuan || null,
    tanggal_pengajuan: row.tanggal_pengajuan || null,
    createdAt: row.created_at || null,
    created_at: row.created_at || null
  };
}

async function listWfhQuotaRequests({ role, requesterUserId, status = null, studentId = null }) {
  await ensureWfhQuotaRequestsTable();

  const params = [];
  const predicates = [];

  if (role === "mahasiswa") {
    const myStudentId = await resolveStudentId(requesterUserId);
    if (!myStudentId) {
      throw httpError(404, "Data mahasiswa tidak ditemukan.");
    }
    params.push(myStudentId);
    predicates.push(`wqr.student_id = $${params.length}`);
  } else if (studentId) {
    const resolved = await resolveStudentId(String(studentId));
    if (!resolved) {
      throw httpError(404, "Mahasiswa tidak ditemukan.");
    }
    params.push(resolved);
    predicates.push(`wqr.student_id = $${params.length}`);
  }

  if (status) {
    if (!["Menunggu", "Disetujui", "Ditolak"].includes(status)) {
      throw httpError(400, "Filter status pengajuan tidak valid.");
    }
    params.push(status);
    predicates.push(`wqr.status = $${params.length}`);
  }

  const whereClause = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";

  const result = await query(
    `
    SELECT
      wqr.*,
      TO_CHAR(wqr.tanggal_pengajuan, 'YYYY-MM-DD') AS tanggal_pengajuan,
      s.nim,
      s.tipe AS student_tipe,
      COALESCE(s.wfh_quota, 0)::int AS student_wfh_quota,
      su.name AS student_name,
      su.initials AS student_initials,
      su.photo_url AS student_photo_url,
      ru.name AS reviewed_by_name
    FROM wfh_quota_requests wqr
    JOIN students s ON s.id = wqr.student_id
    JOIN users su ON su.id = s.user_id
    LEFT JOIN users ru ON ru.id = wqr.reviewed_by
    ${whereClause}
    ORDER BY wqr.created_at DESC, wqr.id DESC
    LIMIT 500
    `,
    params
  );

  return result.rows.map(mapWfhQuotaRequestRow);
}

async function createWfhQuotaRequest({ requesterUserId, body }) {
  await ensureWfhQuotaRequestsTable();

  const resolvedStudentId = await resolveStudentId(requesterUserId);
  if (!resolvedStudentId) {
    throw httpError(404, "Data mahasiswa tidak ditemukan.");
  }

  const additionalDays = parseRequestedAdditionalDays(
    body?.requestedAdditionalDays ?? body?.requested_additional_days ?? body?.jumlahHari
  );
  const alasan = parseReason(body?.alasan);
  const tanggalPengajuan = getJakartaDateIso();

  const studentResult = await query(
    `
    SELECT s.id, s.user_id, s.status, s.tipe, COALESCE(s.wfh_quota, 0)::int AS wfh_quota, u.name AS student_name
    FROM students s
    JOIN users u ON u.id = s.user_id
    WHERE s.id = $1
    LIMIT 1
    `,
    [resolvedStudentId]
  );

  const studentRow = studentResult.rows[0] || null;
  assertStudentCanRequestWfhQuota(studentRow);

  const attachmentInput = pickLeaveAttachment(body);
  let uploadedAttachment = null;
  if (attachmentInput) {
    uploadedAttachment = await saveUploadedAttachment(attachmentInput.dataUrl.trim(), attachmentInput.name, {
      subdir: ATTACHMENT_SUBDIR,
      fallbackBase: "lampiran-penambahan-wfh"
    });
  }

  const requestId = `WFHQ-${Date.now()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

  try {
    const inserted = await query(
      `
      INSERT INTO wfh_quota_requests (
        id,
        student_id,
        requested_additional_days,
        current_quota_snapshot,
        alasan,
        file_url,
        file_name,
        file_size,
        status,
        tanggal_pengajuan
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Menunggu', $9::date)
      RETURNING id
      `,
      [
        requestId,
        resolvedStudentId,
        additionalDays,
        Number(studentRow.wfh_quota || 0),
        alasan,
        uploadedAttachment?.fileUrl || null,
        uploadedAttachment?.fileName || null,
        uploadedAttachment?.fileSize || null,
        tanggalPengajuan
      ]
    );

    const operatorsResult = await query(
      "SELECT id FROM users WHERE role = 'operator' AND is_active = TRUE"
    );

    await Promise.all(
      operatorsResult.rows.map((row) =>
        createNotification({
          recipientUserId: row.id,
          senderUserId: null,
          type: "wfh",
          title: "Pengajuan Penambahan Jatah WFH",
          body: `${studentRow.student_name || "Mahasiswa"} (${studentRow.tipe || "Mahasiswa"}) mengajukan penambahan jatah WFH sebanyak +${additionalDays} hari/bulan.`,
          eventId: "wfh_quota_request"
        }).catch(() => null)
      )
    );

    const rows = await listWfhQuotaRequests({ role: "mahasiswa", requesterUserId });
    return rows.find((item) => item.id === inserted.rows[0].id) || null;
  } catch (error) {
    if (uploadedAttachment?.fileUrl) {
      await removeUploadedAttachment(uploadedAttachment.fileUrl, ATTACHMENT_SUBDIR).catch(() => {});
    }
    throw error;
  }
}

async function updatePendingWfhQuotaRequest({ id, requesterUserId, body }) {
  await ensureWfhQuotaRequestsTable();

  const requestId = requireSafeId(id, "id");
  const myStudentId = await resolveStudentId(requesterUserId);
  if (!myStudentId) {
    throw httpError(404, "Data mahasiswa tidak ditemukan.");
  }

  const existingResult = await query(
    `
    SELECT id, student_id, status, file_url, file_name, file_size, requested_additional_days, alasan
    FROM wfh_quota_requests
    WHERE id = $1
    LIMIT 1
    `,
    [requestId]
  );

  if (existingResult.rowCount === 0) {
    throw httpError(404, "Pengajuan penambahan WFH tidak ditemukan.");
  }

  const existing = existingResult.rows[0];
  if (String(existing.student_id) !== String(myStudentId)) {
    throw httpError(403, "Akses ditolak.");
  }
  if (existing.status !== "Menunggu") {
    throw httpError(400, "Hanya pengajuan dengan status Menunggu yang dapat diedit.");
  }

  const additionalDays = body?.requestedAdditionalDays != null || body?.requested_additional_days != null
    ? parseRequestedAdditionalDays(body?.requestedAdditionalDays ?? body?.requested_additional_days)
    : Number(existing.requested_additional_days);
  const alasan = body?.alasan !== undefined ? parseReason(body.alasan) : existing.alasan;

  const attachmentInput = pickLeaveAttachment(body);
  let uploadedAttachment = null;
  let nextFileUrl = existing.file_url;
  let nextFileName = existing.file_name;
  let nextFileSize = existing.file_size;

  if (attachmentInput) {
    uploadedAttachment = await saveUploadedAttachment(attachmentInput.dataUrl.trim(), attachmentInput.name, {
      subdir: ATTACHMENT_SUBDIR,
      fallbackBase: "lampiran-penambahan-wfh"
    });
    nextFileUrl = uploadedAttachment.fileUrl;
    nextFileName = uploadedAttachment.fileName;
    nextFileSize = uploadedAttachment.fileSize;
  }

  try {
    await query(
      `
      UPDATE wfh_quota_requests
      SET requested_additional_days = $2,
          alasan = $3,
          file_url = $4,
          file_name = $5,
          file_size = $6,
          updated_at = NOW()
      WHERE id = $1 AND status = 'Menunggu'
      `,
      [requestId, additionalDays, alasan, nextFileUrl, nextFileName, nextFileSize]
    );

    if (uploadedAttachment && existing.file_url && existing.file_url !== nextFileUrl) {
      await removeUploadedAttachment(existing.file_url, ATTACHMENT_SUBDIR).catch(() => {});
    }

    const rows = await listWfhQuotaRequests({ role: "mahasiswa", requesterUserId });
    return rows.find((item) => item.id === requestId) || null;
  } catch (error) {
    if (uploadedAttachment?.fileUrl) {
      await removeUploadedAttachment(uploadedAttachment.fileUrl, ATTACHMENT_SUBDIR).catch(() => {});
    }
    throw error;
  }
}

async function reviewWfhQuotaRequest({ id, reviewerUserId, body, client: providedClient = null, notifyFn = createNotification }) {
  const requestId = requireSafeId(id, "id");
  const nextStatus = String(body?.status || "").trim();
  if (!["Disetujui", "Ditolak"].includes(nextStatus)) {
    throw httpError(400, "status harus Disetujui atau Ditolak.");
  }

  const reviewNote = parseOptionalReviewNote(body?.reviewNote ?? body?.review_note);
  const effectiveReviewerId = reviewerUserId ? requireSafeId(reviewerUserId, "reviewedBy") : null;

  const client = providedClient || (await pool.connect());
  const manageConnection = !providedClient;
  let transactionStarted = false;

  try {
    await ensureWfhQuotaRequestsTable(client);
    await client.query("BEGIN");
    transactionStarted = true;

    const reqResult = await client.query(
      `
      SELECT id, student_id, requested_additional_days, status, applied_at
      FROM wfh_quota_requests
      WHERE id = $1
      LIMIT 1
      FOR UPDATE
      `,
      [requestId]
    );

    if (reqResult.rowCount === 0) {
      throw httpError(404, "Pengajuan penambahan WFH tidak ditemukan.");
    }

    const requestRow = reqResult.rows[0];
    if (requestRow.status !== "Menunggu" || requestRow.applied_at !== null) {
      throw httpError(409, "Pengajuan penambahan WFH sudah diproses sebelumnya.");
    }

    const studentResult = await client.query(
      `
      SELECT s.id, s.user_id, s.tipe, s.status, COALESCE(s.wfh_quota, 0)::int AS wfh_quota, u.name AS student_name
      FROM students s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = $1
      LIMIT 1
      FOR UPDATE OF s
      `,
      [requestRow.student_id]
    );

    if (studentResult.rowCount === 0) {
      throw httpError(404, "Data mahasiswa tidak ditemukan.");
    }

    const studentRow = studentResult.rows[0];
    const currentQuota = Number(studentRow.wfh_quota || 0);
    const additionalDays = Number(requestRow.requested_additional_days || 0);
    let approvedQuotaAfter = null;

    if (nextStatus === "Disetujui") {
      assertStudentCanRequestWfhQuota(studentRow);
      approvedQuotaAfter = computeApprovedWfhQuotaAfter(currentQuota, additionalDays);
      await client.query(
        `
        UPDATE students
        SET wfh_quota = $2,
            updated_at = NOW()
        WHERE id = $1
        `,
        [studentRow.id, approvedQuotaAfter]
      );

      await client.query(
        `
        UPDATE wfh_quota_requests
        SET status = 'Disetujui',
            reviewed_by = $2,
            reviewed_at = NOW(),
            review_note = $3,
            current_quota_snapshot = $4,
            approved_quota_after = $5,
            applied_at = NOW(),
            updated_at = NOW()
        WHERE id = $1
        `,
        [requestId, effectiveReviewerId, reviewNote, currentQuota, approvedQuotaAfter]
      );
    } else {
      await client.query(
        `
        UPDATE wfh_quota_requests
        SET status = 'Ditolak',
            reviewed_by = $2,
            reviewed_at = NOW(),
            review_note = $3,
            updated_at = NOW()
        WHERE id = $1
        `,
        [requestId, effectiveReviewerId, reviewNote]
      );
    }

    await client.query(
      `
      INSERT INTO audit_logs (id, user_id, user_role, action, target, detail)
      VALUES ($1, $2, 'Operator', $3, 'wfh_quota_request', $4::jsonb)
      `,
      [
        `AUD-WFHQ-${crypto.randomUUID()}`,
        effectiveReviewerId,
        nextStatus === "Disetujui" ? "Approve" : "Update",
        JSON.stringify({
          wfh_quota_request_id: requestId,
          student_id: studentRow.id,
          student_name: studentRow.student_name || null,
          student_tipe: studentRow.tipe || null,
          requested_additional_days: additionalDays,
          previous_wfh_quota: currentQuota,
          new_wfh_quota: approvedQuotaAfter,
          status: nextStatus,
          review_note: reviewNote
        })
      ]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    if (studentRow.user_id && typeof notifyFn === "function") {
      const notifBody = nextStatus === "Disetujui"
        ? `Pengajuan penambahan jatah WFH +${additionalDays} hari/bulan telah disetujui. Jatah WFH bulanan Anda sekarang ${approvedQuotaAfter} hari.`
        : `Pengajuan penambahan jatah WFH +${additionalDays} hari/bulan ditolak.${reviewNote ? ` Catatan: ${reviewNote}` : ""}`;
      await notifyFn({
        recipientUserId: studentRow.user_id,
        senderUserId: effectiveReviewerId,
        type: "wfh",
        title: "Status Penambahan Jatah WFH Diperbarui",
        body: notifBody,
        eventId: "wfh_quota_request"
      }).catch(() => null);
    }

    return {
      id: requestId,
      studentId: studentRow.id,
      status: nextStatus,
      requestedAdditionalDays: additionalDays,
      previousWfhQuota: currentQuota,
      approvedQuotaAfter,
      reviewNote
    };
  } catch (error) {
    if (transactionStarted) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw error;
  } finally {
    if (manageConnection) {
      client.release();
    }
  }
}

async function deleteWfhQuotaRequest({ id, requesterRole, requesterUserId }) {
  await ensureWfhQuotaRequestsTable();

  const requestId = requireSafeId(id, "id");
  const existingResult = await query(
    `
    SELECT id, student_id, status, file_url
    FROM wfh_quota_requests
    WHERE id = $1
    LIMIT 1
    `,
    [requestId]
  );

  if (existingResult.rowCount === 0) {
    throw httpError(404, "Pengajuan penambahan WFH tidak ditemukan.");
  }

  const existing = existingResult.rows[0];
  if (requesterRole === "mahasiswa") {
    const myStudentId = await resolveStudentId(requesterUserId);
    if (!myStudentId || String(existing.student_id) !== String(myStudentId)) {
      throw httpError(403, "Akses ditolak.");
    }
    if (existing.status !== "Menunggu") {
      throw httpError(400, "Hanya pengajuan dengan status Menunggu yang dapat dibatalkan.");
    }
  } else if (requesterRole !== "operator") {
    throw httpError(403, "Akses ditolak.");
  }

  await query("DELETE FROM wfh_quota_requests WHERE id = $1", [requestId]);
  if (existing.file_url) {
    await removeUploadedAttachment(existing.file_url, ATTACHMENT_SUBDIR).catch(() => {});
  }

  return { message: "Pengajuan penambahan WFH berhasil dihapus." };
}

module.exports = {
  ATTACHMENT_SUBDIR,
  MAX_ADDITIONAL_DAYS,
  ensureWfhQuotaRequestsTable,
  parseRequestedAdditionalDays,
  parseReason,
  assertStudentCanRequestWfhQuota,
  computeApprovedWfhQuotaAfter,
  listWfhQuotaRequests,
  createWfhQuotaRequest,
  updatePendingWfhQuotaRequest,
  reviewWfhQuotaRequest,
  deleteWfhQuotaRequest
};
