const crypto = require("crypto");
const { pool, query } = require("../db/pool");
const { extractRole } = require("./roleGuard");

const EVENT_CATEGORIES = ["Seminar", "Workshop", "Open Mind Session", "Organisasi"];
const EVENT_STATUSES = ["PUBLISHED", "DRAFT"];

let ensureEventPortalTablesPromise = null;

function mapPortalRole(dbRole) {
  const normalized = String(dbRole || "").trim().toLowerCase();
  if (normalized === "operator" || normalized === "admin") return "ADMIN_LAB";
  if (normalized === "mahasiswa" || normalized === "dosen") return "INTERNAL";
  return "EXTERNAL";
}

function isEventAdminRole(dbRole) {
  const normalized = String(dbRole || "").trim().toLowerCase();
  return normalized === "operator" || normalized === "admin";
}

function isEventInternalRole(dbRole) {
  const normalized = String(dbRole || "").trim().toLowerCase();
  return normalized === "mahasiswa" || normalized === "dosen";
}

function sanitizeText(value, { multiline = false } = {}) {
  if (value == null) return "";
  let text = String(value);
  // Remove HTML tags to mitigate XSS payloads
  text = text.replace(/<[^>]*>/g, "");
  // Remove ASCII control characters (preserve newlines/tabs only if multiline)
  text = multiline
    ? text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    : text.replace(/[\x00-\x1F\x7F]/g, " ");
  return text.trim();
}

function sanitizeOptionalText(value, options = {}) {
  if (value == null) return null;
  const cleaned = sanitizeText(value, options);
  return cleaned || null;
}

function isValidUrlOrUploadPath(value) {
  if (!value) return true;
  const normalized = String(value).trim();
  if (!normalized) return true;
  if (normalized.startsWith("/uploads/")) {
    return !normalized.includes("..") && /^\/uploads\/[A-Za-z0-9._/-]+$/.test(normalized);
  }
  try {
    const parsed = new URL(normalized);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function clampCertNamePosY(value, fallback = 0.54) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(0.7, Math.max(0.3, num));
}

function generateQrToken() {
  return crypto.randomBytes(12).toString("hex");
}

function generateTicketCode() {
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

function formatZodErrors(zodError) {
  const fieldErrors = {};
  for (const issue of zodError?.issues || []) {
    const key = issue.path && issue.path.length > 0 ? String(issue.path[0]) : "_form";
    if (!fieldErrors[key]) fieldErrors[key] = [];
    fieldErrors[key].push(issue.message || "Input tidak valid");
  }
  return { fieldErrors };
}

function sendPortalError(res, status, message, errors = null) {
  const payload = {
    success: false,
    message
  };
  if (errors) {
    payload.errors = errors;
  }
  return res.status(status).json(payload);
}

function sendPortalSuccess(res, data, status = 200) {
  return res.status(status).json({
    success: true,
    data
  });
}

function requirePortalAuth(req, res, next) {
  if (!req.authUser?.id) {
    return sendPortalError(res, 401, "Autentikasi diperlukan.");
  }
  return next();
}

function requirePortalAdmin(req, res, next) {
  if (!req.authUser?.id) {
    return sendPortalError(res, 401, "Autentikasi diperlukan.");
  }
  const role = extractRole(req);
  if (!isEventAdminRole(role)) {
    return sendPortalError(res, 401, "Akses khusus admin lab (ADMIN_LAB).");
  }
  return next();
}

function requirePortalInternal(req, res, next) {
  if (!req.authUser?.id) {
    return sendPortalError(res, 401, "Autentikasi diperlukan.");
  }
  const role = extractRole(req);
  if (!isEventInternalRole(role)) {
    return sendPortalError(res, 403, "Akses ditolak. Khusus pengguna internal STAS-RG.");
  }
  return next();
}

function toIsoOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function resolvePublicUrl(req, value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("/")) {
    const protocol = req?.headers?.["x-forwarded-proto"] || req?.protocol || "http";
    const host = req?.headers?.["x-forwarded-host"] || req?.headers?.host;
    return host ? `${protocol}://${host}${raw}` : raw;
  }
  return raw;
}

function mapAdminEventRow(row, req = null) {
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    speaker: row.speaker ?? null,
    eventDate: toIsoOrNull(row.event_date),
    location: row.location ?? null,
    quota: Number(row.quota),
    registered: row.registered != null ? Number(row.registered) : 0,
    posterUrl: req ? resolvePublicUrl(req, row.poster_url) : (row.poster_url ?? null),
    certTemplateUrl: req ? resolvePublicUrl(req, row.cert_template_url) : (row.cert_template_url ?? null),
    certNamePosY: row.cert_name_pos_y != null ? Number(row.cert_name_pos_y) : 0.54,
    sessionQrToken: row.session_qr_token ?? null,
    status: row.status,
    description: row.description ?? null,
    organizer: row.organizer ?? null,
    format: row.format ?? null,
    facilities: row.facilities ?? null,
    schedule: Array.isArray(row.schedule) ? row.schedule : [],
    signerName: row.signer_name ?? null,
    signerTitle: row.signer_title ?? null,
    learningHours: row.learning_hours ?? null
  };
}

function mapCatalogEventRow(row, req = null) {
  const quota = Number(row.quota);
  const registered = row.registered != null ? Number(row.registered) : 0;
  const remaining = row.remaining != null ? Number(row.remaining) : Math.max(quota - registered, 0);
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    speaker: row.speaker ?? null,
    eventDate: toIsoOrNull(row.event_date),
    location: row.location ?? null,
    quota,
    remaining,
    posterUrl: req ? resolvePublicUrl(req, row.poster_url) : (row.poster_url ?? null)
  };
}

function mapEventDetailRow(row, req = null) {
  return {
    ...mapCatalogEventRow(row, req),
    description: row.description ?? null,
    organizer: row.organizer ?? "STAS-RG Research Group",
    format: row.format ?? null,
    facilities: row.facilities ?? null,
    schedule: Array.isArray(row.schedule) ? row.schedule : [],
    signerName: row.signer_name ?? null,
    signerTitle: row.signer_title ?? null,
    learningHours: row.learning_hours ?? null
  };
}

async function ensureEventPortalTables(clientOrPool = pool) {
  const exec = (sql, params) =>
    typeof clientOrPool?.query === "function" ? clientOrPool.query(sql, params) : query(sql, params);

  const runEnsure = async () => {
    await exec(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS institution TEXT,
        ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT TRUE
    `);

    await exec(`
      DO $$
      DECLARE
        r RECORD;
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conrelid = 'users'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) ~* '\\mrole\\M'
            AND pg_get_constraintdef(oid) NOT ILIKE '%external%'
        ) THEN
          FOR r IN
            SELECT conname
            FROM pg_constraint
            WHERE conrelid = 'users'::regclass
              AND contype = 'c'
              AND pg_get_constraintdef(oid) ~* '\\mrole\\M'
          LOOP
            EXECUTE format('ALTER TABLE users DROP CONSTRAINT IF EXISTS %I', r.conname);
          END LOOP;

          ALTER TABLE users
            ADD CONSTRAINT users_role_check
            CHECK (role IN ('mahasiswa', 'dosen', 'operator', 'external'));
        END IF;
      END
      $$;
    `);

    await exec(`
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
      CREATE INDEX IF NOT EXISTS idx_events_status_date ON events (status, event_date ASC NULLS LAST);
    `);

    await exec(`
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
      CREATE INDEX IF NOT EXISTS idx_event_registrations_event ON event_registrations (event_id, registered_at DESC);
      CREATE INDEX IF NOT EXISTS idx_event_registrations_user ON event_registrations (user_id, registered_at DESC);
      CREATE INDEX IF NOT EXISTS idx_event_registrations_ticket ON event_registrations (ticket_code);
    `);

    await exec(`
      CREATE TABLE IF NOT EXISTS support_tickets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        certificate_code TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_support_tickets_user_created ON support_tickets (user_id, created_at DESC);
    `);

    await exec(`
      CREATE TABLE IF NOT EXISTS certificate_reminders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ticket_code TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, ticket_code)
      );
      CREATE INDEX IF NOT EXISTS idx_certificate_reminders_user ON certificate_reminders (user_id);
    `);
  };

  if (clientOrPool && clientOrPool !== pool) {
    await runEnsure();
    return;
  }

  if (!ensureEventPortalTablesPromise) {
    ensureEventPortalTablesPromise = runEnsure().catch((err) => {
      ensureEventPortalTablesPromise = null;
      throw err;
    });
  }

  await ensureEventPortalTablesPromise;
}

async function registerUserForEvent({ eventId, userId, dbPool = pool }) {
  const client = await dbPool.connect();
  try {
    await client.query("BEGIN");

    const eventRes = await client.query(
      `
      SELECT id, title, quota, status
      FROM events
      WHERE id = $1
        AND status = 'PUBLISHED'
      FOR UPDATE
      `,
      [eventId]
    );

    if (eventRes.rowCount === 0) {
      await client.query("ROLLBACK");
      const err = new Error("Event tidak ditemukan atau belum dipublikasikan.");
      err.statusCode = 404;
      throw err;
    }

    const event = eventRes.rows[0];

    const duplicateRes = await client.query(
      `
      SELECT id
      FROM event_registrations
      WHERE event_id = $1 AND user_id = $2
      LIMIT 1
      `,
      [eventId, userId]
    );

    if (duplicateRes.rowCount > 0) {
      await client.query("ROLLBACK");
      const err = new Error("Anda sudah terdaftar pada event ini.");
      err.statusCode = 409;
      throw err;
    }

    const countRes = await client.query(
      `
      SELECT COUNT(*)::int AS registered
      FROM event_registrations
      WHERE event_id = $1
      `,
      [eventId]
    );

    const registeredCount = Number(countRes.rows[0]?.registered || 0);
    if (registeredCount >= Number(event.quota)) {
      await client.query("ROLLBACK");
      const err = new Error("Kuota peserta event sudah penuh.");
      err.statusCode = 409;
      throw err;
    }

    let inserted = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const regId = crypto.randomUUID();
      const ticketCode = generateTicketCode();
      try {
        const insertRes = await client.query(
          `
          INSERT INTO event_registrations (
            id, event_id, user_id, ticket_code, status, cert_published
          )
          VALUES ($1, $2, $3, $4, 'REGISTERED', FALSE)
          RETURNING id, event_id, ticket_code, status, check_in_time, cert_published
          `,
          [regId, eventId, userId, ticketCode]
        );
        inserted = insertRes.rows[0];
        break;
      } catch (err) {
        if (err?.code === "23505" && String(err.constraint || "").includes("ticket_code")) {
          continue;
        }
        if (err?.code === "23505") {
          const dupErr = new Error("Anda sudah terdaftar pada event ini.");
          dupErr.statusCode = 409;
          throw dupErr;
        }
        throw err;
      }
    }

    if (!inserted) {
      await client.query("ROLLBACK");
      const err = new Error("Gagal menghasilkan kode tiket unik. Silakan coba lagi.");
      err.statusCode = 500;
      throw err;
    }

    await client.query("COMMIT");

    return {
      eventId: inserted.event_id,
      title: event.title,
      ticketCode: inserted.ticket_code,
      status: inserted.status,
      checkInTime: toIsoOrNull(inserted.check_in_time),
      certPublished: Boolean(inserted.cert_published)
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback error if already rolled back
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  EVENT_CATEGORIES,
  EVENT_STATUSES,
  mapPortalRole,
  isEventAdminRole,
  isEventInternalRole,
  sanitizeText,
  sanitizeOptionalText,
  isValidUrlOrUploadPath,
  clampCertNamePosY,
  generateQrToken,
  generateTicketCode,
  formatZodErrors,
  sendPortalError,
  sendPortalSuccess,
  requirePortalAuth,
  requirePortalAdmin,
  requirePortalInternal,
  toIsoOrNull,
  resolvePublicUrl,
  mapAdminEventRow,
  mapCatalogEventRow,
  mapEventDetailRow,
  ensureEventPortalTables,
  registerUserForEvent
};
