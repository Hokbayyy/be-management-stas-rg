const express = require("express");
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const multer = require("multer");
const { z } = require("zod");
const asyncHandler = require("../../utils/asyncHandler");
const { pool, query } = require("../../db/pool");
const { buildCsvBuffer } = require("../../utils/exportFiles");
const { renderEventCertificatePdf } = require("../../utils/eventCertRenderer");
const {
  EVENT_CATEGORIES,
  EVENT_STATUSES,
  clampCertNamePosY,
  ensureEventPortalTables,
  formatZodErrors,
  generateQrToken,
  isValidUrlOrUploadPath,
  mapAdminEventRow,
  requirePortalAdmin,
  resolvePublicUrl,
  sanitizeOptionalText,
  sanitizeText,
  sendPortalError,
  sendPortalSuccess,
  toIsoOrNull
} = require("../../utils/eventPortalHelpers");

const router = express.Router();

const EVENT_UPLOADS_DIR = path.join(__dirname, "../../public/uploads/events");
const MAX_POSTER_BYTES = 5 * 1024 * 1024;
const MAX_CERT_TEMPLATE_BYTES = 10 * 1024 * 1024;

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_CERT_TEMPLATE_BYTES
  }
});

const scheduleItemSchema = z.object({
  time: z.string().trim().max(80).default(""),
  title: z.string().trim().max(200).default(""),
  description: z.string().trim().max(1000).optional().default(""),
  category: z.string().trim().max(80).optional().default("")
});

const nullableUrlSchema = z
  .preprocess(
    (v) => (v === "" || v == null ? null : String(v).trim()),
    z
      .string()
      .max(2048)
      .refine((val) => isValidUrlOrUploadPath(val), { message: "URL tidak valid" })
      .nullable()
  )
  .optional()
  .default(null);

const nullableDateSchema = z
  .preprocess(
    (v) => (v === "" || v == null ? null : String(v).trim()),
    z
      .string()
      .refine((val) => !Number.isNaN(new Date(val).getTime()), {
        message: "Format tanggal harus ISO-8601 yang valid"
      })
      .nullable()
  )
  .optional()
  .default(null);

const baseEventSchema = z.object({
  title: z.string().trim().min(3, "Judul event minimal 3 karakter").max(300),
  category: z.enum(EVENT_CATEGORIES, {
    error: `Kategori harus salah satu dari: ${EVENT_CATEGORIES.join(", ")}`
  }),
  speaker: z.string().trim().max(250).nullable().optional(),
  eventDate: nullableDateSchema,
  location: z.string().trim().max(300).nullable().optional(),
  quota: z.coerce
    .number()
    .int("Kuota harus bilangan bulat")
    .positive("Kuota harus lebih dari 0")
    .max(100000),
  posterUrl: nullableUrlSchema,
  certTemplateUrl: nullableUrlSchema,
  certNamePosY: z.coerce
    .number()
    .min(0.3, "certNamePosY minimal 0.3")
    .max(0.7, "certNamePosY maksimal 0.7")
    .optional()
    .default(0.54),
  sessionQrToken: z.string().trim().max(128).nullable().optional(),
  status: z.enum(EVENT_STATUSES, {
    error: "Status harus PUBLISHED atau DRAFT"
  }),
  description: z.string().max(5000).nullable().optional(),
  organizer: z.string().max(250).nullable().optional(),
  format: z.string().max(150).nullable().optional(),
  facilities: z.string().max(1000).nullable().optional(),
  schedule: z.array(scheduleItemSchema).max(50).optional(),
  signerName: z.string().max(200).nullable().optional(),
  signerTitle: z.string().max(200).nullable().optional(),
  learningHours: z.string().max(100).nullable().optional()
});

const updateEventSchema = baseEventSchema.extend({
  id: z.string().trim().min(1, "id event wajib diisi").max(120)
});

const deleteEventSchema = z.object({
  id: z.string().trim().min(1, "id event wajib diisi").max(120)
});

const manualCheckinSchema = z.object({
  registrationId: z.string().trim().min(1, "registrationId wajib diisi").max(120)
});

const publishCertSchema = z.object({
  eventId: z.string().trim().min(1, "eventId wajib diisi").max(120)
});

function sanitizeSchedule(schedule) {
  if (!Array.isArray(schedule)) return [];
  return schedule.map((item) => ({
    time: sanitizeText(item.time),
    title: sanitizeText(item.title),
    description: sanitizeText(item.description, { multiline: true }),
    category: sanitizeText(item.category)
  }));
}

function sanitizeFilenameBase(name) {
  return (
    String(name || "asset")
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9-_]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase()
      .slice(0, 60) || "asset"
  );
}

function detectFileMagic(buffer) {
  if (!buffer || buffer.length < 5) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { mimeType: "image/png", ext: ".png" };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: ".jpg" };
  }
  if (buffer.slice(0, 5).toString("latin1") === "%PDF-") {
    return { mimeType: "application/pdf", ext: ".pdf" };
  }
  return null;
}

// All admin event endpoints require ADMIN_LAB (operator)
router.use(requirePortalAdmin);

// 1. GET /api/admin/events/manage
router.get(
  "/manage",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const result = await query(
      `
      SELECT
        e.*,
        COUNT(er.id)::int AS registered
      FROM events e
      LEFT JOIN event_registrations er ON er.event_id = e.id
      GROUP BY e.id
      ORDER BY e.event_date ASC NULLS LAST, e.created_at DESC
      `
    );

    const data = result.rows.map((row) => mapAdminEventRow(row, req));
    return sendPortalSuccess(res, data);
  })
);

// 2. POST /api/admin/events/manage
router.post(
  "/manage",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const validation = baseEventSchema.safeParse(req.body || {});
    if (!validation.success) {
      return sendPortalError(res, 400, "Payload event tidak valid.", formatZodErrors(validation.error));
    }

    const input = validation.data;
    const cleanTitle = sanitizeText(input.title);
    if (cleanTitle.length < 3) {
      return sendPortalError(res, 400, "Judul event tidak valid.", {
        fieldErrors: { title: ["Judul event minimal 3 karakter"] }
      });
    }

    const eventId = crypto.randomUUID();
    const qrToken = sanitizeOptionalText(input.sessionQrToken) || generateQrToken();
    const cleanSchedule = sanitizeSchedule(input.schedule);

    const result = await query(
      `
      INSERT INTO events (
        id, title, category, speaker, event_date, location, quota,
        poster_url, cert_template_url, cert_name_pos_y, session_qr_token, status,
        description, organizer, format, facilities, schedule,
        signer_name, signer_title, learning_hours, created_by
      )
      VALUES (
        $1, $2, $3, $4, $5::timestamptz, $6, $7,
        $8, $9, $10, $11, $12,
        $13, $14, $15, $16, $17::jsonb,
        $18, $19, $20, $21
      )
      RETURNING *
      `,
      [
        eventId,
        cleanTitle,
        input.category,
        sanitizeOptionalText(input.speaker),
        input.eventDate ? new Date(input.eventDate).toISOString() : null,
        sanitizeOptionalText(input.location),
        input.quota,
        input.posterUrl || null,
        input.certTemplateUrl || null,
        clampCertNamePosY(input.certNamePosY, 0.54),
        qrToken,
        input.status,
        sanitizeOptionalText(input.description, { multiline: true }),
        sanitizeOptionalText(input.organizer),
        sanitizeOptionalText(input.format),
        sanitizeOptionalText(input.facilities, { multiline: true }),
        JSON.stringify(cleanSchedule),
        sanitizeOptionalText(input.signerName),
        sanitizeOptionalText(input.signerTitle),
        sanitizeOptionalText(input.learningHours),
        req.authUser.id
      ]
    );

    const created = mapAdminEventRow({ ...result.rows[0], registered: 0 }, req);
    return sendPortalSuccess(res, created, 201);
  })
);

// 3. PUT /api/admin/events/manage
router.put(
  "/manage",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const validation = updateEventSchema.safeParse(req.body || {});
    if (!validation.success) {
      return sendPortalError(res, 400, "Payload pembaruan event tidak valid.", formatZodErrors(validation.error));
    }

    const input = validation.data;
    const cleanTitle = sanitizeText(input.title);
    if (cleanTitle.length < 3) {
      return sendPortalError(res, 400, "Judul event tidak valid.", {
        fieldErrors: { title: ["Judul event minimal 3 karakter"] }
      });
    }

    const existingRes = await query(
      `SELECT id, session_qr_token, schedule FROM events WHERE id = $1 LIMIT 1`,
      [input.id]
    );

    if (existingRes.rowCount === 0) {
      return sendPortalError(res, 404, "Event tidak ditemukan.");
    }

    const existing = existingRes.rows[0];
    const nextQrToken =
      sanitizeOptionalText(input.sessionQrToken) || existing.session_qr_token || generateQrToken();
    const hasSchedule = Object.prototype.hasOwnProperty.call(req.body || {}, "schedule");
    const nextSchedule = hasSchedule ? sanitizeSchedule(input.schedule) : existing.schedule || [];

    const result = await query(
      `
      UPDATE events
      SET
        title = $2,
        category = $3,
        speaker = $4,
        event_date = $5::timestamptz,
        location = $6,
        quota = $7,
        poster_url = $8,
        cert_template_url = $9,
        cert_name_pos_y = $10,
        session_qr_token = $11,
        status = $12,
        description = CASE WHEN $13::boolean THEN $14 ELSE description END,
        organizer = CASE WHEN $15::boolean THEN $16 ELSE organizer END,
        format = CASE WHEN $17::boolean THEN $18 ELSE format END,
        facilities = CASE WHEN $19::boolean THEN $20 ELSE facilities END,
        schedule = $21::jsonb,
        signer_name = CASE WHEN $22::boolean THEN $23 ELSE signer_name END,
        signer_title = CASE WHEN $24::boolean THEN $25 ELSE signer_title END,
        learning_hours = CASE WHEN $26::boolean THEN $27 ELSE learning_hours END,
        updated_at = NOW()
      WHERE id = $1
      RETURNING *,
        (SELECT COUNT(*)::int FROM event_registrations er WHERE er.event_id = events.id) AS registered
      `,
      [
        input.id,
        cleanTitle,
        input.category,
        sanitizeOptionalText(input.speaker),
        input.eventDate ? new Date(input.eventDate).toISOString() : null,
        sanitizeOptionalText(input.location),
        input.quota,
        input.posterUrl || null,
        input.certTemplateUrl || null,
        clampCertNamePosY(input.certNamePosY, 0.54),
        nextQrToken,
        input.status,
        Object.prototype.hasOwnProperty.call(req.body || {}, "description"),
        sanitizeOptionalText(input.description, { multiline: true }),
        Object.prototype.hasOwnProperty.call(req.body || {}, "organizer"),
        sanitizeOptionalText(input.organizer),
        Object.prototype.hasOwnProperty.call(req.body || {}, "format"),
        sanitizeOptionalText(input.format),
        Object.prototype.hasOwnProperty.call(req.body || {}, "facilities"),
        sanitizeOptionalText(input.facilities, { multiline: true }),
        JSON.stringify(nextSchedule),
        Object.prototype.hasOwnProperty.call(req.body || {}, "signerName"),
        sanitizeOptionalText(input.signerName),
        Object.prototype.hasOwnProperty.call(req.body || {}, "signerTitle"),
        sanitizeOptionalText(input.signerTitle),
        Object.prototype.hasOwnProperty.call(req.body || {}, "learningHours"),
        sanitizeOptionalText(input.learningHours)
      ]
    );

    const updated = mapAdminEventRow(result.rows[0], req);
    return sendPortalSuccess(res, updated);
  })
);

// 4. DELETE /api/admin/events/manage
router.delete(
  "/manage",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const validation = deleteEventSchema.safeParse(req.body || {});
    if (!validation.success) {
      return sendPortalError(res, 400, "id event wajib diisi.", formatZodErrors(validation.error));
    }

    const { id } = validation.data;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DELETE FROM event_registrations WHERE event_id = $1`, [id]);
      const deleted = await client.query(`DELETE FROM events WHERE id = $1 RETURNING id`, [id]);
      if (deleted.rowCount === 0) {
        await client.query("ROLLBACK");
        return sendPortalError(res, 404, "Event tidak ditemukan.");
      }
      await client.query("COMMIT");
      return res.json({ success: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  })
);

// 5. GET /api/admin/events/attendees?eventId=<id>
router.get(
  "/attendees",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const eventId = sanitizeText(req.query.eventId);
    if (!eventId) {
      return sendPortalError(res, 400, "Query param eventId wajib diisi.", {
        fieldErrors: { eventId: ["eventId wajib diisi"] }
      });
    }

    const result = await query(
      `
      SELECT
        er.id AS registration_id,
        u.name,
        u.email AS contact,
        COALESCE(u.institution, s.fakultas) AS institution,
        er.status,
        er.registered_at,
        er.check_in_time
      FROM event_registrations er
      JOIN users u ON u.id = er.user_id
      LEFT JOIN students s ON s.user_id = u.id
      WHERE er.event_id = $1
      ORDER BY er.registered_at DESC
      `,
      [eventId]
    );

    const data = result.rows.map((row) => ({
      registrationId: row.registration_id,
      name: row.name,
      contact: row.contact || null,
      institution: row.institution || null,
      status: row.status,
      registeredAt: toIsoOrNull(row.registered_at),
      checkInTime: toIsoOrNull(row.check_in_time)
    }));

    return sendPortalSuccess(res, data);
  })
);

// 11. GET /api/admin/events/attendees/export?eventId=<id>
router.get(
  "/attendees/export",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const eventId = sanitizeText(req.query.eventId);
    if (!eventId) {
      return sendPortalError(res, 400, "Query param eventId wajib diisi.", {
        fieldErrors: { eventId: ["eventId wajib diisi"] }
      });
    }

    const eventRes = await query(`SELECT id FROM events WHERE id = $1 LIMIT 1`, [eventId]);
    if (eventRes.rowCount === 0) {
      return sendPortalError(res, 404, "Event tidak ditemukan.");
    }

    const result = await query(
      `
      SELECT
        er.id AS registration_id,
        u.name,
        u.email,
        COALESCE(u.institution, s.fakultas) AS institution,
        er.status,
        er.registered_at,
        er.check_in_time
      FROM event_registrations er
      JOIN users u ON u.id = er.user_id
      LEFT JOIN students s ON s.user_id = u.id
      WHERE er.event_id = $1
      ORDER BY er.registered_at ASC
      `,
      [eventId]
    );

    const headers = [
      "registrationId",
      "name",
      "email",
      "institution",
      "status",
      "registeredAt",
      "checkInTime"
    ];
    const rows = result.rows.map((row) => [
      row.registration_id,
      row.name || "",
      row.email || "",
      row.institution || "",
      row.status || "",
      toIsoOrNull(row.registered_at) || "",
      toIsoOrNull(row.check_in_time) || ""
    ]);

    const csvBuffer = buildCsvBuffer(headers, rows);
    const safeFileId = eventId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "event";
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="attendees-${safeFileId}.csv"`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    res.setHeader("Content-Length", csvBuffer.length);
    return res.send(csvBuffer);
  })
);

// 6. PATCH /api/admin/events/manual-checkin
router.patch(
  "/manual-checkin",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const validation = manualCheckinSchema.safeParse(req.body || {});
    if (!validation.success) {
      return sendPortalError(res, 400, "registrationId wajib diisi.", formatZodErrors(validation.error));
    }

    const { registrationId } = validation.data;
    const result = await query(
      `
      UPDATE event_registrations
      SET
        status = 'ATTENDED',
        check_in_time = COALESCE(check_in_time, NOW())
      WHERE id = $1
      RETURNING id, event_id, user_id, ticket_code, status, registered_at, check_in_time, cert_published
      `,
      [registrationId]
    );

    if (result.rowCount === 0) {
      return sendPortalError(res, 404, "Data registrasi tidak ditemukan.");
    }

    const row = result.rows[0];
    return sendPortalSuccess(res, {
      id: row.id,
      registrationId: row.id,
      eventId: row.event_id,
      userId: row.user_id,
      ticketCode: row.ticket_code,
      status: row.status,
      registeredAt: toIsoOrNull(row.registered_at),
      checkInTime: toIsoOrNull(row.check_in_time),
      certPublished: Boolean(row.cert_published)
    });
  })
);

// 7. POST /api/admin/events/publish-cert
router.post(
  "/publish-cert",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const validation = publishCertSchema.safeParse(req.body || {});
    if (!validation.success) {
      return sendPortalError(res, 400, "eventId wajib diisi.", formatZodErrors(validation.error));
    }

    const { eventId } = validation.data;
    const result = await query(
      `
      UPDATE event_registrations
      SET
        cert_published = TRUE,
        cert_published_at = COALESCE(cert_published_at, NOW())
      WHERE event_id = $1
        AND status = 'ATTENDED'
      RETURNING id
      `,
      [eventId]
    );

    return res.json({
      success: true,
      published: result.rowCount
    });
  })
);

// 10. POST /api/admin/events/upload (multipart/form-data: file, type)
router.post(
  "/upload",
  (req, res, next) => {
    uploadMiddleware.single("file")(req, res, (err) => {
      if (err) {
        if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
          return sendPortalError(res, 400, "Ukuran file melebihi batas maksimal 10 MB.");
        }
        return sendPortalError(res, 400, err.message || "Gagal memproses file upload.");
      }
      return next();
    });
  },
  asyncHandler(async (req, res) => {
    const assetType = sanitizeText(req.body?.type);
    if (!["poster", "certTemplate"].includes(assetType)) {
      return sendPortalError(res, 400, "Field type harus 'poster' atau 'certTemplate'.", {
        fieldErrors: { type: ["type harus 'poster' atau 'certTemplate'"] }
      });
    }

    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      return sendPortalError(res, 400, "File wajib diunggah.", {
        fieldErrors: { file: ["File wajib diunggah"] }
      });
    }

    const detected = detectFileMagic(req.file.buffer);
    if (!detected) {
      return sendPortalError(res, 400, "Format file tidak didukung atau rusak.");
    }

    if (assetType === "poster") {
      if (!["image/png", "image/jpeg"].includes(detected.mimeType)) {
        return sendPortalError(res, 400, "Poster harus berformat PNG atau JPG.");
      }
      if (req.file.buffer.length > MAX_POSTER_BYTES) {
        return sendPortalError(res, 400, "Ukuran poster maksimal 5 MB.");
      }
    } else if (!["image/png", "image/jpeg", "application/pdf"].includes(detected.mimeType)) {
      return sendPortalError(res, 400, "Template sertifikat harus berformat PNG, JPG, atau PDF.");
    }

    await fs.mkdir(EVENT_UPLOADS_DIR, { recursive: true });
    const baseName = sanitizeFilenameBase(req.file.originalname);
    const filename = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${baseName}${detected.ext}`;
    await fs.writeFile(path.join(EVENT_UPLOADS_DIR, filename), req.file.buffer);

    const relativePath = `/uploads/events/${filename}`;
    return sendPortalSuccess(
      res,
      {
        url: resolvePublicUrl(req, relativePath),
        filename,
        mimeType: detected.mimeType
      },
      201
    );
  })
);

// 12. GET /api/admin/events/cert-preview?eventId=<id>&posY=0.54&sampleName=...
router.get(
  "/cert-preview",
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const eventId = sanitizeText(req.query.eventId);
    if (!eventId) {
      return sendPortalError(res, 400, "Query param eventId wajib diisi.", {
        fieldErrors: { eventId: ["eventId wajib diisi"] }
      });
    }

    const eventRes = await query(
      `
      SELECT id, title, cert_template_url, cert_name_pos_y
      FROM events
      WHERE id = $1
      LIMIT 1
      `,
      [eventId]
    );

    if (eventRes.rowCount === 0) {
      return sendPortalError(res, 404, "Event tidak ditemukan.");
    }

    const event = eventRes.rows[0];
    let posY = event.cert_name_pos_y != null ? Number(event.cert_name_pos_y) : 0.54;
    if (req.query.posY != null && req.query.posY !== "") {
      const parsedPosY = Number(req.query.posY);
      if (!Number.isFinite(parsedPosY) || parsedPosY < 0.3 || parsedPosY > 0.7) {
        return sendPortalError(res, 400, "Query param posY harus angka antara 0.3 dan 0.7.", {
          fieldErrors: { posY: ["posY harus antara 0.3 dan 0.7"] }
        });
      }
      posY = parsedPosY;
    }

    const sampleName = sanitizeOptionalText(req.query.sampleName) || "Contoh Nama Peserta";

    const pdfBuffer = await renderEventCertificatePdf({
      participantName: sampleName,
      certTemplateUrl: event.cert_template_url,
      certNamePosY: posY,
      eventTitle: event.title,
      ticketCode: "PREVIEW"
    });

    const safeFileId = eventId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "event";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="cert-preview-${safeFileId}.pdf"`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    res.setHeader("Content-Length", pdfBuffer.length);
    return res.send(pdfBuffer);
  })
);

module.exports = router;
