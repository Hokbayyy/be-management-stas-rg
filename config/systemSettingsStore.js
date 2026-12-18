const { query } = require("../db/pool");
const { normalizeHolidays } = require("../utils/holidays");
const {
  DEFAULT_GPS_MAX_ACCURACY_ALLOWANCE_METERS,
  DEFAULT_GPS_MAX_ACCURACY_METERS,
  DEFAULT_GPS_RADIUS_METERS,
  DEFAULT_GPS_SAMPLE_COUNT,
  DEFAULT_GPS_TIMEOUT_MS,
  parseGpsNumber
} = require("../utils/gpsValidation");

const DEFAULT_SETTINGS = {
  umum: {
    appName: "STAS-RG MS",
    universityName: "Telkom University",
    academicYear: "2025/2026",
    semester: "Genap",
    logoDataUrl: null
  },
  gps: {
    latitude: -6.973185,
    longitude: 107.632543,
    radius: DEFAULT_GPS_RADIUS_METERS,
    maxAccuracyMeters: DEFAULT_GPS_MAX_ACCURACY_METERS,
    maxAccuracyAllowanceMeters: DEFAULT_GPS_MAX_ACCURACY_ALLOWANCE_METERS,
    sampleCount: DEFAULT_GPS_SAMPLE_COUNT,
    timeoutMs: DEFAULT_GPS_TIMEOUT_MS
  },
  cuti: {
    maxSemesterDays: 3,
    maxMonthDays: 2,
    minAttendancePct: 80,
    period: "Genap 2025/2026"
  },
  notif: {
    events: [
      { id: "logbook_reminder", label: "Pengingat Logbook Harian", enabled: true },
      { id: "cuti_request", label: "Pengajuan Cuti Masuk", enabled: true },
      { id: "surat_request", label: "Permintaan Surat Masuk", enabled: true },
      { id: "milestone_update", label: "Update Milestone Riset", enabled: false },
      { id: "low_attendance", label: "Kehadiran Rendah (< 75%)", enabled: true },
      { id: "logbook_missing", label: "Logbook Tidak Diisi 3+ Hari", enabled: true }
    ],
    reminder: {
      firstTime: "09:00",
      secondTime: "15:00",
      deadlineTime: "23:59",
      toleranceDays: 1
    }
  },
  attendanceRules: {
    risetMinWeeklyHours: 4,
    risetTargetWeeklyHours: 6,
    magangDailyHours: 9,
    magangMinCheckoutHours: 8,
    magangWorkDays: "5",
    earlyCheckoutWarning: true,
    autoCheckoutEnabled: true,
    autoCheckoutTime: "22:00",
    excludeHolidaysFromWorkdays: true,
    allowHolidayOptionalCheckIn: true,
    wfhBonusEnabled: true,
    wfhBonusMinOvertimeHours: 3,
    wfhBonusMinHolidayHours: 4,
    wfhBonusMaxMonthlyDays: 3,
    wfhBonusClaimWindowDays: 3,
    holidays: []
  },
  accessLocks: {
    enabled: true
  }
};

let settings = { ...DEFAULT_SETTINGS };
let initialized = false;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalize(patch) {
  return isPlainObject(patch) ? patch : {};
}

function mergeSettings(current, patch) {
  const base = normalize(current);
  const source = normalize(patch);
  const currentAttendanceRules = {
    ...DEFAULT_SETTINGS.attendanceRules,
    ...normalize(base.attendanceRules)
  };
  const sourceAttendanceRules = normalize(source.attendanceRules);
  const currentAccessLocks = {
    ...DEFAULT_SETTINGS.accessLocks,
    ...normalize(base.accessLocks)
  };
  const sourceAccessLocks = normalize(source.accessLocks);
  const sourceHolidays =
    Array.isArray(sourceAttendanceRules.holidays) && sourceAttendanceRules.holidays.length > 0
      ? sourceAttendanceRules.holidays
      : Array.isArray(source.holidays)
        ? source.holidays
        : Array.isArray(sourceAttendanceRules.holidays)
          ? sourceAttendanceRules.holidays
          : null;
  const holidays = Array.isArray(sourceHolidays)
    ? normalizeHolidays(sourceHolidays)
    : normalizeHolidays(currentAttendanceRules.holidays);

  const mergedGps = { ...DEFAULT_SETTINGS.gps, ...normalize(base.gps) };
  for (const [key, value] of Object.entries(normalize(source.gps))) {
    const numeric = parseGpsNumber(value);
    if (numeric != null) {
      mergedGps[key] = numeric;
    }
  }

  const parsePositiveNumber = (val, fallback) => {
    if (val === undefined || val === null || val === "") return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const parseNonNegativeInt = (val, fallback, min = 0) => {
    if (val === undefined || val === null || val === "") return fallback;
    const n = Math.floor(Number(val));
    return Number.isFinite(n) && n >= min ? n : fallback;
  };

  const mergedAttendanceRules = {
    ...currentAttendanceRules,
    ...sourceAttendanceRules,
    autoCheckoutEnabled:
      typeof sourceAttendanceRules.autoCheckoutEnabled === "boolean"
        ? sourceAttendanceRules.autoCheckoutEnabled
        : currentAttendanceRules.autoCheckoutEnabled !== false,
    autoCheckoutTime:
      typeof sourceAttendanceRules.autoCheckoutTime === "string" &&
      /^\d{2}:\d{2}$/.test(sourceAttendanceRules.autoCheckoutTime.trim())
        ? sourceAttendanceRules.autoCheckoutTime.trim()
        : currentAttendanceRules.autoCheckoutTime || DEFAULT_SETTINGS.attendanceRules.autoCheckoutTime,
    allowHolidayOptionalCheckIn:
      typeof sourceAttendanceRules.allowHolidayOptionalCheckIn === "boolean"
        ? sourceAttendanceRules.allowHolidayOptionalCheckIn
        : currentAttendanceRules.allowHolidayOptionalCheckIn !== false,
    wfhBonusEnabled:
      typeof sourceAttendanceRules.wfhBonusEnabled === "boolean"
        ? sourceAttendanceRules.wfhBonusEnabled
        : currentAttendanceRules.wfhBonusEnabled !== false,
    wfhBonusMinOvertimeHours: parsePositiveNumber(
      sourceAttendanceRules.wfhBonusMinOvertimeHours,
      parsePositiveNumber(
        currentAttendanceRules.wfhBonusMinOvertimeHours,
        DEFAULT_SETTINGS.attendanceRules.wfhBonusMinOvertimeHours
      )
    ),
    wfhBonusMinHolidayHours: parsePositiveNumber(
      sourceAttendanceRules.wfhBonusMinHolidayHours,
      parsePositiveNumber(
        currentAttendanceRules.wfhBonusMinHolidayHours,
        DEFAULT_SETTINGS.attendanceRules.wfhBonusMinHolidayHours
      )
    ),
    wfhBonusMaxMonthlyDays: parseNonNegativeInt(
      sourceAttendanceRules.wfhBonusMaxMonthlyDays,
      parseNonNegativeInt(
        currentAttendanceRules.wfhBonusMaxMonthlyDays,
        DEFAULT_SETTINGS.attendanceRules.wfhBonusMaxMonthlyDays,
        0
      ),
      0
    ),
    wfhBonusClaimWindowDays: parseNonNegativeInt(
      sourceAttendanceRules.wfhBonusClaimWindowDays,
      parseNonNegativeInt(
        currentAttendanceRules.wfhBonusClaimWindowDays,
        DEFAULT_SETTINGS.attendanceRules.wfhBonusClaimWindowDays,
        1
      ),
      1
    ),
    holidays
  };

  const mergedAccessLocks = {
    ...currentAccessLocks,
    ...sourceAccessLocks,
    enabled:
      typeof sourceAccessLocks.enabled === "boolean"
        ? sourceAccessLocks.enabled
        : currentAccessLocks.enabled !== false
  };

  return {
    ...base,
    ...source,
    holidays,
    umum: { ...DEFAULT_SETTINGS.umum, ...normalize(base.umum), ...normalize(source.umum) },
    gps: mergedGps,
    cuti: { ...DEFAULT_SETTINGS.cuti, ...normalize(base.cuti), ...normalize(source.cuti) },
    notif: {
      ...DEFAULT_SETTINGS.notif,
      ...normalize(base.notif),
      ...normalize(source.notif),
      reminder: {
        ...DEFAULT_SETTINGS.notif.reminder,
        ...normalize(base.notif?.reminder),
        ...normalize(source.notif?.reminder)
      },
      events: Array.isArray(source?.notif?.events)
        ? source.notif.events
        : Array.isArray(base?.notif?.events)
          ? base.notif.events
          : DEFAULT_SETTINGS.notif.events
    },
    attendanceRules: mergedAttendanceRules,
    accessLocks: mergedAccessLocks
  };
}

async function ensureTable() {
  await query(
    `
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
    `
  );
}

async function loadSettings() {
  if (initialized) return settings;

  await ensureTable();
  const result = await query(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'system' LIMIT 1"
  );

  if (result.rowCount === 0) {
    settings = { ...DEFAULT_SETTINGS };
    await query(
      `
      INSERT INTO app_settings (setting_key, setting_value)
      VALUES ('system', $1::jsonb)
      ON CONFLICT (setting_key) DO NOTHING
      `,
      [JSON.stringify(settings)]
    );
  } else {
    settings = mergeSettings(DEFAULT_SETTINGS, result.rows[0].setting_value);
  }

  initialized = true;
  return settings;
}

function getSettings() {
  return settings;
}

async function getSettingsAsync(executor = null) {
  if (executor) {
    // Quota checks need the current rules, held through commit when inside a transaction.
    const { rows } = await executor.query(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'system' FOR SHARE"
    );
    return mergeSettings(DEFAULT_SETTINGS, rows[0]?.setting_value || {});
  }
  return loadSettings();
}

async function updateSettings(patch) {
  const current = await loadSettings();
  settings = mergeSettings(current, patch);

  await query(
    `
    INSERT INTO app_settings (setting_key, setting_value, updated_at)
    VALUES ('system', $1::jsonb, NOW())
    ON CONFLICT (setting_key)
    DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()
    `,
    [JSON.stringify(settings)]
  );

  return settings;
}

function resetSettingsCache() {
  settings = { ...DEFAULT_SETTINGS };
  initialized = false;
}

module.exports = {
  getSettings,
  getSettingsAsync,
  DEFAULT_SETTINGS,
  mergeSettings,
  resetSettingsCache,
  updateSettings
};
