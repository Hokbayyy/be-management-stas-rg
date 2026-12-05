const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  buildAttendanceHistory,
  buildAttendanceMonthlyStats,
  getJakartaDateIso,
  resolveDashboardAttendanceToday
} = require("../utils/attendanceHistory");

const rootDir = path.resolve(__dirname, "..");

function invokeHandler(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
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

test("dashboard student schema guard allows tugas_luar and avoids UTC CURRENT_DATE in student endpoint", () => {
  const dashboardSource = fs.readFileSync(path.join(rootDir, "routes/api/dashboard.js"), "utf8");

  assert.match(
    dashboardSource,
    /CHECK \(jenis_pengajuan IN \('cuti', 'izin', 'sakit', 'wfh', 'tugas_luar'\)\)/,
    "ensureStudentDashboardSchema must allow 'tugas_luar' so existing rows do not trigger HTTP 500"
  );

  const studentRouteStart = dashboardSource.indexOf('"/student"');
  const lecturerRouteStart = dashboardSource.indexOf('"/lecturer"');
  assert.ok(studentRouteStart > 0 && lecturerRouteStart > studentRouteStart);
  const studentRouteSource = dashboardSource.slice(studentRouteStart, lecturerRouteStart);

  assert.equal(
    studentRouteSource.includes("CURRENT_DATE"),
    false,
    "/dashboard/student must use Asia/Jakarta date bounds instead of UTC CURRENT_DATE"
  );
});

test("buildAttendanceHistory and buildAttendanceMonthlyStats count Hadir, WFH, and Tugas Luar consistently", () => {
  const { summary, history } = buildAttendanceHistory({
    startDate: "2026-12-01",
    endDate: "2026-12-06",
    activeStartDate: "2026-12-01",
    attendanceRows: [
      {
        id: "ATD-1",
        attendance_date_text: "2026-12-01",
        status: "Hadir",
        check_in_at: "2026-12-01T01:00:00.000Z",
        check_out_at: "2026-12-01T09:00:00.000Z"
      },
      {
        id: "ATD-2",
        attendance_date_text: "2026-12-02",
        status: "WFH",
        check_in_at: "2026-12-02T01:00:00.000Z",
        check_out_at: "2026-12-02T09:00:00.000Z"
      },
      {
        id: "ATD-3",
        attendance_date_text: "2026-12-03",
        status: "Tugas Luar",
        check_in_at: "2026-12-03T01:00:00.000Z",
        check_out_at: "2026-12-03T09:00:00.000Z"
      }
    ],
    leaveRows: [
      {
        periode_start: "2026-12-04",
        periode_end: "2026-12-04",
        jenis_pengajuan: "izin"
      }
    ],
    holidays: [],
    excludeHolidaysFromWorkdays: true
  });

  // 2026-12-01..04 are Tue..Fri (4 workdays), 2026-12-05..06 are Sat..Sun (2 Libur)
  assert.equal(summary.hadir, 1);
  assert.equal(summary.wfh, 1);
  assert.equal(summary.tugasLuar, 1);
  assert.equal(summary.izin, 1);
  assert.equal(summary.tidakHadir, 0);
  assert.equal(summary.libur, 2);
  assert.equal(history.length, 6);

  const stats = buildAttendanceMonthlyStats(summary);
  assert.equal(stats.attendanceHadir, 3);
  assert.equal(stats.attendanceTotal, 4);
});

test("resolveDashboardAttendanceToday handles GPS check-in/out and non-GPS approved statuses", () => {
  const gpsCheckedIn = resolveDashboardAttendanceToday({
    todayRecord: {
      status: "Hadir",
      check_in_at: "2026-12-05T01:15:00.000Z",
      check_out_at: "2026-12-05T09:30:00.000Z",
      auto_checkout: false,
      checkout_source: "USER_GPS"
    }
  });
  assert.deepEqual(gpsCheckedIn, {
    status: "Hadir",
    checkInAt: "2026-12-05T01:15:00.000Z",
    checkOutAt: "2026-12-05T09:30:00.000Z",
    autoCheckout: false,
    checkoutSource: "USER_GPS"
  });

  const legacyHadirWithApprovedTugasLuar = resolveDashboardAttendanceToday({
    todayRecord: {
      status: "Hadir",
      check_in_at: "2026-12-05T01:15:00.000Z",
      check_out_at: null,
      auto_checkout: false,
      checkout_source: null
    },
    approvedLeaveStatus: "Tugas Luar"
  });
  assert.equal(legacyHadirWithApprovedTugasLuar.status, "Tugas Luar");
  assert.equal(legacyHadirWithApprovedTugasLuar.checkInAt, "2026-12-05T01:15:00.000Z");

  for (const status of ["WFH", "Tugas Luar", "Izin", "Sakit", "Cuti"]) {
    const nonGps = resolveDashboardAttendanceToday({
      todayRecord: null,
      approvedLeaveStatus: status,
      todayHoliday: null
    });
    assert.deepEqual(nonGps, {
      status,
      checkInAt: null,
      checkOutAt: null,
      autoCheckout: false,
      checkoutSource: null
    });
  }

  const holiday = resolveDashboardAttendanceToday({
    todayRecord: null,
    approvedLeaveStatus: null,
    todayHoliday: { date: "2026-12-05", name: "Akhir Pekan", type: "weekend" }
  });
  assert.equal(holiday.status, "Libur");

  const notCheckedIn = resolveDashboardAttendanceToday({
    todayRecord: null,
    approvedLeaveStatus: null,
    todayHoliday: null
  });
  assert.equal(notCheckedIn.status, "Belum Check-in");
});

test("GET /api/v1/dashboard/student and GET /api/v1/attendance return consistent stats and HTTP 200 with tugas_luar data", async () => {
  const poolPath = require.resolve("../db/pool");
  const settingsPath = require.resolve("../config/systemSettingsStore");
  const studentDocsPath = require.resolve("../utils/studentDocuments");
  const picketPath = require.resolve("../utils/picketService");
  const accessLocksPath = require.resolve("../utils/studentAccessLocks");
  const studentResolverPath = require.resolve("../utils/studentResolver");
  const dashboardPath = require.resolve("../routes/api/dashboard");
  const attendancePath = require.resolve("../routes/api/attendance");

  const cachePaths = [
    poolPath,
    settingsPath,
    studentDocsPath,
    picketPath,
    accessLocksPath,
    studentResolverPath,
    dashboardPath,
    attendancePath
  ];
  const originals = new Map(cachePaths.map((p) => [p, require.cache[p]]));

  const todayIso = getJakartaDateIso();
  const monthStartIso = `${todayIso.slice(0, 7)}-01`;
  const checkInAt = new Date().toISOString();

  const mockStudent = {
    id: "STD-103012300483",
    user_id: "USR-103012300483",
    nim: "103012300483",
    name: "Mahasiswa Aktif Test",
    pembimbing: "Dr. Pembimbing",
    status: "Aktif",
    tipe: "Magang",
    wfh_quota: 4,
    jam_minggu_ini: 5.5,
    jam_minggu_target: 6,
    active_start_date: monthStartIso
  };

  const mockAttendanceRows = [
    {
      id: "ATD-TODAY",
      attendance_date_text: todayIso,
      check_in_at: checkInAt,
      check_out_at: null,
      checkout_source: null,
      auto_checkout: false,
      auto_checkout_reason: null,
      note: null,
      status: "Hadir"
    }
  ];

  const mockLeaveRows = [
    {
      id: "LV-TL-1",
      status: "Disetujui",
      durasi: 1,
      periode_start: monthStartIso,
      periode_end: monthStartIso,
      jenis_pengajuan: "tugas_luar",
      counts_against_leave_quota: false,
      counts_against_wfh_quota: false
    },
    {
      id: "LV-WFH-1",
      status: "Disetujui",
      durasi: 1,
      periode_start: monthStartIso,
      periode_end: monthStartIso,
      jenis_pengajuan: "wfh",
      counts_against_leave_quota: false,
      counts_against_wfh_quota: true
    }
  ];

  const mockQuery = async (sql, params = []) => {
    const text = String(sql);

    // Simulate PostgreSQL failing if dashboard tries to drop/add constraint without 'tugas_luar'
    if (
      text.includes("leave_requests_jenis_pengajuan_check") &&
      !text.includes("'tugas_luar'")
    ) {
      throw new Error(
        'check constraint "leave_requests_jenis_pengajuan_check" of relation "leave_requests" is violated by some row'
      );
    }

    if (/^\s*(ALTER|CREATE)\s+/i.test(text)) {
      return { rows: [], rowCount: 0 };
    }

    if (text.includes("FROM students") && (text.includes("WHERE user_id = $1 OR id = $1") || text.includes("WHERE s.id = $1 OR s.user_id = $1") || text.includes("WHERE s.id = $1"))) {
      const lookup = params[0];
      if (lookup === mockStudent.user_id || lookup === mockStudent.id) {
        return { rows: [mockStudent], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (text.includes("FROM research_projects rp")) {
      return {
        rows: [
          {
            id: "PRJ-1",
            short_title: "Smart Lab",
            status: "Aktif",
            progress: 40,
            period_text: "2026",
            peran: "Anggota"
          }
        ],
        rowCount: 1
      };
    }

    if (text.includes("FROM research_memberships rm") && text.includes("research_milestones")) {
      return { rows: [], rowCount: 0 };
    }

    if (text.includes("FROM logbook_entries")) {
      return {
        rows: [
          {
            id: "LB-1",
            title: "Implementasi",
            date: todayIso,
            description: "Kerja harian",
            output: "PR #1",
            project_id: "PRJ-1"
          }
        ],
        rowCount: 1
      };
    }

    if (text.includes("FROM leave_requests")) {
      return { rows: mockLeaveRows, rowCount: mockLeaveRows.length };
    }

    if (text.includes("AS total_hours") && text.includes("FROM attendance_records")) {
      return { rows: [{ total_hours: "5.50" }], rowCount: 1 };
    }

    if (text.includes("FROM attendance_records")) {
      return { rows: mockAttendanceRows, rowCount: mockAttendanceRows.length };
    }

    if (text.includes("FROM letter_requests")) {
      return { rows: [], rowCount: 0 };
    }

    if (text.includes("FROM certificate_requests")) {
      return { rows: [], rowCount: 0 };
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
      DEFAULT_SETTINGS: { notif: { events: [], reminder: {} } },
      getSettingsAsync: async () => ({
        cuti: { maxSemesterDays: 3 },
        gps: { latitude: -6.973, longitude: 107.63, radius: 100 },
        attendanceRules: {
          risetMinWeeklyHours: 4,
          risetTargetWeeklyHours: 6,
          magangMinCheckoutHours: 8,
          excludeHolidaysFromWorkdays: true,
          holidays: []
        }
      })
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
      getPicketCheckoutRequirement: async () => ({ required: false, assignment: null }),
      getPicketTodayForStudent: async () => ({ assignment: null, isHoliday: false })
    }
  };

  require.cache[accessLocksPath] = {
    id: accessLocksPath,
    filename: accessLocksPath,
    loaded: true,
    exports: {
      ...require(accessLocksPath),
      getActiveLockForStudent: async () => null
    }
  };

  delete require.cache[studentResolverPath];
  delete require.cache[dashboardPath];
  delete require.cache[attendancePath];

  try {
    const dashboardRouter = require("../routes/api/dashboard");
    const attendanceRouter = require("../routes/api/attendance");

    const studentDashboardHandler = findRouteHandler(dashboardRouter, "get", "/student");
    const attendanceListHandler = findRouteHandler(attendanceRouter, "get", "/");

    // 1. Test /dashboard/student as mahasiswa using req.authUser.id
    const dashRes = await invokeHandler(studentDashboardHandler, {
      authUser: { id: mockStudent.user_id, role: "mahasiswa" },
      query: { userId: mockStudent.user_id }
    });

    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.body.header.nim, "103012300483");
    assert.equal(dashRes.body.header.tipe, "Magang");
    assert.equal(dashRes.body.header.studentStatus, "Aktif");
    assert.equal(dashRes.body.student.id, mockStudent.id);
    assert.equal(dashRes.body.student.nim, "103012300483");
    assert.equal(dashRes.body.student.wfhQuota, 4);
    assert.equal(dashRes.body.student.wfhUsed, 1);
    assert.equal(dashRes.body.student.wfhRemaining, 3);
    assert.equal(dashRes.body.student.wfhQuotaSource, "student");
    assert.equal(dashRes.body.stats.wfhQuota, 4);
    assert.equal(dashRes.body.stats.wfhUsed, 1);
    assert.equal(dashRes.body.stats.wfhRemaining, 3);
    assert.equal(dashRes.body.stats.wfhQuotaSource, "student");
    assert.equal(dashRes.body.stats.risetWeeklyHours, 5.5);
    assert.equal(dashRes.body.stats.risetWeeklyTargetHours, 6);
    assert.equal(dashRes.body.stats.risetWeeklyMinHours, 4);
    assert.equal(dashRes.body.attendanceToday.status, "Hadir");
    assert.equal(dashRes.body.attendanceToday.checkInAt, checkInAt);
    assert.equal(dashRes.body.attendanceToday.checkOutAt, null);
    assert.equal(dashRes.body.attendanceToday.autoCheckout, false);
    assert.equal(dashRes.body.attendanceToday.checkoutSource, null);
    assert.equal(dashRes.body.projects.length, 1);
    assert.equal(dashRes.body.logbookRecent.length, 1);
    assert.ok(Array.isArray(dashRes.body.draftRecent));
    assert.ok(Array.isArray(dashRes.body.letterRecent));
    assert.equal(dashRes.body.leaveRecent.length, 2);

    // 2. Test /dashboard/student as operator passing student.id instead of user.id
    const opDashRes = await invokeHandler(studentDashboardHandler, {
      authUser: { id: "OP-1", role: "operator" },
      query: { userId: mockStudent.id }
    });
    assert.equal(opDashRes.statusCode, 200);
    assert.equal(opDashRes.body.student.id, mockStudent.id);
    assert.equal(opDashRes.body.projects.length, 1);

    // 3. Test /attendance consistency with /dashboard/student
    const attRes = await invokeHandler(attendanceListHandler, {
      authUser: { id: mockStudent.user_id, role: "mahasiswa" },
      query: { studentId: mockStudent.user_id }
    });

    assert.equal(attRes.statusCode, 200);
    assert.equal(dashRes.body.stats.attendanceHadir, attRes.body.monthlyStats.attendanceHadir);
    assert.equal(dashRes.body.stats.attendanceTotal, attRes.body.monthlyStats.attendanceTotal);
    assert.equal(dashRes.body.stats.risetWeeklyHours, attRes.body.weeklyAttendance.currentHours);
    assert.equal(dashRes.body.stats.risetWeeklyTargetHours, attRes.body.weeklyAttendance.targetHours);
    assert.equal(dashRes.body.stats.risetWeeklyMinHours, attRes.body.weeklyAttendance.minHours);
    assert.equal(attRes.body.today.status, "Berlangsung");
    assert.equal(attRes.body.today.checkInAt, checkInAt);
  } finally {
    for (const [p, original] of originals.entries()) {
      if (original) require.cache[p] = original;
      else delete require.cache[p];
    }
  }
});
