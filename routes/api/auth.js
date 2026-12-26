const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");
const { z } = require("zod");
const asyncHandler = require("../../utils/asyncHandler");
const { query } = require("../../db/pool");
const env = require("../../config/env");
const { getAuthCookieOptions } = require("../../utils/authCookieOptions");
const { resolvePhotoUrl } = require("../../utils/photoUrl");
const { issueSseTicket } = require("../../utils/sseTicketStore");
const {
  createJwtSession,
  generateSessionId,
  getJwtSessionExpiresAt,
  revokeJwtSession,
  upgradeSessionToPermanent,
  JWT_SESSION_TTL_MS,
  JWT_SESSION_EXPIRES_IN,
  PWA_PERMANENT_TTL_MS,
  PWA_PERMANENT_EXPIRES_IN
} = require("../../utils/jwtSessionStore");
const {
  ensureEventPortalTables,
  formatZodErrors,
  mapPortalRole,
  sanitizeText,
  sendPortalError
} = require("../../utils/eventPortalHelpers");

const router = express.Router();

const INACTIVE_ACCOUNT_MESSAGE = "Akun Anda tidak aktif. Silakan hubungi administrator.";
const REMEMBER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REMEMBER_SESSION_EXPIRES_IN = "30d";
// Dummy bcrypt cost-10 hash untuk menyamakan waktu respons ketika akun tidak ditemukan.
const DUMMY_BCRYPT_HASH = "$2b$10$CwTycUXWue0Thq9StjUM0uJ8w5jG5hM7W5qL9nT8uY6vR4xS2zK1e";

const loginSchema = z.object({
  login: z.preprocess(
    (value) => (value == null ? undefined : value),
    z.string().trim().min(1).max(160)
  ).optional(),
  identifier: z.preprocess(
    (value) => (value == null ? undefined : value),
    z.string().trim().min(1).max(160)
  ).optional(),
  email: z.preprocess(
    (value) => (value == null ? undefined : value),
    z.string().trim().min(1).max(160)
  ).optional(),
  password: z.string().min(1).max(200),
  remember: z.boolean().optional()
}).superRefine((value, ctx) => {
  if (!value.login && !value.identifier && !value.email) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["email"],
      message: "Email wajib diisi"
    });
  }
});

const registerSchema = z.object({
  name: z.string().trim().min(2, "Nama lengkap minimal 2 karakter").max(160),
  email: z.string().trim().email("Format email tidak valid").max(160),
  whatsapp: z
    .string()
    .trim()
    .regex(/^\+?[0-9][0-9\s-]{7,19}$/, "Format nomor WhatsApp tidak valid"),
  institution: z.string().trim().min(2, "Institusi wajib diisi").max(200),
  password: z.string().min(8, "Kata sandi minimal 8 karakter").max(200)
});

function makeInitials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "US";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] || ""}${parts[1][0] || ""}`.toUpperCase();
}

function sendLoginError(res, statusCode, message, extra = {}) {
  return res.status(statusCode).json({
    success: false,
    status: "error",
    message,
    ...extra
  });
}

function formatLoginValidationErrors(error) {
  const errors = {};

  for (const issue of error.issues || []) {
    const field = issue.path[0] === "identifier" || issue.path[0] === "login" ? "email" : issue.path[0];
    if (!field) continue;

    if (!errors[field]) errors[field] = [];

    if (field === "password") {
      errors[field].push(issue.code === "too_big" ? "Password terlalu panjang" : "Password wajib diisi");
    } else if (field === "email") {
      errors[field].push(issue.code === "too_big" ? "Email terlalu panjang" : "Email wajib diisi");
    } else {
      errors[field].push(issue.message || "Input tidak valid");
    }
  }

  return errors;
}

function clearAuthCookies(res) {
  const cookieOptions = getAuthCookieOptions();

  res.cookie("accessToken", "", {
    ...cookieOptions,
    maxAge: 0
  });

  res.cookie("sessionId", "", {
    ...cookieOptions,
    maxAge: 0
  });
}

let ensureAuthLoginColumnsPromise = null;

async function ensureAuthLoginColumns() {
  if (!ensureAuthLoginColumnsPromise) {
    ensureAuthLoginColumnsPromise = (async () => {
      await query(`
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE
      `);

      await query(`
        ALTER TABLE students
        ADD COLUMN IF NOT EXISTS withdrawal_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS scheduled_deletion_at TIMESTAMPTZ
      `);

      await ensureEventPortalTables();
    })().catch((err) => {
      ensureAuthLoginColumnsPromise = null;
      throw err;
    });
  }

  await ensureAuthLoginColumnsPromise;
}

router.post(
  "/register",
  asyncHandler(async (req, res) => {
    await ensureAuthLoginColumns();

    const validation = registerSchema.safeParse(req.body || {});
    if (!validation.success) {
      return sendPortalError(res, 400, "Data pendaftaran tidak valid.", formatZodErrors(validation.error));
    }

    const name = sanitizeText(validation.data.name);
    const email = validation.data.email.toLowerCase();
    const whatsapp = sanitizeText(validation.data.whatsapp).replace(/\s+/g, "");
    const institution = sanitizeText(validation.data.institution);
    const { password } = validation.data;

    if (name.length < 2) {
      return sendPortalError(res, 400, "Nama lengkap tidak valid.", {
        fieldErrors: { name: ["Nama lengkap minimal 2 karakter"] }
      });
    }

    const existing = await query(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [email]
    );

    if (existing.rowCount > 0) {
      return sendPortalError(res, 409, "Email sudah terdaftar.");
    }

    const userId = `usr_${crypto.randomBytes(6).toString("hex")}`;
    const initials = makeInitials(name);
    const passwordHash = await bcrypt.hash(password, 10);

    try {
      await query(
        `
        INSERT INTO users (
          id, name, initials, role, email, phone, institution, is_verified, password_hash, is_active
        )
        VALUES ($1, $2, $3, 'external', $4, $5, $6, TRUE, $7, TRUE)
        `,
        [userId, name, initials, email, whatsapp, institution, passwordHash]
      );
    } catch (err) {
      if (err?.code === "23505") {
        return sendPortalError(res, 409, "Email sudah terdaftar.");
      }
      throw err;
    }

    return res.status(201).json({
      success: true,
      data: {
        userId,
        name,
        email,
        whatsapp,
        institution,
        role: "EXTERNAL",
        isVerified: true
      }
    });
  })
);

router.post(
  "/login",
  asyncHandler(async (req, res) => {
    await ensureAuthLoginColumns();

    const validation = loginSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({
        success: false,
        status: "error",
        message: "Data login tidak valid.",
        errors: formatLoginValidationErrors(validation.error)
      });
    }

    const { password, remember } = validation.data;
    const identifier = validation.data.login || validation.data.identifier || validation.data.email;

    const result = await query(
      `
      SELECT u.id, u.name, u.initials, u.email, u.role, u.prodi, u.institution, u.photo_url, u.password_hash, u.is_active,
             s.nim, s.tipe, s.status AS student_status, s.withdrawal_at, s.scheduled_deletion_at,
             l.nip
      FROM users u
      LEFT JOIN students s ON s.user_id = u.id
      LEFT JOIN lecturers l ON l.user_id = u.id
      WHERE u.id = $1
         OR LOWER(u.email) = LOWER($1)
         OR LOWER(u.username) = LOWER($1)
         OR s.nim = $1
         OR l.nip = $1
      LIMIT 1
      `,
      [identifier]
    );

    const user = result.rowCount > 0 ? result.rows[0] : null;
    // Verifikasi password terlebih dahulu sebelum mengungkapkan status akun (mencegah enumerasi & timing oracle).
    const validPassword = user?.password_hash
      ? await bcrypt.compare(password, user.password_hash)
      : (await bcrypt.compare(password, DUMMY_BCRYPT_HASH), false);

    if (!user || !validPassword) {
      return sendLoginError(res, 401, "Identifier atau password salah.");
    }

    if (user.role === "mahasiswa" && user.student_status === "Mengundurkan Diri" && user.withdrawal_at) {
      const withdrawalDate = new Date(user.withdrawal_at);
      const now = new Date();
      const daysSinceWithdrawal = Math.floor((now - withdrawalDate) / (1000 * 60 * 60 * 24));
      const daysRemaining = Math.max(0, 30 - daysSinceWithdrawal);

      return sendLoginError(
        res,
        403,
        "Akun Anda dalam status Temporary HOLD karena telah mengundurkan diri. Akun akan dihapus setelah 30 hari.",
        { days_remaining: daysRemaining }
      );
    }

    if (user.is_active === false) {
      return sendLoginError(res, 403, INACTIVE_ACCOUNT_MESSAGE);
    }

    const userAgentStr = String(req.get("user-agent") || "");
    const isPermanentMobile =
      Boolean(req.body?.permanent) ||
      Boolean(req.body?.isInstalledApp) ||
      req.query?.permanent === "1" ||
      /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(userAgentStr);

    // Semua sesi (termasuk mobile/PWA) wajib punya jti, expiry, dan record di jwt_sessions agar bisa di-revoke.
    const sessionTtlMs = isPermanentMobile
      ? PWA_PERMANENT_TTL_MS
      : remember === true
        ? REMEMBER_SESSION_TTL_MS
        : JWT_SESSION_TTL_MS;
    const sessionExpiresIn = isPermanentMobile
      ? PWA_PERMANENT_EXPIRES_IN
      : remember === true
        ? REMEMBER_SESSION_EXPIRES_IN
        : JWT_SESSION_EXPIRES_IN;
    const sessionId = generateSessionId();
    const expiresAt = new Date(Date.now() + sessionTtlMs);
    const tokenPayload = {
      id: user.id,
      role: user.role,
      name: user.name,
      jti: sessionId,
      ...(isPermanentMobile ? { pwa: true } : {})
    };
    const token = jwt.sign(tokenPayload, env.jwtSecret, {
      algorithm: "HS256",
      expiresIn: sessionExpiresIn
    });

    await createJwtSession({
      id: sessionId,
      userId: user.id,
      token,
      expiresAt,
      userAgent: userAgentStr || null,
      ip: req.ip || null,
      ttlMs: sessionTtlMs
    });

    res.cookie("accessToken", token, {
      ...getAuthCookieOptions(),
      maxAge: sessionTtlMs
    });

    const portalRole = mapPortalRole(user.role);
    const resolvedPhotoUrl = resolvePhotoUrl(req, user.photo_url);

    return res.json({
      success: true,
      data: {
        userId: user.id,
        name: user.name,
        email: user.email || null,
        role: portalRole,
        institution: user.institution || null,
        photo_url: resolvedPhotoUrl,
        photoUrl: resolvedPhotoUrl
      },
      user: {
        id: user.id,
        name: user.name,
        initials: user.initials,
        email: user.email || null,
        role: user.role,
        portalRole,
        prodi: user.prodi,
        institution: user.institution || null,
        photo_url: resolvedPhotoUrl,
        photoUrl: resolvedPhotoUrl,
        tipe: user.role === "mahasiswa" ? user.tipe : undefined,
        status: user.role === "mahasiswa" ? user.student_status : undefined,
        studentStatus: user.role === "mahasiswa" ? user.student_status : undefined
      },
      token,
      permanent: isPermanentMobile
    });
  })
);

router.get(
  "/me",
  asyncHandler(async (req, res) => {
    await ensureAuthLoginColumns();

    if (!req.authUser?.id) {
      return res.status(401).json({ success: false, message: "Tidak terautentikasi." });
    }

    const result = await query(
      `
      SELECT u.id, u.name, u.initials, u.email, u.role, u.prodi, u.institution, u.photo_url, u.is_active,
             s.fakultas AS student_fakultas,
             s.tipe AS student_tipe,
             s.status AS student_status
      FROM users u
      LEFT JOIN students s ON s.user_id = u.id
      WHERE u.id = $1
      LIMIT 1
      `,
      [req.authUser.id]
    );

    if (result.rowCount === 0 || result.rows[0].is_active === false) {
      return res.status(401).json({ success: false, message: "Sesi tidak valid." });
    }

    const user = result.rows[0];
    const portalRole = mapPortalRole(user.role);
    const resolvedInstitution = user.institution || user.student_fakultas || null;
    const resolvedPhotoUrl = resolvePhotoUrl(req, user.photo_url);

    return res.json({
      success: true,
      data: {
        userId: user.id,
        name: user.name,
        email: user.email || null,
        role: portalRole,
        institution: resolvedInstitution,
        photo_url: resolvedPhotoUrl,
        photoUrl: resolvedPhotoUrl
      },
      user: {
        id: user.id,
        name: user.name,
        initials: user.initials,
        email: user.email || null,
        role: user.role,
        portalRole,
        prodi: user.prodi,
        institution: resolvedInstitution,
        photo_url: resolvedPhotoUrl,
        photoUrl: resolvedPhotoUrl,
        tipe: user.role === "mahasiswa" ? user.student_tipe : undefined,
        status: user.role === "mahasiswa" ? user.student_status : undefined,
        studentStatus: user.role === "mahasiswa" ? user.student_status : undefined
      }
    });
  })
);

router.post(
  "/sse-ticket",
  asyncHandler(async (req, res) => {
    if (!req.authUser?.id || !req.authUser?.role) {
      return res.status(401).json({ success: false, message: "Autentikasi diperlukan." });
    }

    const issued = issueSseTicket({
      userId: req.authUser.id,
      role: req.authUser.role,
      name: req.authUser.name || null,
      sessionId: req.authSessionId || null,
      scope: req.body?.scope || "notifications"
    });

    return res.json({
      success: true,
      ticket: issued.ticket,
      scope: issued.scope,
      expiresInSeconds: issued.expiresInSeconds
    });
  })
);

router.post(
  "/logout",
  asyncHandler(async (req, res) => {
    const token =
      (req.cookies && req.cookies.accessToken) ||
      (String(req.headers.authorization || "").startsWith("Bearer ")
        ? String(req.headers.authorization).slice(7)
        : null);

    await revokeJwtSession({
      id: req.authSessionId || null,
      userId: req.authUser?.id || null,
      token
    });

    clearAuthCookies(res);

    return res.json({ success: true, message: "Logged out" });
  })
);

module.exports = router;
