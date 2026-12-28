const crypto = require("node:crypto");
const { jwtSecret } = require("../config/env");
const { findNonWorkingDayForDate, getHolidayRules } = require("./holidays");
const { isSystemAutoCheckout, isWorkStatus, getWfhBonusRules } = require("./wfhQuotaBonus");

const fallbackSigningKey = crypto.randomBytes(32);
const TOKEN_TTL_MS = 15 * 60 * 1000;

function getSigningKey() {
  if (typeof jwtSecret === "string" && jwtSecret.length > 0) return jwtSecret;
  if (Buffer.isBuffer(jwtSecret) && jwtSecret.length > 0) return jwtSecret;
  return fallbackSigningKey;
}

function toValidIsoTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function normalizeTimestamp(value) {
  if (!value) return null;
  return toValidIsoTimestamp(value) || String(value);
}

function normalizeAttendanceDate(row) {
  const raw = row?.attendance_date_text ?? row?.attendance_date;
  if (raw instanceof Date && Number.isFinite(raw.getTime())) {
    return raw.toISOString().slice(0, 10);
  }
  const text = typeof raw === "string" ? raw.trim().slice(0, 10) : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
}

function validStart(value, today) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      value.startsWith("0000") || value > today) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Each session is counted once. Only live requests occupy its minutes.
async function readHistory(db, studentId, from, today, lock = false) {
  const result = await db.query(`
    SELECT ar.id, to_char(ar.attendance_date, 'YYYY-MM-DD') AS attendance_date_text,
           ar.check_in_at, ar.check_out_at, ar.status, ar.auto_checkout, ar.checkout_source,
           CASE
             WHEN ar.check_in_at IS NOT NULL AND ar.check_out_at IS NOT NULL
               AND isfinite(ar.check_in_at) AND isfinite(ar.check_out_at)
             THEN extract(epoch FROM ar.check_out_at - ar.check_in_at)
             ELSE NULL
           END AS seconds,
           (SELECT COALESCE(SUM(a.minutes), 0)::int FROM wfh_overtime_allocations a
            JOIN wfh_quota_requests r ON r.id = a.request_id
            WHERE a.attendance_record_id = ar.id AND r.student_id = ar.student_id
              AND r.status IN ('Menunggu','Disetujui')) AS reserved
    FROM attendance_records ar
    WHERE ar.student_id = $1 AND ar.attendance_date BETWEEN $2::date AND $3::date
      AND NOT EXISTS (
        SELECT 1 FROM wfh_quota_requests r WHERE r.student_id = ar.student_id
          AND r.attendance_record_id = ar.id AND r.status IN ('Menunggu','Disetujui')
      )
    ORDER BY ar.attendance_date, ar.check_in_at, ar.id
    ${lock ? "FOR UPDATE OF ar" : ""}
  `, [studentId, from, today]);
  return Array.isArray(result?.rows) ? result.rows : [];
}

function computeHistory({ studentId, userId, from, today, settings, records, used, pending } = {}) {
  const rules = getWfhBonusRules(settings);
  // Convert fractional settings to an integer threshold without rounding worked time up.
  const minutesPerDay = Math.max(1, Math.ceil(rules.wfhBonusMinOvertimeHours * 60));
  const safeUsed = Number.isFinite(Number(used)) ? Math.max(0, Number(used)) : 0;
  const safePending = Number.isFinite(Number(pending)) ? Math.max(0, Number(pending)) : 0;
  const safeToday = typeof today === "string" ? today : "";
  const available = Math.max(0, rules.wfhBonusMaxMonthlyDays - safeUsed - safePending);
  const sessions = [];
  const contributingRecords = [];
  let totalMinutes = 0;
  for (const row of Array.isArray(records) ? records : []) {
    if (!row || typeof row !== "object") continue;
    const attendanceDate = normalizeAttendanceDate(row);
    const checkInIso = toValidIsoTimestamp(row.check_in_at);
    const checkOutIso = toValidIsoTimestamp(row.check_out_at);
    if (!row.id || !attendanceDate || !isWorkStatus(row.status) || isSystemAutoCheckout(row) ||
        !checkInIso || !checkOutIso || findNonWorkingDayForDate(settings, attendanceDate)) continue;
    const reservedRaw = Number(row.reserved ?? 0);
    if (!Number.isFinite(reservedRaw)) continue;
    const reserved = Math.max(0, reservedRaw);
    const seconds = row.seconds != null
      ? Number(row.seconds)
      : (Date.parse(checkOutIso) - Date.parse(checkInIso)) / 1000;
    if (!Number.isFinite(seconds)) continue;
    const minutes = Math.floor((seconds - rules.regularWorkHours * 3600) / 60) - reserved;
    if (!(minutes > 0)) continue;
    sessions.push({ attendanceDate, minutes, id: String(row.id), checkIn: checkInIso });
    contributingRecords.push({
      id: String(row.id),
      attendanceDate,
      checkIn: checkInIso,
      checkOut: checkOutIso,
      seconds,
      reserved
    });
    totalMinutes += minutes;
  }
  const requestedDays = rules.wfhBonusEnabled ? Math.min(Math.floor(totalMinutes / minutesPerDay), available) : 0;
  let remaining = requestedDays * minutesPerDay;
  const allocations = [];
  for (const session of sessions) {
    if (!remaining) break;
    const minutes = Math.min(session.minutes, remaining);
    allocations.push({ ...session, minutes });
    remaining -= minutes;
  }
  const preview = {
    overtimeFrom: from, overtimeThrough: safeToday, targetMonth: safeToday.slice(0, 7),
    minutesPerDay, totalMinutes, requestedDays,
    sessions: sessions.map(({ attendanceDate, minutes }) => ({ attendanceDate, minutes }))
  };
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({
    studentId,
    userId,
    preview,
    rules,
    holidays: getHolidayRules(settings),
    used: safeUsed,
    pending: safePending,
    contributingRecords,
    allocations: allocations.map(({ id, attendanceDate, checkIn, minutes }) => ({
      id,
      attendanceDate,
      checkIn: normalizeTimestamp(checkIn),
      minutes
    }))
  })).digest("hex");
  return { preview, allocations, fingerprint };
}

function sign(fingerprint, expires) {
  return crypto.createHmac("sha256", getSigningKey())
    .update(`wfh-history:v1:${expires}:${fingerprint}`).digest("hex");
}

function issuePreview(history, now = Date.now()) {
  const expires = now + TOKEN_TTL_MS;
  const previewToken = history.preview.requestedDays
    ? `${expires}.${sign(history.fingerprint, expires)}` : null;
  return { ...history.preview, previewToken };
}

function verifyPreview(history, token, now = Date.now()) {
  if (!history.preview.requestedDays) {
    return { ok: false, reason: "NO_ELIGIBLE_DAYS" };
  }
  const normalizedToken = typeof token === "string" ? token.trim() : "";
  if (!/^\d{13}\.[a-f0-9]{64}$/.test(normalizedToken)) {
    return { ok: false, reason: "MALFORMED_TOKEN" };
  }
  const [expires, mac] = normalizedToken.split(".");
  const expiresAt = Number(expires);
  if (!(expiresAt > now)) {
    return { ok: false, reason: "EXPIRED_TOKEN", expiresAt, now };
  }
  const expected = sign(history.fingerprint, expires);
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) {
    return { ok: false, reason: "FINGERPRINT_MISMATCH", expiresAt, now };
  }
  return { ok: true, reason: null, expiresAt, now };
}

function matchesPreview(history, token, now = Date.now()) {
  return verifyPreview(history, token, now).ok;
}

async function insertAllocations(client, requestId, allocations) {
  if (!Array.isArray(allocations) || allocations.length === 0) return;
  const payload = allocations.map((item) => ({
    id: String(item.id),
    attendanceDate: String(item.attendanceDate),
    checkIn: toValidIsoTimestamp(item.checkIn) || item.checkIn,
    minutes: Math.trunc(Number(item.minutes))
  }));
  await client.query(`
    INSERT INTO wfh_overtime_allocations (request_id, attendance_record_id, attendance_date, check_in_at, minutes)
    SELECT $1, id, "attendanceDate", "checkIn", minutes
    FROM jsonb_to_recordset($2::jsonb) AS a(id text, "attendanceDate" date, "checkIn" timestamptz, minutes int)
  `, [requestId, JSON.stringify(payload)]);
}

module.exports = {
  TOKEN_TTL_MS,
  validStart,
  readHistory,
  computeHistory,
  issuePreview,
  verifyPreview,
  matchesPreview,
  insertAllocations
};
