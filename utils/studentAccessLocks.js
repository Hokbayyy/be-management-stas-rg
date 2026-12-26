const { query } = require("../db/pool");
const { getSettingsAsync } = require("../config/systemSettingsStore");
const { getJakartaDateIso } = require("./attendanceHistory");
const { findNonWorkingDayForDate, getHolidayRules, normalizeHolidayDate } = require("./holidays");
const { resolveStudentRecord } = require("./studentResolver");
const {
  getEffectivePicketHolidayByDate,
  listEffectivePicketHolidays
} = require("./effectivePicketHolidays");

const ACCESS_LOCK_REASON_ATTENDANCE_ABSENT = "ATTENDANCE_ABSENT";
const ACCESS_LOCK_REASON_WORK_HOURS_UNDER_8 = "WORK_HOURS_UNDER_8";
const ACCESS_LOCK_REASON_CHECKOUT_MISSING_22 = "CHECKOUT_MISSING_22";
const ACCESS_LOCK_REASON_WFH_CHECKIN_MISSING = "WFH_CHECKIN_MISSING";
const ACCESS_LOCK_REASON_RISET_WEEKLY_HOURS_UNDER_TARGET = "RISET_WEEKLY_HOURS_UNDER_TARGET";
const ACCESS_LOCK_REASON_RESEARCH_WEEKLY_LOW_HOURS = "RESEARCH_WEEKLY_LOW_HOURS";
const ACCESS_LOCK_REASON_PICKET_SUBMISSION_INVALID = "PICKET_SUBMISSION_INVALID";
const ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING = "PICKET_SUBMISSION_MISSING";
const ACCESS_LOCK_REASON_SURVEY_UNFULFILLED = "SURVEY_UNFULFILLED";

const ACCESS_LOCK_REASON_DETAILS = {
  [ACCESS_LOCK_REASON_ATTENDANCE_ABSENT]: {
    label: "Belum Ada Informasi Absensi",
    message: "Akses dikunci karena belum ada informasi absensi setelah pukul 10.00 WIB."
  },
  [ACCESS_LOCK_REASON_WORK_HOURS_UNDER_8]: {
    label: "Jam Kerja Magang Kurang dari 8 Jam",
    message: "Akses dikunci karena durasi kerja Magang hari ini kurang dari 8 jam."
  },
  [ACCESS_LOCK_REASON_CHECKOUT_MISSING_22]: {
    label: "Belum Checkout Sampai 22.00 WIB",
    message: "Akses dikunci karena tercatat belum checkout sampai pukul 22.00 WIB."
  },
  [ACCESS_LOCK_REASON_WFH_CHECKIN_MISSING]: {
    label: "WFH Belum Check-in",
    message: "Akses dikunci karena WFH sudah disetujui tetapi belum melakukan check-in."
  },
  [ACCESS_LOCK_REASON_RISET_WEEKLY_HOURS_UNDER_TARGET]: {
    label: "Jam Kerja Riset Mingguan Tidak Terpenuhi",
    message: "Akses dikunci karena jam kerja Riset mingguan belum memenuhi target."
  },
  [ACCESS_LOCK_REASON_RESEARCH_WEEKLY_LOW_HOURS]: {
    label: "Jam Mingguan Riset Tidak Terpenuhi",
    message: "Akses dikunci karena jam kerja riset mingguan belum memenuhi target."
  },
  [ACCESS_LOCK_REASON_PICKET_SUBMISSION_INVALID]: {
    label: "Piket Tidak Sesuai",
    message: "Anda telah melakukan kegiatan piket yang tidak sesuai dengan tugas anda, mohon hubungi admin untuk melepas block."
  },
  [ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING]: {
    label: "Belum Melakukan Piket",
    message: "Akses dikunci karena Anda belum melakukan piket atau belum mengirim bukti piket dari jadwal sebelumnya."
  },
  [ACCESS_LOCK_REASON_SURVEY_UNFULFILLED]: {
    label: "Belum Mengisi Survey Evaluasi Lab",
    message: "Akses dikunci karena Anda belum mengisi survey evaluasi kenyamanan dan fasilitas lab yang telah melewati batas waktu (deadline). Silakan isi survey untuk membuka akses."
  }
};

let ensureTablePromise = null;
let ensureAttendanceLockColumnsPromise = null;

const ACCESS_LOCK_TIMEZONE = "Asia/Jakarta";
const AUTO_CHECKOUT_REASON_22 = "AUTO_CHECKOUT_22_00";

function normalizeStudentType(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeCutoffTime(value, fallback = "22:00") {
  const normalized = String(value || "").trim();
  return /^\d{2}:\d{2}$/.test(normalized) ? normalized : fallback;
}

function getJakartaDateTimeParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: ACCESS_LOCK_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    hourCycle: "h23"
  });

  const parts = formatter.formatToParts(date).reduce((acc, item) => {
    acc[item.type] = item.value;
    return acc;
  }, {});

  const hour = parts.hour === "24" ? "00" : parts.hour;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${hour}:${parts.minute}`
  };
}

async function ensureAttendanceAutoCheckoutLockColumns() {
  if (!ensureAttendanceLockColumnsPromise) {
    ensureAttendanceLockColumnsPromise = (async () => {
      try {
        await query(`
          ALTER TABLE attendance_records
          ADD COLUMN IF NOT EXISTS check_out_accuracy_meters DOUBLE PRECISION,
          ADD COLUMN IF NOT EXISTS checkout_source TEXT,
          ADD COLUMN IF NOT EXISTS auto_checkout BOOLEAN NOT NULL DEFAULT FALSE,
          ADD COLUMN IF NOT EXISTS auto_checkout_reason TEXT
        `);
      } catch (err) {
        ensureAttendanceLockColumnsPromise = null;
        if (err.code === "ECONNREFUSED" || err.code === "ENOTFOUND" || err.code === "42P01") {
          return;
        }
        throw err;
      }
    })();
  }
  await ensureAttendanceLockColumnsPromise;
}

async function ensureStudentAccessLockTable() {
  if (!ensureTablePromise) {
    ensureTablePromise = (async () => {
      try {
        await query(`
        CREATE TABLE IF NOT EXISTS student_access_locks (
          id TEXT PRIMARY KEY,
          student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
          lock_date DATE NOT NULL,
          reason TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('LOCKED', 'UNLOCKED')),
          locked BOOLEAN NOT NULL DEFAULT TRUE,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          unlocked_at TIMESTAMPTZ,
          unlocked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE(student_id, lock_date, reason)
        )
      `);
      await query(`
        CREATE INDEX IF NOT EXISTS idx_student_access_locks_active
        ON student_access_locks(student_id, active, lock_date DESC)
      `);

      // Auto-unlock invalid daily attendance absent locks erroneously created for Riset students
      // (Riset students have weekly hour targets, not daily morning check-in requirements,
      // but once checked in they must still check out manually before 22:00 WIB.)
      await query(`
        UPDATE student_access_locks sal
        SET status = 'UNLOCKED',
            locked = FALSE,
            active = FALSE,
            unlocked_at = COALESCE(sal.unlocked_at, NOW()),
            updated_at = NOW()
        FROM students s
        WHERE sal.student_id = s.id
          AND LOWER(BTRIM(COALESCE(s.tipe, ''))) = 'riset'
          AND sal.reason = 'ATTENDANCE_ABSENT'
          AND sal.active = TRUE
      `);

      // Auto-unlock invalid picket locks on days where the student was on approved WFH or approved leave
      await query(`
        UPDATE student_access_locks sal
        SET status = 'UNLOCKED',
            locked = FALSE,
            active = FALSE,
            unlocked_at = COALESCE(sal.unlocked_at, NOW()),
            updated_at = NOW()
        WHERE sal.reason IN ('PICKET_SUBMISSION_MISSING', 'PICKET_SUBMISSION_INVALID')
          AND sal.active = TRUE
          AND (
            EXISTS (
              SELECT 1 FROM attendance_records ar
              WHERE ar.student_id = sal.student_id
                AND ar.attendance_date = sal.lock_date
                AND ar.status = 'WFH'
            )
            OR EXISTS (
              SELECT 1 FROM leave_requests lr
              WHERE lr.student_id = sal.student_id
                AND sal.lock_date BETWEEN lr.periode_start AND lr.periode_end
                AND LOWER(BTRIM(lr.status)) = 'disetujui'
            )
          )
      `);

      // Auto-unlock any locks for students who are not active (Alumni, Cuti, Mengundurkan Diri, etc.)
      await query(`
        UPDATE student_access_locks sal
        SET status = 'UNLOCKED',
            locked = FALSE,
            active = FALSE,
            unlocked_at = COALESCE(sal.unlocked_at, NOW()),
            updated_at = NOW()
        FROM students s
        WHERE sal.student_id = s.id
          AND s.status <> 'Aktif'
          AND sal.active = TRUE
      `);
      } catch (err) {
        if (err.code === "ECONNREFUSED" || err.code === "ENOTFOUND") {
          ensureTablePromise = null;
          return;
        }
        throw err;
      }
    })();
  }
  await ensureTablePromise;
}

function buildLockId(studentId, date, reason) {
  return `SAL-${date}-${reason}-${studentId}`.replace(/[^a-zA-Z0-9-_]/g, "-");
}

function getLockReasonDetail(reason) {
  return ACCESS_LOCK_REASON_DETAILS[reason] || {
    label: reason || "Access Lock",
    message: "Akses website dikunci. Hubungi operator."
  };
}

function areStudentAccessLocksEnabled(settings) {
  return settings?.accessLocks?.enabled !== false;
}

function mapAccessLockRow(row) {
  if (!row) {
    return {
      id: null,
      student_id: null,
      locked: false,
      active: false,
      status: "UNLOCKED",
      studentId: null,
      student_name: null,
      studentName: null,
      student_nim: null,
      nim: null,
      student_tipe: null,
      studentType: null,
      reference_date: null,
      date: null,
      lock_reason: null,
      reason: null,
      reason_label: null,
      reasonLabel: null,
      reason_detail: null,
      reasonDetail: null,
      message: null,
      locked_at: null,
      lockedAt: null,
      unlocked_at: null,
      unlockedAt: null,
      unlocked_by: null,
      unlockedBy: null
    };
  }

  const locked = row.locked === true && row.active === true && row.status === "LOCKED";
  const reasonDetail = getLockReasonDetail(row.reason);
  return {
    id: row.id,
    student_id: row.student_id,
    studentId: row.student_id,
    student_name: row.student_name || null,
    studentName: row.student_name || null,
    studentInitials: row.student_initials || null,
    student_initials: row.student_initials || null,
    studentPhotoUrl: row.student_photo_url || null,
    student_photo_url: row.student_photo_url || null,
    student_nim: row.nim || null,
    nim: row.nim || null,
    student_tipe: row.tipe || null,
    studentType: row.tipe || null,
    reference_date: row.lock_date_text || row.lock_date,
    date: row.lock_date_text || row.lock_date,
    lock_reason: row.reason,
    reason: row.reason,
    reason_label: reasonDetail.label,
    reasonLabel: reasonDetail.label,
    reason_detail: reasonDetail.message,
    reasonDetail: reasonDetail.message,
    status: row.status,
    locked,
    active: row.active === true,
    locked_at: row.locked_at,
    lockedAt: row.locked_at,
    unlocked_at: row.unlocked_at || null,
    unlockedAt: row.unlocked_at || null,
    unlocked_by: row.unlocked_by || null,
    unlockedBy: row.unlocked_by || null,
    message: locked ? reasonDetail.message : null
  };
}

function buildAccessLockErrorPayload(lock) {
  const mappedLock = mapAccessLockRow(lock);
  return {
    accessLocked: true,
    locked: true,
    active: true,
    status: "LOCKED",
    id: mappedLock.id,
    reason: mappedLock.reason,
    lock_reason: mappedLock.lock_reason,
    reasonLabel: mappedLock.reasonLabel,
    reasonDetail: mappedLock.reasonDetail,
    date: mappedLock.date,
    reference_date: mappedLock.reference_date,
    message: mappedLock.message
  };
}

async function createStudentAccessLocks({ studentIds, date, reason, reactivateUnlocked = false }) {
  await ensureStudentAccessLockTable();
  const settings = await getSettingsAsync();
  if (!areStudentAccessLocksEnabled(settings)) {
    return [];
  }
  const uniqueStudentIds = [...new Set((studentIds || []).filter(Boolean))];
  const created = [];

  for (const studentId of uniqueStudentIds) {
    const id = buildLockId(studentId, date, reason);
    const result = await query(
      `
      INSERT INTO student_access_locks (
        id, student_id, lock_date, reason, status, locked, active, locked_at
      )
      SELECT $1, $2, $3::date, $4, 'LOCKED', TRUE, TRUE, NOW()
      FROM students s
      WHERE s.id = $2
        AND s.status = 'Aktif'
        AND NOT EXISTS (
        SELECT 1
        FROM student_access_locks existing
        WHERE existing.student_id = $2
          AND existing.lock_date = $3::date
          AND existing.reason = $4
          AND existing.active = TRUE
          AND existing.locked = TRUE
          AND existing.status = 'LOCKED'
      )
      ON CONFLICT (student_id, lock_date, reason)
      DO UPDATE SET status = 'LOCKED',
                    locked = TRUE,
                    active = TRUE,
                    locked_at = NOW(),
                    unlocked_at = NULL,
                    unlocked_by = NULL,
                    updated_at = NOW()
      WHERE $5::boolean = TRUE
        AND (
          SELECT s2.status FROM students s2 WHERE s2.id = $2
        ) = 'Aktif'
        AND (
          student_access_locks.active = FALSE
          OR student_access_locks.locked = FALSE
          OR student_access_locks.status <> 'LOCKED'
        )
      RETURNING id
      `,
      [id, studentId, date, reason, reactivateUnlocked === true]
    );
    if (result.rowCount > 0) created.push(result.rows[0].id);
  }

  return created;
}

async function deactivateAllAccessLocksForStudent(studentId, unlockedBy = null) {
  if (!studentId) return [];
  await ensureStudentAccessLockTable();
  const result = await query(
    `
    UPDATE student_access_locks
    SET status = 'UNLOCKED',
        locked = FALSE,
        active = FALSE,
        unlocked_at = COALESCE(unlocked_at, NOW()),
        unlocked_by = COALESCE($2, unlocked_by),
        updated_at = NOW()
    WHERE student_id = $1
      AND active = TRUE
    RETURNING id
    `,
    [studentId, unlockedBy || null]
  );
  return result.rows.map((row) => row.id);
}

async function deactivateAttendanceAbsentLocksForDate({ date, unlockedBy = null } = {}) {
  await ensureStudentAccessLockTable();
  const normalizedDate = normalizeHolidayDate(date);
  if (!normalizedDate) return [];

  const result = await query(
    `
    UPDATE student_access_locks
    SET status = 'UNLOCKED',
        locked = FALSE,
        active = FALSE,
        unlocked_at = COALESCE(unlocked_at, NOW()),
        unlocked_by = COALESCE($2, unlocked_by),
        updated_at = NOW()
    WHERE lock_date = $1::date
      AND reason = $3
      AND active = TRUE
      AND locked = TRUE
      AND status = 'LOCKED'
    RETURNING id
    `,
    [normalizedDate, unlockedBy || null, ACCESS_LOCK_REASON_ATTENDANCE_ABSENT]
  );

  return result.rows.map((row) => row.id);
}

async function deactivateAttendanceAbsentLocksForConfiguredHolidays(settings = null) {
  await ensureStudentAccessLockTable();
  const activeSettings = settings || await getSettingsAsync();
  const rules = getHolidayRules(activeSettings);

  if (rules.excludeHolidaysFromWorkdays === false) return [];

  const holidayDates = rules.holidays
    .filter((holiday) => holiday.active !== false)
    .map((holiday) => holiday.date);

  if (holidayDates.length === 0) return [];

  const result = await query(
    `
    UPDATE student_access_locks
    SET status = 'UNLOCKED',
        locked = FALSE,
        active = FALSE,
        unlocked_at = COALESCE(unlocked_at, NOW()),
        updated_at = NOW()
    WHERE lock_date = ANY($1::date[])
      AND reason = $2
      AND active = TRUE
      AND locked = TRUE
      AND status = 'LOCKED'
    RETURNING id
    `,
    [holidayDates, ACCESS_LOCK_REASON_ATTENDANCE_ABSENT]
  );

  return result.rows.map((row) => row.id);
}

async function createAttendanceAbsentLocks({ studentIds, date }) {
  const settings = await getSettingsAsync();
  const normalizedDate = normalizeHolidayDate(date);
  const holiday = normalizedDate ? findNonWorkingDayForDate(settings, normalizedDate) : null;

  if (holiday) {
    await deactivateAttendanceAbsentLocksForDate({ date: normalizedDate });
    return [];
  }

  return createStudentAccessLocks({
    studentIds,
    date: normalizedDate || date,
    reason: ACCESS_LOCK_REASON_ATTENDANCE_ABSENT
  });
}

async function createWorkHoursUnder8Locks({ studentIds, date }) {
  const settings = await getSettingsAsync();
  const normalizedDate = normalizeHolidayDate(date);
  const holiday = normalizedDate ? findNonWorkingDayForDate(settings, normalizedDate) : null;

  if (holiday) {
    return [];
  }

  return createStudentAccessLocks({
    studentIds,
    date: normalizedDate || date,
    reason: ACCESS_LOCK_REASON_WORK_HOURS_UNDER_8
  });
}

async function createCheckoutMissing22Locks({ studentIds, date }) {
  const settings = await getSettingsAsync();
  const normalizedDate = normalizeHolidayDate(date);
  const holiday = normalizedDate ? findNonWorkingDayForDate(settings, normalizedDate) : null;

  if (holiday) {
    return [];
  }

  return createStudentAccessLocks({
    studentIds,
    date: normalizedDate || date,
    reason: ACCESS_LOCK_REASON_CHECKOUT_MISSING_22
  });
}

async function createWfhCheckinMissingLocks({ studentIds, date }) {
  return createStudentAccessLocks({
    studentIds,
    date,
    reason: ACCESS_LOCK_REASON_WFH_CHECKIN_MISSING
  });
}

async function createRisetWeeklyHoursUnderTargetLocks({ studentIds, date }) {
  return createStudentAccessLocks({
    studentIds,
    date,
    reason: ACCESS_LOCK_REASON_RISET_WEEKLY_HOURS_UNDER_TARGET
  });
}

async function createPicketSubmissionInvalidLocks({ studentIds, date }) {
  const holiday = await getEffectivePicketHolidayByDate(date);
  if (holiday) {
    await deactivatePicketLocksCoveredByEffectiveHolidays();
    return [];
  }
  return createStudentAccessLocks({
    studentIds,
    date,
    reason: ACCESS_LOCK_REASON_PICKET_SUBMISSION_INVALID
  });
}

async function createPicketSubmissionMissingLocks({ studentIds, date, reactivateUnlocked = false }) {
  const holiday = await getEffectivePicketHolidayByDate(date);
  if (holiday) {
    await deactivatePicketLocksCoveredByEffectiveHolidays();
    return [];
  }
  return createStudentAccessLocks({
    studentIds,
    date,
    reason: ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING,
    reactivateUnlocked
  });
}

async function deactivateAccessLocksForStudentDateReason({
  studentId,
  date,
  reason,
  unlockedBy = null
} = {}) {
  await ensureStudentAccessLockTable();
  const normalizedDate = normalizeHolidayDate(date);
  const normalizedStudentId = String(studentId || "").trim();
  const normalizedReason = String(reason || "").trim();

  if (!normalizedStudentId || !normalizedDate || !normalizedReason) return [];

  const result = await query(
    `
    UPDATE student_access_locks
    SET status = 'UNLOCKED',
        locked = FALSE,
        active = FALSE,
        unlocked_at = COALESCE(unlocked_at, NOW()),
        unlocked_by = COALESCE($4, unlocked_by),
        updated_at = NOW()
    WHERE student_id = $1
      AND lock_date = $2::date
      AND reason = $3
      AND active = TRUE
      AND locked = TRUE
      AND status = 'LOCKED'
    RETURNING id
    `,
    [normalizedStudentId, normalizedDate, normalizedReason, unlockedBy || null]
  );

  return result.rows.map((row) => row.id);
}

async function deactivatePicketLocksCoveredByApprovedStudentLeave(studentId = null) {
  await ensureStudentAccessLockTable();
  const normalizedStudentId = String(studentId || "").trim() || null;
  const result = await query(
    `
    UPDATE student_access_locks sal
    SET status = 'UNLOCKED',
        locked = FALSE,
        active = FALSE,
        unlocked_at = COALESCE(sal.unlocked_at, NOW()),
        updated_at = NOW()
    WHERE ($1::text IS NULL OR sal.student_id = $1)
      AND sal.reason IN ($2, $3)
      AND sal.active = TRUE
      AND sal.locked = TRUE
      AND sal.status = 'LOCKED'
      AND (
        EXISTS (
          SELECT 1
          FROM leave_requests lr
          WHERE lr.student_id = sal.student_id
            AND sal.lock_date BETWEEN lr.periode_start AND lr.periode_end
            AND LOWER(BTRIM(lr.status)) = LOWER('Disetujui')
        )
        OR EXISTS (
          SELECT 1
          FROM attendance_records ar
          WHERE ar.student_id = sal.student_id
            AND ar.attendance_date = sal.lock_date
            AND ar.status = 'WFH'
        )
      )
    RETURNING sal.id
    `,
    [
      normalizedStudentId,
      ACCESS_LOCK_REASON_PICKET_SUBMISSION_INVALID,
      ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING
    ]
  );
  return result.rows.map((row) => row.id);
}

async function deactivatePicketLocksCoveredByEffectiveHolidays({ settings = null, studentId = null } = {}) {
  await ensureStudentAccessLockTable();
  const holidays = await listEffectivePicketHolidays({ settings });
  const holidayDates = holidays.map((holiday) => holiday.date);
  if (holidayDates.length === 0) return [];
  const normalizedStudentId = String(studentId || "").trim() || null;
  const result = await query(
    `
    UPDATE student_access_locks
    SET status = 'UNLOCKED',
        locked = FALSE,
        active = FALSE,
        unlocked_at = COALESCE(unlocked_at, NOW()),
        updated_at = NOW()
    WHERE ($1::text IS NULL OR student_id = $1)
      AND lock_date = ANY($2::date[])
      AND reason IN ($3, $4)
      AND active = TRUE
      AND locked = TRUE
      AND status = 'LOCKED'
    RETURNING id
    `,
    [
      normalizedStudentId,
      holidayDates,
      ACCESS_LOCK_REASON_PICKET_SUBMISSION_INVALID,
      ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING
    ]
  );
  return result.rows.map((row) => row.id);
}

async function createOverduePicketSubmissionMissingLocksForStudent(studentId, referenceDate = getJakartaDateIso()) {
  await ensureStudentAccessLockTable();
  const normalizedReferenceDate = normalizeHolidayDate(referenceDate) || getJakartaDateIso();
  const tableCheck = await query(
    `
    SELECT
      to_regclass('public.picket_schedules') AS picket_schedules,
      to_regclass('public.picket_submissions') AS picket_submissions,
      to_regclass('public.picket_leave_requests') AS picket_leave_requests,
      to_regclass('public.picket_holidays') AS picket_holidays
    `
  );
  const tables = tableCheck.rows[0] || {};
  if (!tables.picket_schedules || !tables.picket_submissions || !tables.picket_leave_requests) {
    return [];
  }
  const effectiveHolidays = await listEffectivePicketHolidays({ endDate: normalizedReferenceDate });
  const effectiveHolidayDates = effectiveHolidays.map((holiday) => holiday.date);

  const result = await query(
    `
    SELECT DISTINCT TO_CHAR(psch.schedule_date, 'YYYY-MM-DD') AS schedule_date_text
    FROM picket_schedules psch
    JOIN students s ON s.id = psch.student_id
    JOIN users u ON u.id = s.user_id
    WHERE psch.student_id = $1
      AND s.status = 'Aktif'
      AND s.tipe IN ('Magang', 'Riset')
      AND u.is_active = TRUE
      AND psch.schedule_date < $2::date
      AND psch.status <> 'Selesai'
      AND NOT (psch.schedule_date = ANY($4::date[]))
      AND NOT EXISTS (
        SELECT 1
        FROM picket_submissions psub
        WHERE psub.schedule_id = psch.id
           OR (
             psub.student_id = psch.student_id
             AND psub.date = psch.schedule_date
           )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM picket_leave_requests plr
        WHERE plr.schedule_id = psch.id
          AND LOWER(BTRIM(plr.status)) = LOWER('Disetujui')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM leave_requests lr
        WHERE lr.student_id = psch.student_id
          AND psch.schedule_date BETWEEN lr.periode_start AND lr.periode_end
          AND LOWER(BTRIM(lr.status)) = LOWER('Disetujui')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM attendance_records ar
        WHERE ar.student_id = psch.student_id
          AND ar.attendance_date = psch.schedule_date
          AND ar.status = 'WFH'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM student_access_locks sal
        WHERE sal.student_id = psch.student_id
          AND sal.lock_date = psch.schedule_date
          AND sal.reason = $3
          AND sal.active = TRUE
          AND sal.locked = TRUE
          AND sal.status = 'LOCKED'
      )
    ORDER BY schedule_date_text ASC
    `,
    [
      studentId,
      normalizedReferenceDate,
      ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING,
      effectiveHolidayDates
    ]
  );

  const createdIds = [];
  for (const row of result.rows) {
    const ids = await createPicketSubmissionMissingLocks({
      studentIds: [studentId],
      date: row.schedule_date_text
    });
    createdIds.push(...ids);
  }
  return createdIds;
}

async function getPicketSubmissionLockDebugSnapshot({ studentId, date = null } = {}) {
  await ensureStudentAccessLockTable();
  const normalizedStudentId = String(studentId || "").trim();
  const normalizedDate = normalizeHolidayDate(date);
  if (!normalizedStudentId) return null;

  const scheduleParams = [normalizedStudentId];
  const scheduleDateClause = normalizedDate ? "AND schedule_date = $2::date" : "";
  if (normalizedDate) scheduleParams.push(normalizedDate);
  const schedules = await query(
    `
    SELECT id, TO_CHAR(schedule_date, 'YYYY-MM-DD') AS schedule_date, student_id
    FROM picket_schedules
    WHERE student_id = $1
      ${scheduleDateClause}
    ORDER BY schedule_date DESC, id ASC
    LIMIT 50
    `,
    scheduleParams
  );

  const submissionParams = [normalizedStudentId];
  const submissionDateClause = normalizedDate ? "AND date = $2::date" : "";
  if (normalizedDate) submissionParams.push(normalizedDate);
  const submissions = await query(
    `
    SELECT id, schedule_id, assignment_id, student_id, TO_CHAR(date, 'YYYY-MM-DD') AS date, status
    FROM picket_submissions
    WHERE student_id = $1
      ${submissionDateClause}
    ORDER BY date DESC, submitted_at DESC
    LIMIT 50
    `,
    submissionParams
  );

  const lockParams = [
    normalizedStudentId,
    ACCESS_LOCK_REASON_PICKET_SUBMISSION_INVALID,
    ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING
  ];
  const lockDateClause = normalizedDate ? "AND lock_date = $4::date" : "";
  if (normalizedDate) lockParams.push(normalizedDate);
  const locks = await query(
    `
    SELECT reason, TO_CHAR(lock_date, 'YYYY-MM-DD') AS lock_date, active, locked, status
    FROM student_access_locks
    WHERE student_id = $1
      AND reason IN ($2, $3)
      ${lockDateClause}
    ORDER BY lock_date DESC, reason ASC
    LIMIT 50
    `,
    lockParams
  );

  return {
    studentId: normalizedStudentId,
    date: normalizedDate || null,
    picket_schedules: schedules.rows,
    picket_submissions: submissions.rows,
    student_access_locks: locks.rows
  };
}

async function createOverdueCheckoutMissing22LocksForStudent(studentId, now = new Date()) {
  if (!studentId) return [];
  await ensureStudentAccessLockTable();

  const settings = await getSettingsAsync();
  if (!areStudentAccessLocksEnabled(settings)) {
    return [];
  }

  const tableCheck = await query(
    `
    SELECT
      to_regclass('public.attendance_records') AS attendance_records,
      to_regclass('public.leave_requests') AS leave_requests
    `
  );
  const tables = tableCheck.rows[0] || {};
  if (!tables.attendance_records) {
    return [];
  }

  await ensureAttendanceAutoCheckoutLockColumns();

  const attendanceRules = settings?.attendanceRules || {};
  const autoCheckoutEnabled = attendanceRules.autoCheckoutEnabled !== false;
  const cutoffTime = normalizeCutoffTime(attendanceRules.autoCheckoutTime, "22:00");
  const nowParts = getJakartaDateTimeParts(now);

  const leaveExemptionClause = tables.leave_requests
    ? `
      AND (
        ar.status IN ('WFH', 'Tugas Luar')
        OR NOT EXISTS (
          SELECT 1
          FROM leave_requests lr
          WHERE lr.student_id = ar.student_id
            AND LOWER(BTRIM(lr.status)) = 'disetujui'
            AND LOWER(BTRIM(COALESCE(lr.jenis_pengajuan, 'cuti'))) NOT IN ('wfh', 'tugas_luar')
            AND ar.attendance_date BETWEEN lr.periode_start AND lr.periode_end
        )
      )
    `
    : "";

  const overdueResult = await query(
    `
    SELECT ar.id,
           ar.student_id,
           TO_CHAR(ar.attendance_date, 'YYYY-MM-DD') AS attendance_date_text,
           ar.status,
           ar.check_in_at,
           ar.check_out_at
    FROM attendance_records ar
    JOIN students s ON s.id = ar.student_id
    JOIN users u ON u.id = s.user_id
    WHERE ar.student_id = $1
      AND s.status = 'Aktif'
      AND u.is_active = TRUE
      AND ar.status IN ('Hadir', 'WFH', 'Tugas Luar')
      AND ar.check_in_at IS NOT NULL
      AND (
        ar.attendance_date < $2::date
        OR (
          ar.attendance_date = $2::date
          AND $3::text >= $4::text
          AND ar.check_in_at <= (($2::date + $4::time) AT TIME ZONE 'Asia/Jakarta')
        )
      )
      AND (
        ar.check_out_at IS NULL
        OR ar.auto_checkout = TRUE
        OR ar.checkout_source = 'SYSTEM_AUTO'
        OR ar.auto_checkout_reason = $5
      )
      ${leaveExemptionClause}
      AND NOT EXISTS (
        SELECT 1
        FROM student_access_locks sal
        WHERE sal.student_id = ar.student_id
          AND sal.lock_date = ar.attendance_date
          AND sal.reason = $6
      )
    ORDER BY ar.attendance_date ASC
    `,
    [
      studentId,
      nowParts.date,
      nowParts.time,
      cutoffTime,
      AUTO_CHECKOUT_REASON_22,
      ACCESS_LOCK_REASON_CHECKOUT_MISSING_22
    ]
  );

  const createdIds = [];
  for (const row of overdueResult.rows) {
    const attendanceDate = row.attendance_date_text;
    if (!attendanceDate || findNonWorkingDayForDate(settings, attendanceDate)) {
      continue;
    }

    if (autoCheckoutEnabled && !row.check_out_at) {
      await query(
        `
        UPDATE attendance_records
        SET check_out_at = GREATEST(check_in_at, ($2::date + $3::time) AT TIME ZONE 'Asia/Jakarta'),
            check_out_lat = NULL,
            check_out_lng = NULL,
            check_out_accuracy_meters = NULL,
            checkout_source = 'SYSTEM_AUTO',
            auto_checkout = TRUE,
            auto_checkout_reason = $4,
            updated_at = NOW()
        WHERE id = $1
          AND check_out_at IS NULL
        `,
        [row.id, attendanceDate, cutoffTime, AUTO_CHECKOUT_REASON_22]
      );
    }

    const ids = await createCheckoutMissing22Locks({
      studentIds: [studentId],
      date: attendanceDate
    });
    createdIds.push(...ids);
  }

  return createdIds;
}

async function getActiveLockForStudent(studentIdOrUserId, { respectGlobalSetting = true, now = new Date() } = {}) {
  await ensureStudentAccessLockTable();
  const student = await resolveStudentRecord(studentIdOrUserId);
  if (!student) return null;

  // Mahasiswa yang sudah tidak aktif (mengundurkan diri, alumni, dll.)
  // tidak perlu kena access lock apapun — mereka tidak perlu absen lagi.
  if (student.status && String(student.status).trim() !== "Aktif") return null;

  const settings = await getSettingsAsync();
  if (respectGlobalSetting && !areStudentAccessLocksEnabled(settings)) {
    return null;
  }

  await Promise.all([
    deactivatePicketLocksCoveredByApprovedStudentLeave(student.id),
    deactivatePicketLocksCoveredByEffectiveHolidays({ studentId: student.id })
  ]);
  await Promise.all([
    createOverduePicketSubmissionMissingLocksForStudent(student.id),
    createOverdueCheckoutMissing22LocksForStudent(student.id, now)
  ]);

  const result = await query(
    `
    SELECT sal.id, sal.student_id, TO_CHAR(sal.lock_date, 'YYYY-MM-DD') AS lock_date_text,
           sal.reason, sal.status, sal.locked, sal.active, sal.locked_at,
           sal.unlocked_at, sal.unlocked_by,
           u.name AS student_name, u.initials AS student_initials, u.photo_url AS student_photo_url, s.nim, s.tipe
    FROM student_access_locks sal
    JOIN students s ON s.id = sal.student_id
    JOIN users u ON u.id = s.user_id
    WHERE sal.student_id = $1
      AND sal.active = TRUE
      AND sal.locked = TRUE
      AND sal.status = 'LOCKED'
      AND NOT (sal.reason = $2 AND LOWER(BTRIM(COALESCE(s.tipe, ''))) = 'riset')
    ORDER BY sal.lock_date DESC, sal.locked_at DESC
    `,
    [student.id, ACCESS_LOCK_REASON_ATTENDANCE_ABSENT]
  );

  for (const row of result.rows) {
    if (
      row.reason === ACCESS_LOCK_REASON_ATTENDANCE_ABSENT &&
      findNonWorkingDayForDate(settings, row.lock_date_text || row.lock_date)
    ) {
      await deactivateAttendanceAbsentLocksForDate({ date: row.lock_date_text || row.lock_date });
      continue;
    }

    return row;
  }

  return null;
}

async function listAccessLocks({ status = null, search = null } = {}) {
  await ensureStudentAccessLockTable();
  await Promise.all([
    deactivateAttendanceAbsentLocksForConfiguredHolidays(),
    deactivatePicketLocksCoveredByApprovedStudentLeave(),
    deactivatePicketLocksCoveredByEffectiveHolidays()
  ]);
  const activeOnly = String(status || "").toLowerCase() === "active";
  const searchValue = String(search || "").trim();
  const params = [activeOnly, ACCESS_LOCK_REASON_ATTENDANCE_ABSENT];
  const searchClause = searchValue
    ? (() => {
        params.push(`%${searchValue}%`);
        return `
          AND (
            u.name ILIKE $${params.length}
            OR s.nim ILIKE $${params.length}
            OR u.email ILIKE $${params.length}
            OR s.tipe ILIKE $${params.length}
            OR sal.reason ILIKE $${params.length}
          )
        `;
      })()
    : "";
  const result = await query(
    `
    WITH ranked_locks AS (
      SELECT DISTINCT ON (sal.student_id)
             sal.id, sal.student_id, TO_CHAR(sal.lock_date, 'YYYY-MM-DD') AS lock_date_text,
             sal.reason, sal.status, sal.locked, sal.active, sal.locked_at,
             sal.unlocked_at, sal.unlocked_by,
             u.name AS student_name, u.initials AS student_initials, u.photo_url AS student_photo_url, s.nim, s.tipe
      FROM student_access_locks sal
      JOIN students s ON s.id = sal.student_id
      JOIN users u ON u.id = s.user_id
      WHERE ($1::boolean = FALSE OR (sal.active = TRUE AND sal.locked = TRUE AND sal.status = 'LOCKED' AND s.status = 'Aktif'))
        AND NOT (sal.reason = $2 AND LOWER(BTRIM(COALESCE(s.tipe, ''))) = 'riset' AND sal.active = TRUE AND sal.locked = TRUE AND sal.status = 'LOCKED')
        ${searchClause}
      ORDER BY sal.student_id, sal.lock_date DESC, sal.locked_at DESC
    )
    SELECT *
    FROM ranked_locks
    ORDER BY lock_date_text DESC, locked_at DESC
    LIMIT 500
    `,
    params
  );

  return result.rows.map(mapAccessLockRow);
}

async function unlockAccessLock({ id, unlockedBy }) {
  await ensureStudentAccessLockTable();
  const lockResult = await query(
    `
    SELECT id, student_id
    FROM student_access_locks
    WHERE id = $1
    LIMIT 1
    `,
    [id]
  );

  if (lockResult.rowCount === 0) return null;

  const lock = lockResult.rows[0];
  const result = await query(
    `
    UPDATE student_access_locks
    SET status = 'UNLOCKED',
        locked = FALSE,
        active = FALSE,
        unlocked_at = COALESCE(unlocked_at, NOW()),
        unlocked_by = COALESCE($2, unlocked_by),
        updated_at = NOW()
    WHERE student_id = $1
      AND active = TRUE
      AND locked = TRUE
      AND status = 'LOCKED'
    RETURNING id, student_id
    `,
    [lock.student_id, unlockedBy || null]
  );

  return {
    id: lock.id,
    student_id: lock.student_id,
    studentId: lock.student_id,
    status: 'UNLOCKED',
    locked: false,
    active: false,
    unlockedCount: result.rowCount,
    unlockedIds: result.rows.map((row) => row.id)
  };
}

async function studentAccessLockMiddleware(req, res, next) {
  if (String(req.authUser?.role || "").trim().toLowerCase() !== "mahasiswa") {
    return next();
  }

  const path = String(req.path || "").toLowerCase().replace(/\/+$/, "") || "/";
  const method = String(req.method || "GET").toUpperCase();
  const isProfileFinishStas =
    path === "/api/profile/finish-stas" || path === "/api/v1/profile/finish-stas";
  const allowed =
    !isProfileFinishStas && (
    path === "/api/auth" ||
    path.startsWith("/api/auth/") ||
    path === "/api/v1/auth" ||
    path.startsWith("/api/v1/auth/") ||
    path === "/api/health" ||
    path.startsWith("/api/health/") ||
    path === "/api/v1/health" ||
    path.startsWith("/api/v1/health/") ||
    path === "/api/profile" ||
    path.startsWith("/api/profile/") ||
    path === "/api/v1/profile" ||
    path.startsWith("/api/v1/profile/") ||
    path === "/api/user-ui-state" ||
    path.startsWith("/api/user-ui-state/") ||
    path === "/api/v1/user-ui-state" ||
    path.startsWith("/api/v1/user-ui-state/") ||
    path === "/api/internal/events" ||
    path.startsWith("/api/internal/events/") ||
    path === "/api/v1/internal/events" ||
    path.startsWith("/api/v1/internal/events/") ||
    path === "/api/participant/events" ||
    path.startsWith("/api/participant/events/") ||
    path === "/api/v1/participant/events" ||
    path.startsWith("/api/v1/participant/events/") ||
    path.startsWith("/api/certificates/verify/") ||
    path.startsWith("/api/v1/certificates/verify/") ||
    path === "/api/support/tickets" ||
    path === "/api/v1/support/tickets" ||
    path === "/api/docs/event-portal" ||
    path.startsWith("/api/docs/event-portal/") ||
    path === "/api/v1/docs/event-portal" ||
    path.startsWith("/api/v1/docs/event-portal/") ||
    (method === "GET" && (path === "/api/picket/managers/me" || path === "/api/v1/picket/managers/me")) ||
    (method === "GET" && (path === "/api/picket/students" || path === "/api/v1/picket/students")) ||
    (method === "GET" && (path === "/api/picket/student-days" || path === "/api/v1/picket/student-days")) ||
    (method === "GET" && (path === "/api/picket/today" || path === "/api/v1/picket/today")) ||
    (method === "GET" && (path === "/api/picket/history" || path === "/api/v1/picket/history")) ||
    (method === "POST" && (path === "/api/picket/submissions" || path === "/api/v1/picket/submissions")) ||
    (method === "GET" && (path === "/api/student-access-locks/me" || path === "/api/v1/student-access-locks/me")) ||
    (method === "GET" && path.startsWith("/uploads/")));

  if (allowed) return next();

  try {
    const lock = await getActiveLockForStudent(req.authUser.id);
    if (!lock) return next();

    return res.status(423).json(buildAccessLockErrorPayload(lock));
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  ACCESS_LOCK_REASON_ATTENDANCE_ABSENT,
  ACCESS_LOCK_REASON_CHECKOUT_MISSING_22,
  ACCESS_LOCK_REASON_WFH_CHECKIN_MISSING,
  ACCESS_LOCK_REASON_DETAILS,
  ACCESS_LOCK_REASON_PICKET_SUBMISSION_INVALID,
  ACCESS_LOCK_REASON_PICKET_SUBMISSION_MISSING,
  ACCESS_LOCK_REASON_SURVEY_UNFULFILLED,
  ACCESS_LOCK_REASON_RISET_WEEKLY_HOURS_UNDER_TARGET,
  ACCESS_LOCK_REASON_RESEARCH_WEEKLY_LOW_HOURS,
  ACCESS_LOCK_REASON_WORK_HOURS_UNDER_8,
  areStudentAccessLocksEnabled,
  buildAccessLockErrorPayload,
  createCheckoutMissing22Locks,
  createWfhCheckinMissingLocks,
  createAttendanceAbsentLocks,
  deactivateAccessLocksForStudentDateReason,
  deactivatePicketLocksCoveredByEffectiveHolidays,
  deactivatePicketLocksCoveredByApprovedStudentLeave,
  getPicketSubmissionLockDebugSnapshot,
  createOverdueCheckoutMissing22LocksForStudent,
  createOverduePicketSubmissionMissingLocksForStudent,
  createPicketSubmissionInvalidLocks,
  createPicketSubmissionMissingLocks,
  createRisetWeeklyHoursUnderTargetLocks,
  createStudentAccessLocks,
  createWorkHoursUnder8Locks,
  deactivateAllAccessLocksForStudent,
  deactivateAttendanceAbsentLocksForConfiguredHolidays,
  deactivateAttendanceAbsentLocksForDate,
  ensureStudentAccessLockTable,
  getActiveLockForStudent,
  getJakartaDateTimeParts,
  getLockReasonDetail,
  listAccessLocks,
  mapAccessLockRow,
  normalizeCutoffTime,
  normalizeStudentType,
  studentAccessLockMiddleware,
  unlockAccessLock
};
