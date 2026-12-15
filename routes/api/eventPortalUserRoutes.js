const express = require("express");
const crypto = require("crypto");
const { z } = require("zod");
const asyncHandler = require("../../utils/asyncHandler");
const { pool, query } = require("../../db/pool");
const { renderEventCertificatePdf } = require("../../utils/eventCertRenderer");
const {
  ensureEventPortalTables,
  formatZodErrors,
  mapCatalogEventRow,
  mapEventDetailRow,
  registerUserForEvent,
  requirePortalAuth,
  requirePortalInternal,
  resolvePublicUrl,
  sanitizeText,
  sendPortalError,
  sendPortalSuccess,
  toIsoOrNull
} = require("../../utils/eventPortalHelpers");

const registerEventSchema = z.object({
  eventId: z.string().trim().min(1, "eventId wajib diisi").max(120)
});

const checkInSchema = z.object({
  ticketCode: z.string().trim().min(1, "ticketCode wajib diisi").max(64),
  sessionQrToken: z.string().trim().min(1, "sessionQrToken wajib diisi").max(128)
});

const certReminderSchema = z.object({
  ticketCode: z.string().trim().min(1, "ticketCode wajib diisi").max(64),
  enabled: z.boolean()
});

function createEventPortalUserRouter({ mode = "participant" } = {}) {
  const router = express.Router();
  const isInternal = mode === "internal";

  if (isInternal) {
    // Internal portal: 401 if unauthenticated, 403 if role !== INTERNAL
    router.use(requirePortalInternal);
  }

  const authGuard = isInternal
    ? (req, res, next) => next()
    : requirePortalAuth;

  // GET /catalog
  router.get(
    "/catalog",
    asyncHandler(async (req, res) => {
      await ensureEventPortalTables();

      const result = await query(
        `
        SELECT
          e.id,
          e.title,
          e.category,
          e.speaker,
          e.event_date,
          e.location,
          e.quota,
          e.poster_url,
          COUNT(er.id)::int AS registered,
          GREATEST(e.quota - COUNT(er.id)::int, 0) AS remaining
        FROM events e
        LEFT JOIN event_registrations er ON er.event_id = e.id
        WHERE e.status = 'PUBLISHED'
        GROUP BY e.id
        ORDER BY e.event_date ASC NULLS LAST, e.created_at DESC
        `
      );

      const data = result.rows.map((row) => mapCatalogEventRow(row, req));
      return sendPortalSuccess(res, data);
    })
  );

  // GET /my-tickets
  router.get(
    "/my-tickets",
    authGuard,
    asyncHandler(async (req, res) => {
      await ensureEventPortalTables();

      const result = await query(
        `
        SELECT
          er.event_id,
          e.title,
          e.category,
          e.speaker,
          e.event_date,
          e.location,
          e.cert_template_url,
          e.cert_name_pos_y,
          er.ticket_code,
          er.status,
          er.registered_at,
          er.check_in_time,
          er.cert_published
        FROM event_registrations er
        JOIN events e ON e.id = er.event_id
        WHERE er.user_id = $1
        ORDER BY er.registered_at DESC
        `,
        [req.authUser.id]
      );

      const data = result.rows.map((row) => ({
        eventId: row.event_id,
        title: row.title,
        ticketCode: row.ticket_code,
        status: row.status,
        checkInTime: toIsoOrNull(row.check_in_time),
        certPublished: Boolean(row.cert_published),
        eventDate: toIsoOrNull(row.event_date),
        location: row.location ?? null,
        category: row.category ?? null,
        speaker: row.speaker ?? null,
        registeredAt: toIsoOrNull(row.registered_at),
        certTemplateUrl: resolvePublicUrl(req, row.cert_template_url),
        certNamePosY: row.cert_name_pos_y != null ? Number(row.cert_name_pos_y) : 0.54
      }));

      return sendPortalSuccess(res, data);
    })
  );

  // GET /download-cert?ticketCode=<code>
  router.get(
    "/download-cert",
    authGuard,
    asyncHandler(async (req, res) => {
      await ensureEventPortalTables();

      const ticketCode = sanitizeText(req.query.ticketCode).toUpperCase();
      if (!ticketCode) {
        return sendPortalError(res, 400, "Query param ticketCode wajib diisi.", {
          fieldErrors: { ticketCode: ["ticketCode wajib diisi"] }
        });
      }

      const result = await query(
        `
        SELECT
          er.id,
          er.event_id,
          er.user_id,
          er.ticket_code,
          er.status,
          er.cert_published,
          e.title AS event_title,
          e.cert_template_url,
          e.cert_name_pos_y,
          u.name AS participant_name
        FROM event_registrations er
        JOIN events e ON e.id = er.event_id
        JOIN users u ON u.id = er.user_id
        WHERE UPPER(er.ticket_code) = $1
        LIMIT 1
        `,
        [ticketCode]
      );

      if (result.rowCount === 0) {
        return sendPortalError(res, 404, "Tiket tidak ditemukan.");
      }

      const reg = result.rows[0];
      if (String(reg.user_id) !== String(req.authUser.id)) {
        return sendPortalError(res, 403, "Anda tidak memiliki izin mengunduh sertifikat ini.");
      }

      if (reg.status !== "ATTENDED" || reg.cert_published !== true) {
        return sendPortalError(
          res,
          403,
          "E-sertifikat hanya tersedia untuk peserta yang telah hadir dan sertifikatnya sudah diterbitkan."
        );
      }

      const pdfBuffer = await renderEventCertificatePdf({
        participantName: reg.participant_name,
        certTemplateUrl: reg.cert_template_url,
        certNamePosY: reg.cert_name_pos_y,
        eventTitle: reg.event_title,
        ticketCode: reg.ticket_code
      });

      const safeCode = reg.ticket_code.replace(/[^A-Za-z0-9_-]/g, "");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${safeCode}.pdf"`);
      res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
      res.setHeader("Content-Length", pdfBuffer.length);
      return res.send(pdfBuffer);
    })
  );

  // POST /register
  router.post(
    "/register",
    authGuard,
    asyncHandler(async (req, res) => {
      await ensureEventPortalTables();

      const validation = registerEventSchema.safeParse(req.body || {});
      if (!validation.success) {
        return sendPortalError(res, 400, "eventId wajib diisi.", formatZodErrors(validation.error));
      }

      try {
        const data = await registerUserForEvent({
          eventId: validation.data.eventId,
          userId: req.authUser.id,
          dbPool: pool
        });
        return sendPortalSuccess(res, data, 201);
      } catch (err) {
        if (err?.statusCode) {
          return sendPortalError(res, err.statusCode, err.message);
        }
        throw err;
      }
    })
  );

  // POST /check-in
  router.post(
    "/check-in",
    authGuard,
    asyncHandler(async (req, res) => {
      await ensureEventPortalTables();

      const validation = checkInSchema.safeParse(req.body || {});
      if (!validation.success) {
        return sendPortalError(res, 400, "ticketCode dan sessionQrToken wajib diisi.", formatZodErrors(validation.error));
      }

      const ticketCode = sanitizeText(validation.data.ticketCode).toUpperCase();
      const sessionQrToken = sanitizeText(validation.data.sessionQrToken);

      const result = await query(
        `
        UPDATE event_registrations er
        SET
          status = 'ATTENDED',
          check_in_time = NOW()
        FROM events e
        WHERE er.event_id = e.id
          AND UPPER(er.ticket_code) = $1
          AND er.user_id = $2
          AND er.status = 'REGISTERED'
          AND e.session_qr_token IS NOT NULL
          AND e.session_qr_token = $3
        RETURNING er.event_id, er.ticket_code, er.status, er.check_in_time, er.cert_published
        `,
        [ticketCode, req.authUser.id, sessionQrToken]
      );

      if (result.rowCount === 0) {
        return sendPortalError(
          res,
          404,
          "Check-in gagal: tiket tidak ditemukan, token QR tidak cocok, atau Anda sudah check-in."
        );
      }

      const row = result.rows[0];
      return sendPortalSuccess(res, {
        eventId: row.event_id,
        ticketCode: row.ticket_code,
        status: row.status,
        checkInTime: toIsoOrNull(row.check_in_time),
        certPublished: Boolean(row.cert_published)
      });
    })
  );

  // POST /cert-reminder
  router.post(
    "/cert-reminder",
    authGuard,
    asyncHandler(async (req, res) => {
      await ensureEventPortalTables();

      const validation = certReminderSchema.safeParse(req.body || {});
      if (!validation.success) {
        return sendPortalError(res, 400, "Payload pengingat tidak valid.", formatZodErrors(validation.error));
      }

      const ticketCode = sanitizeText(validation.data.ticketCode).toUpperCase();
      const { enabled } = validation.data;

      const regRes = await query(
        `
        SELECT id, ticket_code
        FROM event_registrations
        WHERE UPPER(ticket_code) = $1
          AND user_id = $2
        LIMIT 1
        `,
        [ticketCode, req.authUser.id]
      );

      if (regRes.rowCount === 0) {
        return sendPortalError(res, 404, "Tiket tidak ditemukan.");
      }

      const actualTicketCode = regRes.rows[0].ticket_code;
      const reminderId = `rem_${crypto.randomBytes(6).toString("hex")}`;

      await query(
        `
        INSERT INTO certificate_reminders (id, user_id, ticket_code, enabled)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id, ticket_code)
        DO UPDATE SET
          enabled = EXCLUDED.enabled,
          updated_at = NOW()
        `,
        [reminderId, req.authUser.id, actualTicketCode, enabled]
      );

      return sendPortalSuccess(res, {
        ticketCode: actualTicketCode,
        enabled
      });
    })
  );

  // GET /:id (Event Detail — must be placed AFTER static GET paths)
  router.get(
    "/:id",
    asyncHandler(async (req, res) => {
      await ensureEventPortalTables();

      const eventId = sanitizeText(req.params.id);
      if (!eventId) {
        return sendPortalError(res, 400, "ID event tidak valid.");
      }

      const result = await query(
        `
        SELECT
          e.*,
          COUNT(er.id)::int AS registered,
          GREATEST(e.quota - COUNT(er.id)::int, 0) AS remaining
        FROM events e
        LEFT JOIN event_registrations er ON er.event_id = e.id
        WHERE e.id = $1
          AND e.status = 'PUBLISHED'
        GROUP BY e.id
        LIMIT 1
        `,
        [eventId]
      );

      if (result.rowCount === 0) {
        return sendPortalError(res, 404, "Event tidak ditemukan.");
      }

      return sendPortalSuccess(res, mapEventDetailRow(result.rows[0], req));
    })
  );

  return router;
}

module.exports = {
  createEventPortalUserRouter
};
