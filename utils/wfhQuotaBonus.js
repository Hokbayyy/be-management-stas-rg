const { query } = require("../db/pool");
const { findNonWorkingDayForDate } = require("./holidays");
const { getJakartaDateIso, normalizeToIsoDate } = require("./attendanceHistory");

const URGENCY_CATEGORIES = [
  "Kejar Deadline",
  "Pengujian Alat / Lab",
  "Perbaikan Kendala Mendesak",
  "Persiapan Demo / Presentasi",
  "Lainnya"
];

const DEFAULT_WFH_BONUS_RULES = {
  allowHolidayOptionalCheckIn: true,
  wfhBonusEnabled: true,
  wfhBonusMinOvertimeHours: 3,
  wfhBonusMinHolidayHours: 4,
  wfhBonusMaxMonthlyDays: 3,
  wfhBonusClaimWindowDays: 3
};

const historySchema = require("node:fs").readFileSync(
  require.resolve("../db/migrations/049_wfh_overtime_history.sql"), "utf8"
);

let ensureTablePromise = null;

async function ensureWfhQuotaRequestsTable(clientOrPool = null) {
  const run = clientOrPool && typeof clientOrPool.query === "function"
    ? (sql, params) => clientOrPool.query(sql, params)
    : query;

  const createAll = async () => {
    await run(`
      CREATE TABLE IF NOT EXISTS wfh_quota_requests (
        id TEXT PRIMARY KEY,
        student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
        attendance_record_id TEXT REFERENCES attendance_records(id) ON DELETE CASCADE,
        claim_type TEXT NOT NULL,
        attendance_date DATE,
        target_month VARCHAR(7) NOT NULL,
        requested_days INTEGER NOT NULL DEFAULT 1 CHECK (requested_days >= 1),
        total_work_hours NUMERIC(5,2) NOT NULL,
        overtime_hours NUMERIC(5,2) NOT NULL DEFAULT 0,
        project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
        project_name TEXT NOT NULL,
        urgency_category TEXT NOT NULL,
        work_summary TEXT NOT NULL,
        deliverable_output TEXT NOT NULL,
        blockers_next_steps TEXT,
        supporting_link TEXT,
        evidence_url TEXT NOT NULL,
        evidence_name TEXT NOT NULL,
        evidence_mime_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'Menunggu' CHECK (status IN ('Menunggu', 'Disetujui', 'Ditolak')),
        reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        reviewed_at TIMESTAMPTZ,
        review_note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await run(`
      ALTER TABLE wfh_quota_requests
        ADD COLUMN IF NOT EXISTS attendance_record_id TEXT REFERENCES attendance_records(id) ON DELETE CASCADE,
        ADD COLUMN IF NOT EXISTS claim_type TEXT,
        ADD COLUMN IF NOT EXISTS attendance_date DATE,
        ADD COLUMN IF NOT EXISTS target_month VARCHAR(7),
        ADD COLUMN IF NOT EXISTS requested_days INTEGER NOT NULL DEFAULT 1 CHECK (requested_days >= 1),
        ADD COLUMN IF NOT EXISTS total_work_hours NUMERIC(5,2),
        ADD COLUMN IF NOT EXISTS overtime_hours NUMERIC(5,2) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES research_projects(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS project_name TEXT,
        ADD COLUMN IF NOT EXISTS urgency_category TEXT,
        ADD COLUMN IF NOT EXISTS work_summary TEXT,
        ADD COLUMN IF NOT EXISTS deliverable_output TEXT,
        ADD COLUMN IF NOT EXISTS blockers_next_steps TEXT,
        ADD COLUMN IF NOT EXISTS supporting_link TEXT,
        ADD COLUMN IF NOT EXISTS evidence_url TEXT,
        ADD COLUMN IF NOT EXISTS evidence_name TEXT,
        ADD COLUMN IF NOT EXISTS evidence_mime_type TEXT
    `);

    await run(historySchema);

    if (!clientOrPool) {
      for (const legacyCol of ["requested_additional_days", "alasan"]) {
        try {
          await run(`ALTER TABLE wfh_quota_requests ALTER COLUMN ${legacyCol} DROP NOT NULL`);
        } catch (err) {
          if (err?.code && err.code !== "42703") {
            throw err;
          }
        }
      }
    }

    await run(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_wfh_quota_requests_active_session
        ON wfh_quota_requests (student_id, attendance_record_id)
        WHERE status IN ('Menunggu', 'Disetujui') AND attendance_record_id IS NOT NULL
    `);

    await run(`
      CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_student_month_status
        ON wfh_quota_requests (student_id, target_month, status)
    `);

    await run(`
      CREATE INDEX IF NOT EXISTS idx_wfh_quota_requests_status_created
        ON wfh_quota_requests (status, created_at DESC)
    `);
  };

  if (clientOrPool) {
    return createAll();
  }

  if (!ensureTablePromise) {
    ensureTablePromise = createAll().catch((err) => {
      ensureTablePromise = null;
      throw err;
    });
  }

  return ensureTablePromise;
}

function roundHours(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function getWfhBonusRules(settings) {
  const ar = settings?.attendanceRules || {};
  const positiveNum = (val, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const nonNegInt = (val, fallback, min = 0) => {
    if (val === undefined || val === null || val === "") return fallback;
    const n = Math.floor(Number(val));
    return Number.isFinite(n) && n >= min ? n : fallback;
  };

  const regularWorkHours =
    Number(ar.magangMinCheckoutHours) > 0
      ? Number(ar.magangMinCheckoutHours)
      : Number(ar.magangDailyHours) > 0
        ? Number(ar.magangDailyHours)
        : 8;

  return {
    allowHolidayOptionalCheckIn: ar.allowHolidayOptionalCheckIn !== false,
    wfhBonusEnabled: ar.wfhBonusEnabled !== false,
    wfhBonusMinOvertimeHours: positiveNum(
      ar.wfhBonusMinOvertimeHours,
      DEFAULT_WFH_BONUS_RULES.wfhBonusMinOvertimeHours
    ),
    wfhBonusMinHolidayHours: positiveNum(
      ar.wfhBonusMinHolidayHours,
      DEFAULT_WFH_BONUS_RULES.wfhBonusMinHolidayHours
    ),
    wfhBonusMaxMonthlyDays: nonNegInt(
      ar.wfhBonusMaxMonthlyDays,
      DEFAULT_WFH_BONUS_RULES.wfhBonusMaxMonthlyDays,
      0
    ),
    wfhBonusClaimWindowDays: nonNegInt(
      ar.wfhBonusClaimWindowDays,
      DEFAULT_WFH_BONUS_RULES.wfhBonusClaimWindowDays,
      1
    ),
    regularWorkHours
  };
}

function diffIsoDays(laterIso, earlierIso) {
  const [y1, m1, d1] = String(laterIso || "").slice(0, 10).split("-").map(Number);
  const [y2, m2, d2] = String(earlierIso || "").slice(0, 10).split("-").map(Number);
  if (!y1 || !m1 || !d1 || !y2 || !m2 || !d2) return Number.NaN;
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((t1 - t2) / (24 * 60 * 60 * 1000));
}

function addIsoDays(isoDate, days) {
  const [year, month, day] = String(isoDate || "").slice(0, 10).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(
    date.getUTCDate()
  ).padStart(2, "0")}`;
}

function computeSessionWorkMetrics({ checkInAt, checkOutAt, isHoliday, regularWorkHours }) {
  if (!checkInAt || !checkOutAt) {
    return { totalWorkHours: 0, overtimeHours: 0 };
  }
  const startMs = new Date(checkInAt).getTime();
  const endMs = new Date(checkOutAt).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return { totalWorkHours: 0, overtimeHours: 0 };
  }

  const totalWorkHours = roundHours((endMs - startMs) / (1000 * 60 * 60));
  const overtimeHours = isHoliday
    ? 0
    : roundHours(Math.max(0, totalWorkHours - Number(regularWorkHours || 8)));

  return { totalWorkHours, overtimeHours };
}

function isSystemAutoCheckout(record) {
  return (
    Boolean(record?.auto_checkout) ||
    String(record?.checkout_source || "").trim().toUpperCase() === "SYSTEM_AUTO"
  );
}

function isWorkStatus(status) {
  return ["Hadir", "WFH", "Tugas Luar"].includes(status);
}

function evaluateSessionEligibility({
  record,
  settings,
  todayIso = getJakartaDateIso(),
  existingRequestStatus = null
}) {
  const rules = getWfhBonusRules(settings);
  const attendanceDate = normalizeToIsoDate(record.attendance_date_text || record.attendance_date);
  const targetMonth = String(todayIso).slice(0, 7);
  const isHoliday = Boolean(findNonWorkingDayForDate(settings, attendanceDate));
  const claimType = isHoliday ? "holiday" : "overtime";
  const autoCheckout = isSystemAutoCheckout(record);
  const alreadyClaimed =
    existingRequestStatus === "Menunggu" || existingRequestStatus === "Disetujui";
  const { totalWorkHours, overtimeHours } = computeSessionWorkMetrics({
    checkInAt: record.check_in_at,
    checkOutAt: record.check_out_at,
    isHoliday,
    regularWorkHours: rules.regularWorkHours
  });

  const daysAgo = diffIsoDays(todayIso, attendanceDate);
  let eligible = true;
  let ineligibleReason = null;
  let ineligibleCode = null;

  const fail = (code, reason) => {
    eligible = false;
    ineligibleCode = code;
    ineligibleReason = reason;
  };

  if (!rules.wfhBonusEnabled) {
    fail("WFH_BONUS_DISABLED", "Fitur pengajuan tambahan kuota WFH sedang dinonaktifkan.");
  } else if (alreadyClaimed) {
    fail(
      "ALREADY_CLAIMED",
      existingRequestStatus === "Disetujui"
        ? "Sesi absensi ini sudah disetujui untuk tambahan kuota WFH."
        : "Sesi absensi ini sudah memiliki pengajuan yang sedang menunggu persetujuan."
    );
  } else if (!attendanceDate || attendanceDate.slice(0, 7) !== targetMonth) {
    fail("OUTSIDE_CURRENT_MONTH", "Hanya sesi absensi pada bulan berjalan (WIB) yang dapat diajukan.");
  } else if (!Number.isFinite(daysAgo) || daysAgo < 0 || daysAgo > rules.wfhBonusClaimWindowDays) {
    fail(
      "CLAIM_WINDOW_EXPIRED",
      `Batas waktu klaim maksimal ${rules.wfhBonusClaimWindowDays} hari dari tanggal absensi.`
    );
  } else if (record.status && !isWorkStatus(record.status)) {
    fail("INVALID_ATTENDANCE_STATUS", `Status absensi '${record.status}' tidak memenuhi syarat klaim.`);
  } else if (!record.check_in_at || !record.check_out_at) {
    fail("INCOMPLETE_SESSION", "Sesi absensi harus memiliki check-in dan check-out lengkap.");
  } else if (autoCheckout) {
    fail(
      "AUTO_CHECKOUT_NOT_ELIGIBLE",
      "Sesi dengan auto-checkout sistem tidak memenuhi syarat klaim tambahan WFH."
    );
  } else if (isHoliday && totalWorkHours < rules.wfhBonusMinHolidayHours) {
    fail(
      "HOLIDAY_HOURS_INSUFFICIENT",
      `Durasi hadir hari libur minimal ${rules.wfhBonusMinHolidayHours} jam (tercatat ${totalWorkHours} jam).`
    );
  } else if (!isHoliday && overtimeHours < rules.wfhBonusMinOvertimeHours) {
    fail(
      "OVERTIME_HOURS_INSUFFICIENT",
      `Durasi lembur minimal ${rules.wfhBonusMinOvertimeHours} jam di atas jam kerja reguler ${rules.regularWorkHours} jam (tercatat lembur ${overtimeHours} jam).`
    );
  }

  return {
    attendanceRecordId: record.id,
    attendanceDate,
    targetMonth,
    claimType,
    isHoliday,
    totalWorkHours,
    overtimeHours,
    autoCheckout,
    checkoutSource: record.checkout_source || null,
    alreadyClaimed,
    existingRequestStatus: existingRequestStatus || null,
    eligible,
    ineligibleReason,
    ineligibleCode
  };
}

async function getApprovedWfhBonusMap(studentIds, targetMonth = getJakartaDateIso().slice(0, 7), executor = query) {
  const ids = Array.from(new Set((studentIds || []).map((id) => String(id || "").trim()).filter(Boolean)));
  const bonusMap = new Map();
  if (ids.length === 0) return bonusMap;

  const run = typeof executor === "function" ? executor : (sql, params) => executor.query(sql, params);
  await ensureWfhQuotaRequestsTable(typeof executor === "function" ? null : executor);

  const result = await run(
    `
    SELECT student_id, COALESCE(SUM(requested_days), 0)::int AS bonus_days
    FROM wfh_quota_requests
    WHERE student_id = ANY($1::text[])
      AND target_month = $2
      AND status = 'Disetujui'
    GROUP BY student_id
    `,
    [ids, String(targetMonth).slice(0, 7)]
  );

  for (const row of result.rows || []) {
    bonusMap.set(row.student_id, Number(row.bonus_days || 0));
  }

  return bonusMap;
}

async function getApprovedWfhBonusForStudent(
  studentId,
  targetMonth = getJakartaDateIso().slice(0, 7),
  executor = query
) {
  if (!studentId) return 0;
  const map = await getApprovedWfhBonusMap([studentId], targetMonth, executor);
  return Number(map.get(studentId) || 0);
}

function buildWfhQuotaSummary({ baseWfhQuota = 0, bonusWfhQuota = 0, wfhUsed = 0 } = {}) {
  const base = Math.max(0, Number(baseWfhQuota || 0));
  const bonus = Math.max(0, Number(bonusWfhQuota || 0));
  const used = Math.max(0, Number(wfhUsed || 0));
  const effective = base + bonus;
  const remaining = Math.max(0, effective - used);

  return {
    baseWfhQuota: base,
    bonusWfhQuota: bonus,
    effectiveWfhQuota: effective,
    wfhQuota: effective,
    wfhUsed: used,
    wfhRemaining: remaining
  };
}

module.exports = {
  DEFAULT_WFH_BONUS_RULES,
  URGENCY_CATEGORIES,
  addIsoDays,
  buildWfhQuotaSummary,
  computeSessionWorkMetrics,
  diffIsoDays,
  ensureWfhQuotaRequestsTable,
  evaluateSessionEligibility,
  getApprovedWfhBonusForStudent,
  getApprovedWfhBonusMap,
  getWfhBonusRules,
  isSystemAutoCheckout,
  isWorkStatus,
  roundHours
};
