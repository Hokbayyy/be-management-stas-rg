const crypto = require("node:crypto");
const { jwtSecret } = require("../config/env");
const { findNonWorkingDayForDate, getHolidayRules } = require("./holidays");
const { isSystemAutoCheckout, isWorkStatus, getWfhBonusRules } = require("./wfhQuotaBonus");

const signingKey = jwtSecret || crypto.randomBytes(32);
const TOKEN_TTL_MS = 15 * 60 * 1000;

function normalizeTimestamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : String(value);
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
           extract(epoch FROM ar.check_out_at - ar.check_in_at) AS seconds,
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
  return result.rows;
}

function computeHistory({ studentId, userId, from, today, settings, records, used, pending }) {
  const rules = getWfhBonusRules(settings);
  // Convert fractional settings to an integer threshold without rounding worked time up.
  const minutesPerDay = Math.max(1, Math.ceil(rules.wfhBonusMinOvertimeHours * 60));
  const available = Math.max(0, rules.wfhBonusMaxMonthlyDays - used - pending);
  const sessions = [];
  const contributingRecords = [];
  let totalMinutes = 0;
  for (const row of records) {
    const attendanceDate = row.attendance_date_text;
    if (!isWorkStatus(row.status) || isSystemAutoCheckout(row) || !row.check_in_at || !row.check_out_at ||
        findNonWorkingDayForDate(settings, attendanceDate)) continue;
    const reserved = Number(row.reserved || 0);
    const seconds = Number(row.seconds);
    const minutes = Math.floor((seconds - rules.regularWorkHours * 3600) / 60) - reserved;
    if (!(minutes > 0)) continue;
    sessions.push({ attendanceDate, minutes, id: row.id, checkIn: row.check_in_at });
    contributingRecords.push({
      id: row.id,
      attendanceDate,
      checkIn: normalizeTimestamp(row.check_in_at),
      checkOut: normalizeTimestamp(row.check_out_at),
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
    overtimeFrom: from, overtimeThrough: today, targetMonth: today.slice(0, 7),
    minutesPerDay, totalMinutes, requestedDays,
    sessions: sessions.map(({ attendanceDate, minutes }) => ({ attendanceDate, minutes }))
  };
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({
    studentId,
    userId,
    preview,
    rules,
    holidays: getHolidayRules(settings),
    used,
    pending,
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
  return crypto.createHmac("sha256", signingKey)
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
  await client.query(`
    INSERT INTO wfh_overtime_allocations (request_id, attendance_record_id, attendance_date, check_in_at, minutes)
    SELECT $1, id, "attendanceDate", "checkIn", minutes
    FROM jsonb_to_recordset($2::jsonb) AS a(id text, "attendanceDate" date, "checkIn" timestamptz, minutes int)
  `, [requestId, JSON.stringify(allocations)]);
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
