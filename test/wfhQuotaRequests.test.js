const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  DEFAULT_SETTINGS,
  mergeSettings
} = require("../config/systemSettingsStore");
const {
  addIsoDays,
  buildWfhQuotaSummary,
  computeSessionWorkMetrics,
  evaluateSessionEligibility,
  getWfhBonusRules
} = require("../utils/wfhQuotaBonus");
const { getJakartaDateIso } = require("../utils/attendanceHistory");
const {
  getLegacyPublicUploadDir,
  getPrivateUploadDir
} = require("../utils/privateUploadGuard");

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function invokeHandler(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      setHeader() {},
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        resolve(this);
        return this;
      }
    };
    try {
      handler(req, res, (err) => {
        if (err) reject(err);
        else resolve(res);
      });
    } catch (err) {
      reject(err);
    }
  });
}

function findRouteHandler(router, method, routePath) {
  const layer = router.stack.find(
    (entry) =>
      entry.route &&
      entry.route.path === routePath &&
      entry.route.methods[method.toLowerCase()]
  );
  assert.ok(layer, `Route ${method.toUpperCase()} ${routePath} not found`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function makeSettings(overrides = {}) {
  return mergeSettings(DEFAULT_SETTINGS, {
    gps: {
      latitude: -6.973185,
      longitude: 107.632543,
      radius: 150,
      maxAccuracyMeters: 200,
      maxAccuracyAllowanceMeters: 50
    },
    attendanceRules: {
      magangMinCheckoutHours: 8,
      magangDailyHours: 9,
      earlyCheckoutWarning: true,
      allowHolidayOptionalCheckIn: true,
      wfhBonusEnabled: true,
      wfhBonusMinOvertimeHours: 3,
      wfhBonusMinHolidayHours: 4,
      wfhBonusMaxMonthlyDays: 3,
      wfhBonusClaimWindowDays: 3,
      excludeHolidaysFromWorkdays: true,
      holidays: [],
      ...(overrides.attendanceRules || {})
    }
  });
}

test("systemSettingsStore defaults and merges WFH bonus & holiday rules safely", () => {
  assert.equal(DEFAULT_SETTINGS.attendanceRules.allowHolidayOptionalCheckIn, true);
  assert.equal(DEFAULT_SETTINGS.attendanceRules.wfhBonusEnabled, true);
  assert.equal(DEFAULT_SETTINGS.attendanceRules.wfhBonusMinOvertimeHours, 3);
  assert.equal(DEFAULT_SETTINGS.attendanceRules.wfhBonusMinHolidayHours, 4);
  assert.equal(DEFAULT_SETTINGS.attendanceRules.wfhBonusMaxMonthlyDays, 3);
  assert.equal(DEFAULT_SETTINGS.attendanceRules.wfhBonusClaimWindowDays, 3);

  const merged = mergeSettings(DEFAULT_SETTINGS, {
    attendanceRules: {
      allowHolidayOptionalCheckIn: false,
      wfhBonusMinOvertimeHours: -5,
      wfhBonusMinHolidayHours: 5,
      wfhBonusMaxMonthlyDays: 2,
      wfhBonusClaimWindowDays: 0
    }
  });

  assert.equal(merged.attendanceRules.allowHolidayOptionalCheckIn, false);
  assert.equal(merged.attendanceRules.wfhBonusMinOvertimeHours, 3);
  assert.equal(merged.attendanceRules.wfhBonusMinHolidayHours, 5);
  assert.equal(merged.attendanceRules.wfhBonusMaxMonthlyDays, 2);
  assert.equal(merged.attendanceRules.wfhBonusClaimWindowDays, 3);
});

test("evaluateSessionEligibility accurately distinguishes workday overtime vs holiday attendance and guardrails", () => {
  // 2026-12-07 is Monday (workday), 2026-12-06 is Sunday (weekend holiday), 2026-12-04 is Friday (custom holiday)
  const settings = makeSettings({
    attendanceRules: {
      holidays: [{ date: "2026-12-04", name: "Cuti Bersama Test", type: "custom", active: true }]
    }
  });
  const todayIso = "2026-12-07";

  // 1. Workday 10h -> 2h overtime < 3h minimum -> ineligible
  const shortOvertime = evaluateSessionEligibility({
    record: {
      id: "ATD-1",
      attendance_date_text: "2026-12-07",
      status: "Hadir",
      check_in_at: "2026-12-07T01:00:00.000Z",
      check_out_at: "2026-12-07T11:00:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    },
    settings,
    todayIso
  });
  assert.equal(shortOvertime.claimType, "overtime");
  assert.equal(shortOvertime.totalWorkHours, 10);
  assert.equal(shortOvertime.overtimeHours, 2);
  assert.equal(shortOvertime.eligible, false);
  assert.equal(shortOvertime.ineligibleCode, "OVERTIME_HOURS_INSUFFICIENT");

  // 2. Workday 11h -> 3h overtime >= 3h -> eligible
  const validOvertime = evaluateSessionEligibility({
    record: {
      id: "ATD-2",
      attendance_date_text: "2026-12-07",
      status: "Hadir",
      check_in_at: "2026-12-07T01:00:00.000Z",
      check_out_at: "2026-12-07T12:00:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    },
    settings,
    todayIso
  });
  assert.equal(validOvertime.claimType, "overtime");
  assert.equal(validOvertime.totalWorkHours, 11);
  assert.equal(validOvertime.overtimeHours, 3);
  assert.equal(validOvertime.eligible, true);
  assert.equal(validOvertime.ineligibleReason, null);

  // 3. Weekend 3.5h -> < 4h minimum -> ineligible
  const shortHoliday = evaluateSessionEligibility({
    record: {
      id: "ATD-3",
      attendance_date_text: "2026-12-06",
      status: "Hadir",
      check_in_at: "2026-12-06T02:00:00.000Z",
      check_out_at: "2026-12-06T05:30:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    },
    settings,
    todayIso
  });
  assert.equal(shortHoliday.claimType, "holiday");
  assert.equal(shortHoliday.isHoliday, true);
  assert.equal(shortHoliday.totalWorkHours, 3.5);
  assert.equal(shortHoliday.overtimeHours, 0);
  assert.equal(shortHoliday.eligible, false);
  assert.equal(shortHoliday.ineligibleCode, "HOLIDAY_HOURS_INSUFFICIENT");

  // 4. Configured Tanggal Merah 4h -> >= 4h -> eligible
  const validTanggalMerah = evaluateSessionEligibility({
    record: {
      id: "ATD-4",
      attendance_date_text: "2026-12-04",
      status: "Hadir",
      check_in_at: "2026-12-04T02:00:00.000Z",
      check_out_at: "2026-12-04T06:00:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    },
    settings,
    todayIso
  });
  assert.equal(validTanggalMerah.claimType, "holiday");
  assert.equal(validTanggalMerah.isHoliday, true);
  assert.equal(validTanggalMerah.totalWorkHours, 4);
  assert.equal(validTanggalMerah.overtimeHours, 0);
  assert.equal(validTanggalMerah.eligible, true);

  // 5. Auto-checkout rejected even with 13h duration
  const autoCheckoutSession = evaluateSessionEligibility({
    record: {
      id: "ATD-5",
      attendance_date_text: "2026-12-07",
      status: "Hadir",
      check_in_at: "2026-12-07T01:00:00.000Z",
      check_out_at: "2026-12-07T14:00:00.000Z",
      auto_checkout: true,
      checkout_source: "SYSTEM_AUTO"
    },
    settings,
    todayIso
  });
  assert.equal(autoCheckoutSession.eligible, false);
  assert.equal(autoCheckoutSession.ineligibleCode, "AUTO_CHECKOUT_NOT_ELIGIBLE");

  // 6. Claim window expired (> 3 days ago)
  const expiredWindow = evaluateSessionEligibility({
    record: {
      id: "ATD-6",
      attendance_date_text: "2026-12-03",
      status: "Hadir",
      check_in_at: "2026-12-03T01:00:00.000Z",
      check_out_at: "2026-12-03T13:00:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    },
    settings,
    todayIso
  });
  assert.equal(expiredWindow.eligible, false);
  assert.equal(expiredWindow.ineligibleCode, "CLAIM_WINDOW_EXPIRED");

  // 7. Previous month rejected even if within 3 days
  const prevMonth = evaluateSessionEligibility({
    record: {
      id: "ATD-7",
      attendance_date_text: "2026-11-30",
      status: "Hadir",
      check_in_at: "2026-11-30T01:00:00.000Z",
      check_out_at: "2026-11-30T13:00:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    },
    settings,
    todayIso: "2026-12-01"
  });
  assert.equal(prevMonth.eligible, false);
  assert.equal(prevMonth.ineligibleCode, "OUTSIDE_CURRENT_MONTH");

  // 8. Already claimed -> rejected, but Ditolak -> eligible again
  const alreadyPending = evaluateSessionEligibility({
    record: {
      id: "ATD-8",
      attendance_date_text: "2026-12-07",
      status: "Hadir",
      check_in_at: "2026-12-07T01:00:00.000Z",
      check_out_at: "2026-12-07T13:00:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    },
    settings,
    todayIso,
    existingRequestStatus: "Menunggu"
  });
  assert.equal(alreadyPending.eligible, false);
  assert.equal(alreadyPending.alreadyClaimed, true);

  const prevRejected = evaluateSessionEligibility({
    record: {
      id: "ATD-8",
      attendance_date_text: "2026-12-07",
      status: "Hadir",
      check_in_at: "2026-12-07T01:00:00.000Z",
      check_out_at: "2026-12-07T13:00:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    },
    settings,
    todayIso,
    existingRequestStatus: "Ditolak"
  });
  assert.equal(prevRejected.eligible, true);
  assert.equal(prevRejected.alreadyClaimed, false);

  // 9. Helper math sanity check
  const summary = buildWfhQuotaSummary({ baseWfhQuota: 2, bonusWfhQuota: 1, wfhUsed: 2 });
  assert.deepEqual(summary, {
    baseWfhQuota: 2,
    bonusWfhQuota: 1,
    effectiveWfhQuota: 3,
    wfhQuota: 3,
    wfhUsed: 2,
    wfhRemaining: 1
  });
  assert.deepEqual(
    computeSessionWorkMetrics({
      checkInAt: "2026-12-07T01:00:00.000Z",
      checkOutAt: "2026-12-07T12:30:00.000Z",
      isHoliday: false,
      regularWorkHours: 8
    }),
    { totalWorkHours: 11.5, overtimeHours: 3.5 }
  );
  assert.equal(getWfhBonusRules(settings).regularWorkHours, 8);
});

test("Attendance holiday check-in/check-out is optional (no early-checkout 8h warning or WORK_HOURS_UNDER_8 lock)", async () => {
  const poolPath = require.resolve("../db/pool");
  const settingsPath = require.resolve("../config/systemSettingsStore");
  const picketPath = require.resolve("../utils/picketService");
  const accessLocksPath = require.resolve("../utils/studentAccessLocks");
  const studentResolverPath = require.resolve("../utils/studentResolver");
  const notifPath = require.resolve("../utils/notificationService");
  const attendancePath = require.resolve("../routes/api/attendance");
  const wfhBonusPath = require.resolve("../utils/wfhQuotaBonus");

  const cachePaths = [
    poolPath,
    settingsPath,
    picketPath,
    accessLocksPath,
    studentResolverPath,
    notifPath,
    attendancePath,
    wfhBonusPath
  ];
  const originals = new Map(cachePaths.map((p) => [p, require.cache[p]]));

  const todayIso = getJakartaDateIso();
  let allowHolidayOptionalCheckIn = true;
  let todayAttendanceRow = null;
  let workUnder8LockCalls = 0;
  let earlyNotifCalls = 0;

  const mockQuery = async (sql, params = []) => {
    const text = String(sql);
    if (/^\s*(ALTER|CREATE)\s+/i.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM students s") && text.includes("WHERE s.id = $1 OR s.user_id = $1")) {
      return {
        rows: [{ id: "STD-MAG-1", user_id: "USR-MAG-1", nim: "12345", status: "Aktif", name: "Magang Aktif" }],
        rowCount: 1
      };
    }
    if (text.includes("SELECT status FROM students WHERE id = $1")) {
      return { rows: [{ status: "Aktif" }], rowCount: 1 };
    }
    if (text.includes("FROM students s") && text.includes("WHERE s.id = $1")) {
      return {
        rows: [{
          id: "STD-MAG-1",
          user_id: "USR-MAG-1",
          nim: "12345",
          tipe: "Magang",
          status: "Aktif",
          name: "Magang Aktif",
          jam_minggu_ini: 0,
          jam_minggu_target: 0,
          active_start_date: `${todayIso.slice(0, 7)}-01`
        }],
        rowCount: 1
      };
    }
    if (text.includes("FROM leave_requests")) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM logbook_entries")) {
      return { rows: [{ id: "LB-TODAY" }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO attendance_records")) {
      todayAttendanceRow = {
        id: params[0],
        student_id: params[1],
        attendance_date_text: todayIso,
        status: params[6],
        check_in_at: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(), // 5h ago (< 8h regular, >= 4h holiday)
        check_out_at: null,
        auto_checkout: false,
        checkout_source: null
      };
      return { rows: [todayAttendanceRow], rowCount: 1 };
    }
    if (text.includes("UPDATE attendance_records") && text.includes("checkout_source = 'USER_GPS'")) {
      todayAttendanceRow = {
        ...todayAttendanceRow,
        check_out_at: new Date().toISOString(),
        checkout_source: "USER_GPS",
        auto_checkout: false
      };
      return { rows: [todayAttendanceRow], rowCount: 1 };
    }
    if (text.includes("AS total_hours") && text.includes("FROM attendance_records")) {
      return { rows: [{ total_hours: "5.00" }], rowCount: 1 };
    }
    if (text.includes("FROM attendance_records")) {
      return { rows: todayAttendanceRow ? [todayAttendanceRow] : [], rowCount: todayAttendanceRow ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };

  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: { query: mockQuery }
  };
  require.cache[settingsPath] = {
    id: settingsPath,
    filename: settingsPath,
    loaded: true,
    exports: {
      DEFAULT_SETTINGS,
      getSettingsAsync: async () =>
        makeSettings({
          attendanceRules: {
            allowHolidayOptionalCheckIn,
            holidays: [{ date: todayIso, name: "Hari Libur Nasional Test", type: "national", active: true }]
          }
        })
    }
  };
  require.cache[picketPath] = {
    id: picketPath,
    filename: picketPath,
    loaded: true,
    exports: {
      getPicketCheckoutRequirement: async () => ({ required: false, assignment: null }),
      getPicketTodayForStudent: async () => ({ assignment: null, isHoliday: true })
    }
  };
  require.cache[accessLocksPath] = {
    id: accessLocksPath,
    filename: accessLocksPath,
    loaded: true,
    exports: {
      ...require(accessLocksPath),
      getActiveLockForStudent: async () => null,
      createWorkHoursUnder8Locks: async () => {
        workUnder8LockCalls += 1;
        return ["LOCK-1"];
      }
    }
  };
  require.cache[notifPath] = {
    id: notifPath,
    filename: notifPath,
    loaded: true,
    exports: {
      createNotification: async () => {
        earlyNotifCalls += 1;
        return { sent: true, id: "NOTIF-1" };
      },
      hasNotificationDispatch: async () => false,
      recordNotificationDispatch: async () => {}
    }
  };

  delete require.cache[studentResolverPath];
  delete require.cache[wfhBonusPath];
  delete require.cache[attendancePath];

  try {
    const attendanceRouter = require("../routes/api/attendance");
    const checkInHandler = findRouteHandler(attendanceRouter, "post", "/check-in");
    const checkOutHandler = findRouteHandler(attendanceRouter, "post", "/check-out");
    const getAttendanceHandler = findRouteHandler(attendanceRouter, "get", "/");

    // 1. Holiday check-in blocked when allowHolidayOptionalCheckIn === false
    allowHolidayOptionalCheckIn = false;
    const blockedRes = await invokeHandler(checkInHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: { latitude: -6.973185, longitude: 107.632543, accuracy: 15 }
    });
    assert.equal(blockedRes.statusCode, 409);
    assert.equal(blockedRes.body.code, "HOLIDAY_CHECKIN_BLOCKED");

    // 2. Holiday check-in allowed when allowHolidayOptionalCheckIn === true
    allowHolidayOptionalCheckIn = true;
    const checkInRes = await invokeHandler(checkInHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: { latitude: -6.973185, longitude: 107.632543, accuracy: 15 }
    });
    assert.equal(checkInRes.statusCode, 201);
    assert.equal(checkInRes.body.accepted, true);
    assert.equal(checkInRes.body.isHoliday, true);
    assert.ok(checkInRes.body.attendanceRecordId);

    // 3. Holiday check-out at 5 hours succeeds with NO earlyCheckoutWarning & NO WORK_HOURS_UNDER_8 lock
    const checkOutRes = await invokeHandler(checkOutHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: { latitude: -6.973185, longitude: 107.632543, accuracy: 15 }
    });
    assert.equal(checkOutRes.statusCode, 200);
    assert.equal(checkOutRes.body.isHoliday, true);
    assert.equal(checkOutRes.body.earlyCheckoutWarning, undefined);
    assert.equal(checkOutRes.body.accessLockCreated, undefined);
    assert.equal(checkOutRes.body.overtimeHours, 0);
    assert.ok(checkOutRes.body.durationHours >= 4.9);
    assert.equal(workUnder8LockCalls, 0);
    assert.equal(earlyNotifCalls, 0);

    // 4. GET /api/v1/attendance includes updated attendanceRules and today fields
    const getRes = await invokeHandler(getAttendanceHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      query: {}
    });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.body.attendanceRules.allowHolidayOptionalCheckIn, true);
    assert.equal(getRes.body.attendanceRules.wfhBonusEnabled, true);
    assert.equal(getRes.body.attendanceRules.wfhBonusMinOvertimeHours, 3);
    assert.equal(getRes.body.attendanceRules.wfhBonusMinHolidayHours, 4);
    assert.equal(getRes.body.attendanceRules.wfhBonusMaxMonthlyDays, 3);
    assert.equal(getRes.body.attendanceRules.wfhBonusClaimWindowDays, 3);
    assert.equal(getRes.body.today.isHoliday, true);
    assert.equal(getRes.body.today.attendanceRecordId, todayAttendanceRow.id);
    assert.ok(getRes.body.today.durationHours >= 4.9);
    assert.equal(getRes.body.today.overtimeHours, 0);
  } finally {
    for (const [p, original] of originals.entries()) {
      if (original) require.cache[p] = original;
      else delete require.cache[p];
    }
  }
});

test("WFH quota requests end-to-end route flow: eligibility, guardrails, cancel, admin approval, audit, notifications, and WFH summaries", async () => {
  const poolPath = require.resolve("../db/pool");
  const settingsPath = require.resolve("../config/systemSettingsStore");
  const notifPath = require.resolve("../utils/notificationService");
  const studentDocsPath = require.resolve("../utils/studentDocuments");
  const picketPath = require.resolve("../utils/picketService");
  const wfhBonusPath = require.resolve("../utils/wfhQuotaBonus");
  const wfhRouterPath = require.resolve("../routes/api/wfhQuotaRequests");
  const profileRouterPath = require.resolve("../routes/api/profile");
  const dashboardRouterPath = require.resolve("../routes/api/dashboard");
  const wfhSettingsUtilPath = require.resolve("../utils/wfhStudentSettings");
  const wfhSettingsRouterPath = require.resolve("../routes/api/wfhSettings");
  const leaveRouterPath = require.resolve("../routes/api/leaveRequests");
  const studentResolverPath = require.resolve("../utils/studentResolver");

  const cachePaths = [
    poolPath,
    settingsPath,
    notifPath,
    studentDocsPath,
    picketPath,
    wfhBonusPath,
    wfhRouterPath,
    profileRouterPath,
    dashboardRouterPath,
    wfhSettingsUtilPath,
    wfhSettingsRouterPath,
    leaveRouterPath,
    studentResolverPath
  ];
  const originals = new Map(cachePaths.map((p) => [p, require.cache[p]]));

  const todayIso = getJakartaDateIso();
  const currentMonth = todayIso.slice(0, 7);
  // Pick a second date inside the current month & within 3-day window (if day === 1, use same day with different records)
  const dayNum = Number(todayIso.slice(8, 10));
  const recentDateIso = dayNum >= 2 ? addIsoDays(todayIso, -1) : todayIso;
  const expiredDateIso = addIsoDays(todayIso, -5);

  // Configure recentDateIso as a custom holiday and todayIso as a workday (if todayIso happens to be weekend, we still verify claimType dynamically)
  const settings = makeSettings({
    attendanceRules: {
      wfhBonusMaxMonthlyDays: 2,
      holidays: recentDateIso !== todayIso
        ? [{ date: recentDateIso, name: "Tanggal Merah Test", type: "custom", active: true }]
        : []
    }
  });

  const students = new Map([
    ["STD-MAG-1", { id: "STD-MAG-1", user_id: "USR-MAG-1", nim: "1101", name: "Budi Magang", tipe: "Magang", status: "Aktif", wfh_quota: 2, active_start_date: `${currentMonth}-01` }],
    ["STD-MAG-2", { id: "STD-MAG-2", user_id: "USR-MAG-2", nim: "1102", name: "Siti Magang", tipe: "Magang", status: "Aktif", wfh_quota: 1, active_start_date: `${currentMonth}-01` }],
    ["STD-RIS-1", { id: "STD-RIS-1", user_id: "USR-RIS-1", nim: "2101", name: "Rina Riset", tipe: "Riset", status: "Aktif", wfh_quota: 0, active_start_date: `${currentMonth}-01` }],
    ["STD-ALU-1", { id: "STD-ALU-1", user_id: "USR-ALU-1", nim: "3101", name: "Andi Alumni", tipe: "Magang", status: "Alumni", wfh_quota: 2, active_start_date: `${currentMonth}-01` }]
  ]);

  const users = new Map([
    ["USR-OP-1", { id: "USR-OP-1", name: "Admin Lab", role: "operator", is_active: true }],
    ...Array.from(students.values()).map((s) => [s.user_id, { id: s.user_id, name: s.name, role: "mahasiswa", is_active: true }])
  ]);

  const projects = new Map([
    ["PRJ-1", { id: "PRJ-1", name: "Smart Lab AI" }]
  ]);

  // 12 hours duration works for BOTH workday overtime (4h >= 3h) AND holiday (12h >= 4h)!
  const makeSessionTimes = (iso, hours) => ({
    check_in_at: `${iso}T01:00:00.000Z`,
    check_out_at: new Date(new Date(`${iso}T01:00:00.000Z`).getTime() + hours * 3600000).toISOString()
  });

  const attendanceRecords = new Map([
    ["ATD-ELIG-1", { id: "ATD-ELIG-1", student_id: "STD-MAG-1", attendance_date_text: todayIso, status: "Hadir", ...makeSessionTimes(todayIso, 12), auto_checkout: false, checkout_source: "USER_GPS" }],
    ["ATD-ELIG-2", { id: "ATD-ELIG-2", student_id: "STD-MAG-1", attendance_date_text: recentDateIso, status: "Hadir", ...makeSessionTimes(recentDateIso, 12), auto_checkout: false, checkout_source: "USER_GPS" }],
    ["ATD-ELIG-3", { id: "ATD-ELIG-3", student_id: "STD-MAG-1", attendance_date_text: todayIso, status: "Hadir", ...makeSessionTimes(todayIso, 12.5), auto_checkout: false, checkout_source: "USER_GPS" }],
    ["ATD-AUTO", { id: "ATD-AUTO", student_id: "STD-MAG-1", attendance_date_text: todayIso, status: "Hadir", ...makeSessionTimes(todayIso, 13), auto_checkout: true, checkout_source: "SYSTEM_AUTO" }],
    ["ATD-EXPIRED", { id: "ATD-EXPIRED", student_id: "STD-MAG-1", attendance_date_text: expiredDateIso, status: "Hadir", ...makeSessionTimes(expiredDateIso, 12), auto_checkout: false, checkout_source: "USER_GPS" }]
  ]);

  const wfhRequests = [];
  const leaveRequests = [
    {
      id: "LV-WFH-USED-1",
      student_id: "STD-MAG-1",
      status: "Disetujui",
      durasi: 1,
      periode_start: todayIso,
      periode_end: todayIso,
      jenis_pengajuan: "wfh",
      counts_against_leave_quota: false,
      counts_against_wfh_quota: true
    },
    {
      id: "LV-WFH-USED-2",
      student_id: "STD-MAG-1",
      status: "Disetujui",
      durasi: 1,
      periode_start: todayIso,
      periode_end: todayIso,
      jenis_pengajuan: "wfh",
      counts_against_leave_quota: false,
      counts_against_wfh_quota: true
    }
  ];
  const auditLogs = [];
  const notifications = [];
  const createdEvidenceFiles = [];

  const findStudent = (lookup) => {
    for (const s of students.values()) {
      if (s.user_id === lookup || s.id === lookup) return s;
    }
    return null;
  };

  const mockQuery = async (sql, params = []) => {
    const text = String(sql).trim();
    if (/^(BEGIN|COMMIT|ROLLBACK|ALTER|CREATE)/i.test(text)) {
      return { rows: [], rowCount: 0 };
    }

    // Student lookup queries
    if (text.includes("FROM students s") && text.includes("WHERE s.user_id = $1 OR s.id = $1")) {
      const s = findStudent(params[0]);
      return s ? { rows: [s], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM students s") && text.includes("WHERE s.id = $1 OR s.user_id = $1")) {
      const s = findStudent(params[0]);
      return s ? { rows: [s], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM students") && text.includes("WHERE user_id = $1 OR id = $1")) {
      const s = findStudent(params[0]);
      return s ? { rows: [s], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM students") && text.includes("WHERE id = $1 FOR UPDATE")) {
      const s = findStudent(params[0]);
      return s ? { rows: [s], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("SELECT tipe, wfh_quota") && text.includes("FROM students")) {
      const s = findStudent(params[0]);
      return s ? { rows: [s], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("SELECT u.name") && text.includes("FROM students s")) {
      const s = findStudent(params[0]);
      return s ? { rows: [{ name: s.name }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    // Profile GET /:userId
    if (text.includes("FROM users u") && text.includes("LEFT JOIN students s ON s.user_id = u.id")) {
      const s = findStudent(params[0]);
      if (!s) return { rows: [], rowCount: 0 };
      const used = leaveRequests.filter(
        (lr) => lr.student_id === s.id && lr.status === "Disetujui" && lr.jenis_pengajuan === "wfh" && lr.periode_start >= params[1] && lr.periode_start <= params[2]
      ).length;
      return {
        rows: [{
          id: s.user_id,
          name: s.name,
          email: "budi@example.com",
          prodi: "IF",
          role: "mahasiswa",
          photo_url: null,
          student_id: s.id,
          nim: s.nim,
          status: s.status,
          tipe: s.tipe,
          wfh_quota: s.wfh_quota,
          wfh_used: used
        }],
        rowCount: 1
      };
    }

    // wfhStudentSettings GET
    if (text.includes('AS "baseWfhQuota"') && text.includes("FROM students s")) {
      const targetMonth = params[0];
      const rows = Array.from(students.values())
        .filter((s) => s.tipe === "Magang" && !["Alumni", "Mengundurkan Diri"].includes(s.status))
        .map((s) => {
          const bonus = wfhRequests
            .filter((r) => r.student_id === s.id && r.target_month === targetMonth && r.status === "Disetujui")
            .reduce((sum, r) => sum + r.requested_days, 0);
          const used = leaveRequests.filter(
            (lr) => lr.student_id === s.id && lr.status === "Disetujui" && lr.jenis_pengajuan === "wfh" && lr.periode_start >= params[1] && lr.periode_start <= params[2]
          ).length;
          return {
            studentId: s.id,
            nim: s.nim,
            studentName: s.name,
            baseWfhQuota: s.wfh_quota,
            bonusWfhQuota: bonus,
            wfhUsed: used
          };
        });
      return { rows, rowCount: rows.length };
    }

    // research_projects lookup
    if (text.includes("FROM research_projects WHERE id = $1")) {
      const p = projects.get(params[0]);
      return p ? { rows: [p], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM research_projects rp")) {
      return { rows: [], rowCount: 0 };
    }

    // users operator lookup
    if (text.includes("FROM users WHERE role = 'operator'")) {
      return { rows: [{ id: "USR-OP-1" }], rowCount: 1 };
    }

    // attendance_records lookups
    if (text.includes("FROM attendance_records") && text.includes("WHERE id = $1") && text.includes("AND student_id = $2")) {
      const rec = attendanceRecords.get(params[0]);
      if (rec && rec.student_id === params[1]) return { rows: [rec], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM attendance_records") && text.includes("attendance_date >= $2::date")) {
      const rows = Array.from(attendanceRecords.values()).filter(
        (r) => r.student_id === params[0] && r.attendance_date_text >= params[1] && r.attendance_date_text <= params[2]
      );
      return { rows, rowCount: rows.length };
    }
    if (text.includes("AS total_hours") && text.includes("FROM attendance_records")) {
      return { rows: [{ total_hours: "0.00" }], rowCount: 1 };
    }
    if (text.includes("FROM attendance_records")) {
      return { rows: [], rowCount: 0 };
    }

    // wfh_quota_requests queries
    if (text.includes("SELECT student_id, COALESCE(SUM(requested_days), 0)::int AS bonus_days")) {
      const ids = new Set(params[0]);
      const month = params[1];
      const byStudent = new Map();
      for (const r of wfhRequests) {
        if (ids.has(r.student_id) && r.target_month === month && r.status === "Disetujui") {
          byStudent.set(r.student_id, (byStudent.get(r.student_id) || 0) + r.requested_days);
        }
      }
      const rows = Array.from(byStudent.entries()).map(([student_id, bonus_days]) => ({ student_id, bonus_days }));
      return { rows, rowCount: rows.length };
    }
    if (text.includes("SELECT attendance_record_id, status, requested_days") && text.includes("FROM wfh_quota_requests")) {
      const rows = wfhRequests.filter((r) => r.student_id === params[0] && r.target_month === params[1]);
      return { rows, rowCount: rows.length };
    }
    if (text.includes("SELECT id, status") && text.includes("FROM wfh_quota_requests") && text.includes("attendance_record_id = $2")) {
      const rows = wfhRequests.filter(
        (r) => r.student_id === params[0] && r.attendance_record_id === params[1] && ["Menunggu", "Disetujui"].includes(r.status)
      );
      return { rows, rowCount: rows.length };
    }
    if (text.includes("COALESCE(SUM(requested_days), 0)::int AS total_days") && text.includes("FROM wfh_quota_requests")) {
      const total = wfhRequests
        .filter((r) => r.student_id === params[0] && r.target_month === params[1] && ["Menunggu", "Disetujui"].includes(r.status))
        .reduce((sum, r) => sum + r.requested_days, 0);
      return { rows: [{ total_days: total }], rowCount: 1 };
    }
    if (text.includes("COALESCE(SUM(requested_days), 0)::int AS approved_days") && text.includes("FROM wfh_quota_requests")) {
      const total = wfhRequests
        .filter((r) => r.student_id === params[0] && r.target_month === params[1] && r.status === "Disetujui")
        .reduce((sum, r) => sum + r.requested_days, 0);
      return { rows: [{ approved_days: total }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO wfh_quota_requests")) {
      const row = {
        id: params[0],
        student_id: params[1],
        attendance_record_id: params[2],
        claim_type: params[3],
        attendance_date_text: params[4],
        target_month: params[5],
        requested_days: 1,
        total_work_hours: params[6],
        overtime_hours: params[7],
        project_id: params[8],
        project_name: params[9],
        urgency_category: params[10],
        work_summary: params[11],
        deliverable_output: params[12],
        blockers_next_steps: params[13],
        supporting_link: params[14],
        evidence_url: params[15],
        evidence_name: params[16],
        evidence_mime_type: params[17],
        status: "Menunggu",
        reviewed_by: null,
        reviewed_at: null,
        review_note: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      wfhRequests.push(row);
      createdEvidenceFiles.push(row.evidence_url);
      return { rows: [row], rowCount: 1 };
    }
    if (text.includes("SELECT student_id FROM wfh_quota_requests WHERE id = $1")) {
      const row = wfhRequests.find((r) => r.id === params[0]);
      return row ? { rows: [{ student_id: row.student_id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("FOR UPDATE OF wqr")) {
      const row = wfhRequests.find((r) => r.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      const s = students.get(row.student_id);
      return {
        rows: [{
          ...row,
          student_user_id: s.user_id,
          base_wfh_quota: s.wfh_quota,
          student_name: s.name
        }],
        rowCount: 1
      };
    }
    if (text.includes("UPDATE wfh_quota_requests")) {
      const row = wfhRequests.find((r) => r.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.status = params[1];
      row.reviewed_by = params[2];
      row.reviewed_at = new Date().toISOString();
      row.review_note = params[3];
      row.updated_at = new Date().toISOString();
      return { rows: [row], rowCount: 1 };
    }
    if (text.includes("DELETE FROM wfh_quota_requests")) {
      const idx = wfhRequests.findIndex(
        (r) => r.id === params[0] && r.student_id === params[1] && r.status === "Menunggu"
      );
      if (idx === -1) return { rows: [], rowCount: 0 };
      const [removed] = wfhRequests.splice(idx, 1);
      return { rows: [{ id: removed.id }], rowCount: 1 };
    }
    if (text.includes("SELECT id, student_id, status, evidence_url") && text.includes("FROM wfh_quota_requests")) {
      const row = wfhRequests.find((r) => r.id === params[0]);
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM wfh_quota_requests wqr")) {
      const enrich = (r) => {
        const s = students.get(r.student_id) || {};
        const ar = attendanceRecords.get(r.attendance_record_id) || {};
        const reviewer = r.reviewed_by ? users.get(r.reviewed_by) : null;
        return {
          ...r,
          student_name: s.name,
          nim: s.nim,
          tipe: s.tipe,
          reviewed_by_name: reviewer?.name || null,
          check_in_at: ar.check_in_at || null,
          check_out_at: ar.check_out_at || null,
          auto_checkout: ar.auto_checkout || false,
          checkout_source: ar.checkout_source || null
        };
      };
      if (text.includes("WHERE wqr.id = $1")) {
        const row = wfhRequests.find((r) => r.id === params[0]);
        return row ? { rows: [enrich(row)], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      let filtered = [...wfhRequests];
      // Apply filters present in params dynamically by checking SQL clauses
      let pIdx = 0;
      if (text.includes("wqr.student_id = $")) {
        const sid = params[pIdx++];
        filtered = filtered.filter((r) => r.student_id === sid);
      } else if (text.includes("(wqr.student_id = $")) {
        const sid = params[pIdx++];
        filtered = filtered.filter((r) => r.student_id === sid || students.get(r.student_id)?.user_id === sid);
      }
      if (text.includes("wqr.status = $")) {
        const st = params[pIdx++];
        filtered = filtered.filter((r) => r.status === st);
      }
      if (text.includes("wqr.target_month = $")) {
        const mo = params[pIdx++];
        filtered = filtered.filter((r) => r.target_month === mo);
      }
      if (text.includes("wqr.claim_type = $")) {
        const ct = params[pIdx++];
        filtered = filtered.filter((r) => r.claim_type === ct);
      }
      return { rows: filtered.map(enrich), rowCount: filtered.length };
    }

    // audit_logs
    if (text.includes("INSERT INTO audit_logs")) {
      auditLogs.push({ id: params[0], user_id: params[1], action: params[2], detail: JSON.parse(params[4]) });
      return { rows: [], rowCount: 1 };
    }

    // leave_requests
    if (text.includes("SELECT COUNT(*)::int AS used") && text.includes("FROM leave_requests")) {
      const used = leaveRequests.filter(
        (lr) =>
          lr.student_id === params[0] &&
          lr.status === "Disetujui" &&
          lr.jenis_pengajuan === "wfh" &&
          lr.counts_against_wfh_quota !== false &&
          lr.periode_start >= params[1] &&
          lr.periode_start <= params[2] &&
          (!params[3] || lr.id !== params[3])
      ).length;
      return { rows: [{ used }], rowCount: 1 };
    }
    if (text.includes("INSERT INTO leave_requests")) {
      leaveRequests.push({
        id: params[0],
        student_id: params[1],
        periode_start: params[3],
        periode_end: params[4],
        durasi: params[5],
        jenis_pengajuan: params[6],
        counts_against_leave_quota: params[7],
        counts_against_wfh_quota: params[8],
        status: "Menunggu"
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("FROM leave_requests")) {
      const rows = leaveRequests.filter((lr) => lr.student_id === params[0]);
      return { rows, rowCount: rows.length };
    }

    return { rows: [], rowCount: 0 };
  };

  const mockPool = {
    query: mockQuery,
    connect: async () => ({
      query: mockQuery,
      release: () => {}
    })
  };

  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: { pool: mockPool, query: mockQuery }
  };
  require.cache[settingsPath] = {
    id: settingsPath,
    filename: settingsPath,
    loaded: true,
    exports: {
      DEFAULT_SETTINGS,
      getSettingsAsync: async () => settings
    }
  };
  require.cache[notifPath] = {
    id: notifPath,
    filename: notifPath,
    loaded: true,
    exports: {
      createNotification: async (payload) => {
        notifications.push(payload);
        return { sent: true, id: `NOTIF-${notifications.length}` };
      }
    }
  };
  require.cache[studentDocsPath] = {
    id: studentDocsPath,
    filename: studentDocsPath,
    loaded: true,
    exports: {
      ensureStudentDocumentsTable: async () => {},
      fetchStudentDocuments: async () => []
    }
  };
  require.cache[picketPath] = {
    id: picketPath,
    filename: picketPath,
    loaded: true,
    exports: {
      ensurePicketTables: async () => {},
      syncStudentLeaveToPicket: async () => ({ synced: false })
    }
  };

  for (const p of [
    wfhBonusPath,
    wfhRouterPath,
    profileRouterPath,
    dashboardRouterPath,
    wfhSettingsUtilPath,
    wfhSettingsRouterPath,
    leaveRouterPath,
    studentResolverPath
  ]) {
    delete require.cache[p];
  }

  try {
    const wfhRouter = require("../routes/api/wfhQuotaRequests");
    const profileRouter = require("../routes/api/profile");
    const dashboardRouter = require("../routes/api/dashboard");
    const wfhSettingsRouter = require("../routes/api/wfhSettings");
    const leaveRouter = require("../routes/api/leaveRequests");

    const eligibleHandler = findRouteHandler(wfhRouter, "get", "/eligible-sessions");
    const listHandler = findRouteHandler(wfhRouter, "get", "/");
    const createHandler = findRouteHandler(wfhRouter, "post", "/");
    const deleteHandler = findRouteHandler(wfhRouter, "delete", "/:id");
    const statusHandler = findRouteHandler(wfhRouter, "patch", "/:id/status");

    // 1. Non-Magang (Riset), Alumni, and Dosen are rejected with 403
    for (const badAuth of [
      { id: "USR-RIS-1", role: "mahasiswa" },
      { id: "USR-ALU-1", role: "mahasiswa" },
      { id: "USR-DOSEN-1", role: "dosen" }
    ]) {
      const r1 = await invokeHandler(eligibleHandler, { authUser: badAuth, query: {} });
      assert.equal(r1.statusCode, 403);
      const r2 = await invokeHandler(createHandler, { authUser: badAuth, body: {} });
      assert.equal(r2.statusCode, 403);
    }

    // 2. Eligible sessions for Magang student
    const eligRes = await invokeHandler(eligibleHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      query: {}
    });
    assert.equal(eligRes.statusCode, 200);
    assert.equal(eligRes.body.targetMonth, currentMonth);
    assert.equal(eligRes.body.maxMonthlyBonusDays, 2);
    assert.equal(eligRes.body.monthlyBonusUsed, 0);
    assert.equal(eligRes.body.monthlyBonusPending, 0);
    const eligSession1 = eligRes.body.sessions.find((s) => s.attendanceRecordId === "ATD-ELIG-1");
    assert.equal(eligSession1.eligible, true);
    const autoSession = eligRes.body.sessions.find((s) => s.attendanceRecordId === "ATD-AUTO");
    assert.equal(autoSession.eligible, false);
    assert.equal(autoSession.autoCheckout, true);

    const validBody = (attendanceRecordId) => ({
      attendanceRecordId,
      projectId: "PRJ-1",
      urgencyCategory: "Kejar Deadline",
      workSummary: "Menyelesaikan integrasi backend fitur WFH bonus",
      deliverableOutput: "Endpoint dan unit test lulus semua",
      blockersNextSteps: "Lanjut review frontend",
      supportingLink: "https://docs.example.com/report",
      evidenceDataUrl: TINY_PNG_DATA_URL,
      evidenceName: "bukti-lembur.png"
    });

    // 3. Reject autoCheckout session
    const autoPostRes = await invokeHandler(createHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: validBody("ATD-AUTO")
    });
    assert.equal(autoPostRes.statusCode, 400);
    assert.equal(autoPostRes.body.code, "AUTO_CHECKOUT_NOT_ELIGIBLE");

    // 4. Reject expired claim window session
    const expiredPostRes = await invokeHandler(createHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: validBody("ATD-EXPIRED")
    });
    assert.equal(expiredPostRes.statusCode, 400);
    assert.ok(["CLAIM_WINDOW_EXPIRED", "OUTSIDE_CURRENT_MONTH"].includes(expiredPostRes.body.code));

    // 5. Reject missing evidence or invalid urgency
    const noEvidenceRes = await invokeHandler(createHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: { ...validBody("ATD-ELIG-1"), evidenceDataUrl: "" }
    });
    assert.equal(noEvidenceRes.statusCode, 400);

    // 6. Submit valid claim #1 -> 201 + notifies operator
    const createRes1 = await invokeHandler(createHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: validBody("ATD-ELIG-1")
    });
    assert.equal(createRes1.statusCode, 201);
    const req1Id = createRes1.body.item.id;
    assert.equal(createRes1.body.item.status, "Menunggu");
    assert.equal(createRes1.body.item.projectName, "Smart Lab AI");
    assert.equal(createRes1.body.item.evidenceMimeType, "image/png");
    assert.ok(notifications.some((n) => n.recipientUserId === "USR-OP-1"));

    // 7. Duplicate claim on same session -> 409
    const dupRes = await invokeHandler(createHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: validBody("ATD-ELIG-1")
    });
    assert.equal(dupRes.statusCode, 409);
    assert.equal(dupRes.body.code, "DUPLICATE_SESSION_CLAIM");

    // 8. Submit valid claim #2 (general lab activity, no projectId) -> 201
    const createRes2 = await invokeHandler(createHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: {
        ...validBody("ATD-ELIG-2"),
        projectId: null,
        projectName: "Kegiatan Lab Umum",
        urgencyCategory: "Pengujian Alat / Lab"
      }
    });
    assert.equal(createRes2.statusCode, 201);
    const req2Id = createRes2.body.item.id;
    assert.equal(createRes2.body.item.projectName, "Kegiatan Lab Umum");

    // 9. Claim #3 exceeds monthly cap (maxMonthlyBonusDays = 2) -> 400
    const capRes = await invokeHandler(createHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: validBody("ATD-ELIG-3")
    });
    assert.equal(capRes.statusCode, 400);
    assert.equal(capRes.body.code, "MONTHLY_BONUS_CAP_REACHED");

    // 10. Non-owner cannot cancel req2 -> 403
    const otherCancelRes = await invokeHandler(deleteHandler, {
      authUser: { id: "USR-MAG-2", role: "mahasiswa" },
      params: { id: req2Id }
    });
    assert.equal(otherCancelRes.statusCode, 403);

    // 11. Owner can cancel req2 while Menunggu -> 200
    const cancelRes = await invokeHandler(deleteHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      params: { id: req2Id }
    });
    assert.equal(cancelRes.statusCode, 200);

    // 12. Before approval, student has baseWfhQuota=2, wfhUsed=2 -> WFH leave request fails (0 remaining)
    const leaveCreateHandler = findRouteHandler(leaveRouter, "post", "/");
    const leaveBeforeApprove = await invokeHandler(leaveCreateHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: {
        id: "LV-WFH-NEW-1",
        studentId: "STD-MAG-1",
        periodeStart: todayIso,
        periodeEnd: todayIso,
        jenisPengajuan: "wfh",
        alasan: "Mengerjakan dokumentasi",
        tanggalPengajuan: todayIso
      }
    });
    assert.equal(leaveBeforeApprove.statusCode, 400);
    assert.match(leaveBeforeApprove.body.message, /tidak mencukupi/i);

    // 13. Non-operator cannot approve -> 403
    const studentApproveRes = await invokeHandler(statusHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      params: { id: req1Id },
      body: { status: "Disetujui" }
    });
    assert.equal(studentApproveRes.statusCode, 403);

    // 14. Admin approves req1 -> 200, writes audit_logs, notifies student, updates bonusWfhQuota
    const approveRes = await invokeHandler(statusHandler, {
      authUser: { id: "USR-OP-1", role: "operator" },
      params: { id: req1Id },
      body: { status: "Disetujui", reviewNote: "Bukti valid" },
      ip: "127.0.0.1"
    });
    assert.equal(approveRes.statusCode, 200);
    assert.equal(approveRes.body.item.status, "Disetujui");
    assert.equal(approveRes.body.wfhSummary.baseWfhQuota, 2);
    assert.equal(approveRes.body.wfhSummary.bonusWfhQuota, 1);
    assert.equal(approveRes.body.wfhSummary.effectiveWfhQuota, 3);
    assert.equal(approveRes.body.wfhSummary.wfhUsed, 2);
    assert.equal(approveRes.body.wfhSummary.wfhRemaining, 1);
    // Base students.wfh_quota was NEVER overwritten!
    assert.equal(students.get("STD-MAG-1").wfh_quota, 2);
    assert.equal(auditLogs.length, 1);
    assert.equal(auditLogs[0].action, "Approve");
    assert.ok(notifications.some((n) => n.recipientUserId === "USR-MAG-1" && /Disetujui/.test(n.title)));

    // 15. Approved request is immutable (cannot double-approve or cancel)
    const doubleApproveRes = await invokeHandler(statusHandler, {
      authUser: { id: "USR-OP-1", role: "operator" },
      params: { id: req1Id },
      body: { status: "Disetujui" }
    });
    assert.equal(doubleApproveRes.statusCode, 409);

    const cancelApprovedRes = await invokeHandler(deleteHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      params: { id: req1Id }
    });
    assert.equal(cancelApprovedRes.statusCode, 400);

    // 16. Rejection requires reviewNote
    const createRes3 = await invokeHandler(createHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: validBody("ATD-ELIG-3")
    });
    assert.equal(createRes3.statusCode, 201);
    const req3Id = createRes3.body.item.id;

    const rejectNoNote = await invokeHandler(statusHandler, {
      authUser: { id: "USR-OP-1", role: "operator" },
      params: { id: req3Id },
      body: { status: "Ditolak", reviewNote: "   " }
    });
    assert.equal(rejectNoNote.statusCode, 400);

    const rejectWithNote = await invokeHandler(statusHandler, {
      authUser: { id: "USR-OP-1", role: "operator" },
      params: { id: req3Id },
      body: { status: "Ditolak", reviewNote: "Bukti kurang jelas" }
    });
    assert.equal(rejectWithNote.statusCode, 200);
    assert.equal(rejectWithNote.body.item.status, "Ditolak");
    assert.equal(rejectWithNote.body.item.reviewNote, "Bukti kurang jelas");
    assert.equal(auditLogs.length, 2);

    // 17. List endpoint scoping: student sees own, admin sees filtered
    const adminListRes = await invokeHandler(listHandler, {
      authUser: { id: "USR-OP-1", role: "operator" },
      query: { status: "Disetujui", month: currentMonth }
    });
    assert.equal(adminListRes.statusCode, 200);
    assert.equal(adminListRes.body.items.length, 1);
    assert.equal(adminListRes.body.items[0].id, req1Id);

    // 18. After approval: leave_requests WFH now succeeds using the +1 bonus!
    const leaveAfterApprove = await invokeHandler(leaveCreateHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      body: {
        id: "LV-WFH-NEW-1",
        studentId: "STD-MAG-1",
        periodeStart: todayIso,
        periodeEnd: todayIso,
        jenisPengajuan: "wfh",
        alasan: "Mengerjakan dokumentasi",
        tanggalPengajuan: todayIso
      }
    });
    assert.equal(leaveAfterApprove.statusCode, 201);

    // 19. Profile, Dashboard, and WFH Settings all report baseWfhQuota=2, bonusWfhQuota=1, wfhQuota=3, wfhUsed=2, wfhRemaining=1
    const profileGetHandler = findRouteHandler(profileRouter, "get", "/:userId");
    const profileRes = await invokeHandler(profileGetHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      params: { userId: "USR-MAG-1" },
      headers: {}
    });
    assert.equal(profileRes.statusCode, 200);
    assert.equal(profileRes.body.baseWfhQuota, 2);
    assert.equal(profileRes.body.manualWfhQuota, 2);
    assert.equal(profileRes.body.bonusWfhQuota, 1);
    assert.equal(profileRes.body.effectiveWfhQuota, 3);
    assert.equal(profileRes.body.wfhQuota, 3);
    assert.equal(profileRes.body.wfhUsed, 2);
    assert.equal(profileRes.body.wfhRemaining, 1);

    const dashGetHandler = findRouteHandler(dashboardRouter, "get", "/student");
    const dashRes = await invokeHandler(dashGetHandler, {
      authUser: { id: "USR-MAG-1", role: "mahasiswa" },
      query: {}
    });
    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.body.student.baseWfhQuota, 2);
    assert.equal(dashRes.body.student.manualWfhQuota, 2);
    assert.equal(dashRes.body.student.bonusWfhQuota, 1);
    assert.equal(dashRes.body.student.wfhQuota, 3);
    assert.equal(dashRes.body.student.wfhUsed, 2);
    assert.equal(dashRes.body.student.wfhRemaining, 1);
    assert.equal(dashRes.body.stats.baseWfhQuota, 2);
    assert.equal(dashRes.body.stats.bonusWfhQuota, 1);
    assert.equal(dashRes.body.stats.wfhQuota, 3);
    assert.equal(dashRes.body.stats.wfhRemaining, 1);

    const wfhSettingsGetHandler = findRouteHandler(wfhSettingsRouter, "get", "/students");
    const wfhSettingsRes = await invokeHandler(wfhSettingsGetHandler, {
      authUser: { id: "USR-OP-1", role: "operator" }
    });
    assert.equal(wfhSettingsRes.statusCode, 200);
    const budiSetting = wfhSettingsRes.body.items.find((i) => i.nim === "1101");
    assert.equal(budiSetting.baseWfhQuota, 2);
    assert.equal(budiSetting.bonusWfhQuota, 1);
    assert.equal(budiSetting.wfhQuota, 3);
    assert.equal(budiSetting.wfhUsed, 2);
    assert.equal(budiSetting.wfhRemaining, 1);
  } finally {
    for (const url of createdEvidenceFiles) {
      const fileName = path.basename(String(url || ""));
      for (const dir of [
        getPrivateUploadDir("wfh-quota-requests"),
        getLegacyPublicUploadDir("wfh-quota-requests")
      ]) {
        try {
          fs.unlinkSync(path.join(dir, fileName));
        } catch {
          // already removed on cancel
        }
      }
    }
    for (const [p, original] of originals.entries()) {
      if (original) require.cache[p] = original;
      else delete require.cache[p];
    }
  }
});

test("WFH overtime_history route flow writes evidence to private storage and logs structured 500 diagnostics", async () => {
  const poolPath = require.resolve("../db/pool");
  const settingsPath = require.resolve("../config/systemSettingsStore");
  const notifPath = require.resolve("../utils/notificationService");
  const wfhBonusPath = require.resolve("../utils/wfhQuotaBonus");
  const wfhHistoryPath = require.resolve("../utils/wfhOvertimeHistory");
  const wfhRouterPath = require.resolve("../routes/api/wfhQuotaRequests");

  const cachePaths = [
    poolPath,
    settingsPath,
    notifPath,
    wfhBonusPath,
    wfhHistoryPath,
    wfhRouterPath
  ];
  const originals = new Map(cachePaths.map((p) => [p, require.cache[p]]));

  const todayIso = getJakartaDateIso();
  const prevDateIso = addIsoDays(todayIso, -2);
  const settings = makeSettings({
    attendanceRules: {
      wfhBonusMaxMonthlyDays: 3,
      wfhBonusMinOvertimeHours: 3,
      holidays: []
    }
  });

  // Pick a guaranteed weekday <= todayIso for overtime accumulation
  let overtimeDateIso = prevDateIso;
  for (let offset = 1; offset <= 7; offset += 1) {
    const candidate = addIsoDays(todayIso, -offset);
    const day = new Date(`${candidate}T00:00:00Z`).getUTCDay();
    if (day !== 0 && day !== 6) {
      overtimeDateIso = candidate;
      break;
    }
  }

  const createdFiles = [];
  const storedRequests = [];
  let failInsertWithCheckConstraint = false;

  const mockQuery = async (sql, params = []) => {
    const text = String(sql).trim();
    if (/^(--[^\n]*\n\s*)*(BEGIN|COMMIT|ROLLBACK|ALTER|CREATE|DO\s+\$\$)/i.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM students s") && text.includes("WHERE s.user_id = $1 OR s.id = $1")) {
      return {
        rows: [{ id: "STD-HIST-1", user_id: "USR-HIST-1", nim: "9901", tipe: "Magang", status: "Aktif", wfh_quota: 2, name: "Dina Magang" }],
        rowCount: 1
      };
    }
    if (text.includes("FROM students WHERE id = $1 FOR UPDATE")) {
      return {
        rows: [{ id: "STD-HIST-1", user_id: "USR-HIST-1", tipe: "Magang", status: "Aktif" }],
        rowCount: 1
      };
    }
    if (text.includes("FROM attendance_records ar") && text.includes("BETWEEN $2::date AND $3::date")) {
      return {
        rows: [{
          id: "ATD-HIST-1",
          attendance_date_text: overtimeDateIso,
          check_in_at: new Date(`${overtimeDateIso}T01:00:00.000Z`),
          check_out_at: new Date(`${overtimeDateIso}T12:30:00.000Z`),
          status: "Hadir",
          auto_checkout: false,
          checkout_source: "USER_GPS",
          seconds: 41400, // 11.5h -> 210 min overtime
          reserved: 0
        }],
        rowCount: 1
      };
    }
    if (text.includes("FROM attendance_records")) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("COALESCE(SUM(requested_days), 0)::int AS total_days")) {
      return { rows: [{ total_days: 0, approved: 0 }], rowCount: 1 };
    }
    if (text.includes("SELECT attendance_record_id, status, requested_days")) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("INSERT INTO wfh_quota_requests")) {
      if (failInsertWithCheckConstraint) {
        const pgErr = new Error('new row for relation "wfh_quota_requests" violates check constraint "legacy_claim_type_check"');
        pgErr.code = "23514";
        pgErr.constraint = "legacy_claim_type_check";
        pgErr.table = "wfh_quota_requests";
        throw pgErr;
      }
      const row = {
        id: params[0],
        student_id: params[1],
        attendance_record_id: params[2],
        claim_type: params[3],
        attendance_date_text: params[4],
        target_month: params[5],
        requested_days: params[18],
        total_work_hours: params[6],
        overtime_hours: params[7],
        project_id: params[8],
        project_name: params[9],
        urgency_category: params[10],
        work_summary: params[11],
        deliverable_output: params[12],
        blockers_next_steps: params[13],
        supporting_link: params[14],
        evidence_url: params[15],
        evidence_name: params[16],
        evidence_mime_type: params[17],
        overtime_from: params[19],
        overtime_through: params[20],
        overtime_sessions: [{ attendanceDate: overtimeDateIso, minutes: 180 }],
        status: "Menunggu",
        student_name: "Dina Magang",
        nim: "9901",
        tipe: "Magang"
      };
      storedRequests.push(row);
      createdFiles.push(row.evidence_url);
      return { rows: [row], rowCount: 1 };
    }
    if (text.includes("INSERT INTO wfh_overtime_allocations")) {
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("FROM wfh_quota_requests wqr") && text.includes("WHERE wqr.id = $1")) {
      const row = storedRequests.find((r) => r.id === params[0]);
      return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("FROM users WHERE role = 'operator'")) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  };

  const mockPool = {
    query: mockQuery,
    connect: async () => ({ query: mockQuery, release: () => {} })
  };

  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { pool: mockPool, query: mockQuery } };
  require.cache[settingsPath] = { id: settingsPath, filename: settingsPath, loaded: true, exports: { DEFAULT_SETTINGS, getSettingsAsync: async () => settings } };
  require.cache[notifPath] = { id: notifPath, filename: notifPath, loaded: true, exports: { createNotification: async () => ({ sent: true }) } };
  delete require.cache[wfhBonusPath];
  delete require.cache[wfhHistoryPath];
  delete require.cache[wfhRouterPath];

  const privateDir = getPrivateUploadDir("wfh-quota-requests");
  const legacyDir = getLegacyPublicUploadDir("wfh-quota-requests");

  try {
    const wfhRouter = require("../routes/api/wfhQuotaRequests");
    const eligibleHandler = findRouteHandler(wfhRouter, "get", "/eligible-sessions");
    const createHandler = findRouteHandler(wfhRouter, "post", "/");

    const previewRes = await invokeHandler(eligibleHandler, {
      method: "GET",
      originalUrl: `/api/v1/wfh-quota-requests/eligible-sessions?overtimeFrom=${overtimeDateIso}`,
      authUser: { id: "USR-HIST-1", role: "mahasiswa" },
      query: { overtimeFrom: overtimeDateIso }
    });
    assert.equal(previewRes.statusCode, 200);
    assert.equal(previewRes.body.manualOvertimeEnabled, true);
    assert.equal(previewRes.body.overtimePreview.totalMinutes, 210);
    assert.equal(previewRes.body.overtimePreview.requestedDays, 1);
    assert.ok(previewRes.body.overtimePreview.previewToken);

    const createRes = await invokeHandler(createHandler, {
      method: "POST",
      originalUrl: "/api/v1/wfh-quota-requests",
      authUser: { id: "USR-HIST-1", role: "mahasiswa" },
      query: {},
      body: {
        claimType: "overtime_history",
        overtimeFrom: overtimeDateIso,
        previewToken: previewRes.body.overtimePreview.previewToken,
        projectName: "Kegiatan Lab Umum",
        urgencyCategory: "Kejar Deadline",
        workSummary: "Akumulasi lembur riset",
        deliverableOutput: "Laporan hasil uji",
        evidenceDataUrl: TINY_PNG_DATA_URL,
        evidenceName: "bukti-akumulasi.png"
      }
    });
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.item.claimType, "overtime_history");
    const storedName = path.basename(createRes.body.item.evidenceUrl);
    assert.equal(fs.existsSync(path.join(privateDir, storedName)), true);
    assert.equal(fs.existsSync(path.join(legacyDir, storedName)), false);

    // Simulate a DB 23514 error and verify structured logging + private upload cleanup
    failInsertWithCheckConstraint = true;
    const errorLogs = [];
    const origError = console.error;
    console.error = (...args) => errorLogs.push(args);
    const beforeFiles = new Set(fs.readdirSync(privateDir));
    try {
      await assert.rejects(
        invokeHandler(createHandler, {
          method: "POST",
          originalUrl: "/api/v1/wfh-quota-requests",
          authUser: { id: "USR-HIST-1", role: "mahasiswa" },
          query: {},
          body: {
            claimType: "overtime_history",
            overtimeFrom: overtimeDateIso,
            previewToken: previewRes.body.overtimePreview.previewToken,
            projectName: "Kegiatan Lab Umum",
            urgencyCategory: "Kejar Deadline",
            workSummary: "Akumulasi lembur riset",
            deliverableOutput: "Laporan hasil uji",
            evidenceDataUrl: TINY_PNG_DATA_URL,
            evidenceName: "bukti-rollback.png"
          }
        }),
        { code: "23514" }
      );
    } finally {
      console.error = origError;
    }
    const afterFiles = new Set(fs.readdirSync(privateDir));
    assert.deepEqual([...afterFiles].sort(), [...beforeFiles].sort());
    const logEntry = errorLogs.find((entry) => entry[0] === "[WFH Quota Request] Create error");
    assert.ok(logEntry);
    assert.equal(logEntry[1].pgCode, "23514");
    assert.equal(logEntry[1].constraint, "legacy_claim_type_check");
  } finally {
    for (const url of createdFiles) {
      const fileName = path.basename(String(url || ""));
      for (const dir of [privateDir, legacyDir]) {
        try {
          fs.unlinkSync(path.join(dir, fileName));
        } catch {
          // ignore
        }
      }
    }
    for (const [p, original] of originals.entries()) {
      if (original) require.cache[p] = original;
      else delete require.cache[p];
    }
  }
});
