const express = require("express");
const crypto = require("crypto");
const { z } = require("zod");
const asyncHandler = require("../../utils/asyncHandler");
const { query } = require("../../db/pool");
const {
  ensureEventPortalTables,
  formatZodErrors,
  requirePortalAuth,
  sanitizeText,
  sendPortalError,
  sendPortalSuccess,
  toIsoOrNull
} = require("../../utils/eventPortalHelpers");

const router = express.Router();

const createSupportTicketSchema = z.object({
  certificateCode: z.string().trim().min(2, "Kode sertifikat wajib diisi").max(120),
  description: z.string().trim().min(5, "Deskripsi keluhan minimal 5 karakter").max(2000)
});

// POST /api/support/tickets
router.post(
  "/tickets",
  requirePortalAuth,
  asyncHandler(async (req, res) => {
    await ensureEventPortalTables();

    const validation = createSupportTicketSchema.safeParse(req.body || {});
    if (!validation.success) {
      return sendPortalError(res, 400, "Payload tiket bantuan tidak valid.", formatZodErrors(validation.error));
    }

    const certificateCode = sanitizeText(validation.data.certificateCode);
    const description = sanitizeText(validation.data.description, { multiline: true });

    if (certificateCode.length < 2 || description.length < 5) {
      return sendPortalError(res, 400, "Kode sertifikat dan deskripsi wajib diisi dengan benar.");
    }

    const id = `tkt_${crypto.randomBytes(6).toString("hex")}`;
    const result = await query(
      `
      INSERT INTO support_tickets (id, user_id, certificate_code, description, status)
      VALUES ($1, $2, $3, $4, 'OPEN')
      RETURNING id, certificate_code, status, created_at
      `,
      [id, req.authUser.id, certificateCode, description]
    );

    const row = result.rows[0];
    return sendPortalSuccess(
      res,
      {
        id: row.id,
        certificateCode: row.certificate_code,
        status: row.status,
        createdAt: toIsoOrNull(row.created_at)
      },
      201
    );
  })
);

module.exports = router;
