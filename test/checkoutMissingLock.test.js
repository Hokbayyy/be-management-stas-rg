const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

const { pool } = require("../db/pool");
const {
  DEFAULT_SETTINGS,
  getSettingsAsync,
  mergeSettings,
  resetSettingsCache,
  updateSettings
} = require("../config/systemSettingsStore");
const {
  ACCESS_LOCK_REASON_CHECKOUT_MISSING_22,
  buildAccessLockErrorPayload,
  ensureStudentAccessLockTable,
  mapAccessLockRow,
  studentAccessLockMiddleware
} = require("../utils/studentAccessLocks");
const {
  normalizeTimeValue,
  getJakartaNowParts,
  processAutoCheckout,
  runAutoCheckoutCycle
} = require("../jobs/autoCheckoutScheduler");
const { findNonWorkingDayForDate } = require("../utils/holidays");
const { getJakartaDateIso } = require("../utils/attendanceHistory");
const studentAccessLocksRouter = require("../routes/api/studentAccessLocks");
const attendanceRouter = require("../routes/api/attendance");
const systemSettingsRouter = require("../routes/api/systemSettings");

function findRecentPastWorkdayIso(settings, referenceIso = getJakartaDateIso()) {
  const [year, month, day] = referenceIso.split("-").map(Number);
  const cursor = new Date(Date.UTC(year, month - 1, day));
  for (let i = 1; i <= 30; i += 1) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const iso = cursor.toISOString().slice(0, 10);
    if (!findNonWorkingDayForDate(settings, iso)) {
      return iso;
    }
  }
  throw new Error("Could not find a recent past workday");
}

test("CHECKOUT_MISSING_22 reason maps to correct label and message", () => {
  const row = {
    id: "SAL-2026-09-10-CHECKOUT_MISSING_22-STD-1",
    student_id: "STD-1",
    lock_date: "2026-09-10",
    reason: ACCESS_LOCK_REASON_CHECKOUT_MISSING_22,
    status: "LOCKED",
    locked: true,
    active: true,
    locked_at: new Date().toISOString()
  };

  const mapped = mapAccessLockRow(row);
  assert.equal(mapped.locked, true);
  assert.equal(mapped.active, true);
  assert.equal(mapped.reason, "CHECKOUT_MISSING_22");
  assert.equal(mapped.reasonLabel, "Belum Checkout Sampai 22.00 WIB");
  assert.match(mapped.reasonDetail, /22\.00 WIB/);

  const errorPayload = buildAccessLockErrorPayload(row);
  assert.equal(errorPayload.accessLocked, true);
  assert.equal(errorPayload.locked, true);
  assert.equal(errorPayload.active, true);
  assert.equal(errorPayload.status, "LOCKED");
  assert.equal(errorPayload.reason, "CHECKOUT_MISSING_22");
  assert.equal(errorPayload.date, "2026-09-10");
  assert.match(errorPayload.message, /22\.00 WIB/);
});

test("normalizeTimeValue parses valid HH:mm and falls back to 22:00", () => {
  assert.equal(normalizeTimeValue("21:30"), "21:30");
  assert.equal(normalizeTimeValue("22:00"), "22:00");
  assert.equal(normalizeTimeValue("invalid"), "22:00");
  assert.equal(normalizeTimeValue(null), "22:00");
});

test("getJakartaNowParts returns date and time strings in Jakarta timezone including midnight", () => {
  const fixedDate = new Date("2026-09-10T15:00:00.000Z"); // 22:00 Jakarta
  const parts = getJakartaNowParts(fixedDate);
  assert.equal(parts.date, "2026-09-10");
  assert.equal(parts.time, "22:00");

  const midnightJakarta = new Date("2026-09-10T17:00:00.000Z"); // 00:00 Jakarta next day
  const midnightParts = getJakartaNowParts(midnightJakarta);
  assert.equal(midnightParts.date, "2026-09-11");
  assert.equal(midnightParts.time, "00:00");
});

test("mergeSettings preserves accessLocks.enabled on partial or malformed updates", () => {
  const initial = mergeSettings(DEFAULT_SETTINGS, { accessLocks: { enabled: true } });

  const afterPartial = mergeSettings(initial, { umum: { appName: "Custom Lab" } });
  assert.equal(afterPartial.accessLocks.enabled, true);
  assert.equal(afterPartial.umum.appName, "Custom Lab");

  const afterNullAccessLocks = mergeSettings(initial, { accessLocks: null });
  assert.equal(afterNullAccessLocks.accessLocks.enabled, true);

  const afterEmptyAccessLocks = mergeSettings(initial, { accessLocks: {} });
  assert.equal(afterEmptyAccessLocks.accessLocks.enabled, true);

  const afterStringAccessLocks = mergeSettings(initial, { accessLocks: "invalid" });
  assert.equal(afterStringAccessLocks.accessLocks.enabled, true);

  const afterExplicitDisable = mergeSettings(initial, { accessLocks: { enabled: false } });
  assert.equal(afterExplicitDisable.accessLocks.enabled, false);

  const afterPartialWhileDisabled = mergeSettings(afterExplicitDisable, { gps: { radius: 90 } });
  assert.equal(afterPartialWhileDisabled.accessLocks.enabled, false);
});

test("CHECKOUT_MISSING_22 end-to-end regression suite (H-1 -> H+1, SYSTEM_AUTO, Riset/Tugas Luar, Unlock, Settings, Security)", async (t) => {
  try {
    await pool.query("SELECT 1");
  } catch (err) {
    t.skip(`Database is not reachable (${err.message}). Skipping DB regression test.`);
    return;
  }

  await ensureStudentAccessLockTable();
  resetSettingsCache();
  const originalSettingsRow = await pool.query(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'system' LIMIT 1"
  );
  const originalSettingsValue = originalSettingsRow.rowCount > 0 ? originalSettingsRow.rows[0].setting_value : null;

  const settings = await getSettingsAsync();
  const pastWorkday = findRecentPastWorkdayIso(settings);

  const prefix = `CHK22-${Date.now()}`;
  const ids = {
    operatorUser: `${prefix}-USR-OP`,
    magangLazyUser: `${prefix}-USR-M1`,
    magangLazyStd: `${prefix}-STD-M1`,
    magangAutoUser: `${prefix}-USR-M2`,
    magangAutoStd: `${prefix}-STD-M2`,
    risetAutoUser: `${prefix}-USR-R1`,
    risetAutoStd: `${prefix}-STD-R1`,
    tugasLuarUser: `${prefix}-USR-TL1`,
    tugasLuarStd: `${prefix}-STD-TL1`,
    alumniUser: `${prefix}-USR-AL1`,
    alumniStd: `${prefix}-STD-AL1`,
    cleanUser: `${prefix}-USR-CLN`,
    cleanStd: `${prefix}-STD-CLN`,
    attLazy: `${prefix}-ATD-M1`,
    attAutoMagang: `${prefix}-ATD-M2`,
    attAutoRiset: `${prefix}-ATD-R1`,
    attTugasLuar: `${prefix}-ATD-TL1`,
    attAlumni: `${prefix}-ATD-AL1`,
    leaveTugasLuar: `${prefix}-LR-TL1`
  };

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const testUserId = req.headers["x-test-user-id"];
    const testRole = req.headers["x-test-role"];
    if (testUserId && testRole) {
      req.authUser = {
        id: String(testUserId),
        role: String(testRole),
        name: `Test ${testUserId}`
      };
    }
    next();
  });
  app.use(studentAccessLockMiddleware);
  app.use("/api/v1/student-access-locks", studentAccessLocksRouter);
  app.use("/api/v1/attendance", attendanceRouter);
  app.use("/api/v1/system-settings", systemSettingsRouter);
  app.get("/api/v1/logbooks", (req, res) => {
    res.json({ ok: true, items: [] });
  });
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    res.status(status).json({ message: err.message || "Internal error" });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/api/v1`;

  async function api(method, path, body = null, user = null) {
    const headers = { "content-type": "application/json" };
    if (user) {
      headers["x-test-user-id"] = user.id;
      headers["x-test-role"] = user.role;
    }
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body != null ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { status: res.status, body: json };
  }

  try {
    // Ensure accessLocks.enabled = true and autoCheckoutEnabled = true for baseline
    await updateSettings({
      accessLocks: { enabled: true },
      attendanceRules: { autoCheckoutEnabled: true, autoCheckoutTime: "22:00" }
    });

    // Seed isolated users & students
    const usersToCreate = [
      [ids.operatorUser, "Operator Test", "OT", "operator", `${prefix}-op@test.local`],
      [ids.magangLazyUser, "Magang Lazy", "ML", "mahasiswa", `${prefix}-m1@test.local`],
      [ids.magangAutoUser, "Magang Auto", "MA", "mahasiswa", `${prefix}-m2@test.local`],
      [ids.risetAutoUser, "Riset Auto", "RA", "mahasiswa", `${prefix}-r1@test.local`],
      [ids.tugasLuarUser, "Magang Tugas Luar", "TL", "mahasiswa", `${prefix}-tl1@test.local`],
      [ids.alumniUser, "Alumni Test", "AL", "mahasiswa", `${prefix}-al1@test.local`],
      [ids.cleanUser, "Clean Student", "CS", "mahasiswa", `${prefix}-cln@test.local`]
    ];
    for (const [id, name, initials, role, email] of usersToCreate) {
      await pool.query(
        `INSERT INTO users (id, name, initials, role, email, is_active)
         VALUES ($1, $2, $3, $4, $5, TRUE)`,
        [id, name, initials, role, email]
      );
    }

    const studentsToCreate = [
      [ids.magangLazyStd, ids.magangLazyUser, `${prefix}-001`, "Aktif", "Magang"],
      [ids.magangAutoStd, ids.magangAutoUser, `${prefix}-002`, "Aktif", "Magang"],
      [ids.risetAutoStd, ids.risetAutoUser, `${prefix}-003`, "Aktif", "Riset"],
      [ids.tugasLuarStd, ids.tugasLuarUser, `${prefix}-004`, "Aktif", "Magang"],
      [ids.alumniStd, ids.alumniUser, `${prefix}-005`, "Alumni", "Magang"],
      [ids.cleanStd, ids.cleanUser, `${prefix}-006`, "Aktif", "Magang"]
    ];
    for (const [id, userId, nim, status, tipe] of studentsToCreate) {
      await pool.query(
        `INSERT INTO students (id, user_id, nim, status, tipe)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, userId, nim, status, tipe]
      );
    }

    // Ensure schema constraints support Tugas Luar / WFH (same as runtime migrations in attendance & leaveRequests)
    await pool.query(`
      ALTER TABLE leave_requests
        DROP CONSTRAINT IF EXISTS leave_requests_jenis_pengajuan_check
    `);
    await pool.query(`
      ALTER TABLE leave_requests
        ADD CONSTRAINT leave_requests_jenis_pengajuan_check
          CHECK (jenis_pengajuan IN ('cuti', 'izin', 'sakit', 'wfh', 'tugas_luar'))
    `);
    await pool.query(`
      ALTER TABLE attendance_records
        DROP CONSTRAINT IF EXISTS attendance_records_status_check
    `);
    await pool.query(`
      ALTER TABLE attendance_records
        ADD CONSTRAINT attendance_records_status_check
          CHECK (status IN ('Hadir', 'Tidak Hadir', 'Cuti', 'WFH', 'Izin', 'Sakit', 'Libur', 'Tugas Luar'))
    `);

    // Approved Tugas Luar leave request for tugasLuarStd on pastWorkday
    await pool.query(
      `INSERT INTO leave_requests (id, student_id, periode_start, periode_end, durasi, alasan, tanggal_pengajuan, status, jenis_pengajuan)
       VALUES ($1, $2, $3::date, $3::date, 1, 'Pengujian lapangan', $3::date, 'Disetujui', 'tugas_luar')`,
      [ids.leaveTugasLuar, ids.tugasLuarStd, pastWorkday]
    );

    // Seed H-1 check-ins at 09:00 WIB without check-out
    const attendanceSeeds = [
      [ids.attLazy, ids.magangLazyStd, "Hadir"],
      [ids.attAutoMagang, ids.magangAutoStd, "Hadir"],
      [ids.attAutoRiset, ids.risetAutoStd, "Hadir"],
      [ids.attTugasLuar, ids.tugasLuarStd, "Tugas Luar"],
      [ids.attAlumni, ids.alumniStd, "Hadir"]
    ];
    for (const [id, studentId, status] of attendanceSeeds) {
      await pool.query(
        `INSERT INTO attendance_records (id, student_id, attendance_date, status, check_in_at, check_out_at)
         VALUES ($1, $2, $3::date, $4, (($3::date + TIME '09:00') AT TIME ZONE 'Asia/Jakarta'), NULL)`,
        [id, studentId, pastWorkday, status]
      );
    }

    // ------------------------------------------------------------------
    // 1. Lazy Catch-Up (H-1 -> H+1 without cron): Magang student checked in H-1, never checked out
    // ------------------------------------------------------------------
    const lazyMe = await api("GET", "/student-access-locks/me", null, {
      id: ids.magangLazyUser,
      role: "mahasiswa"
    });
    assert.equal(lazyMe.status, 200);
    assert.equal(lazyMe.body.accessLocked, true);
    assert.equal(lazyMe.body.locked, true);
    assert.equal(lazyMe.body.active, true);
    assert.equal(lazyMe.body.status, "LOCKED");
    assert.equal(lazyMe.body.reason, ACCESS_LOCK_REASON_CHECKOUT_MISSING_22);
    assert.equal(lazyMe.body.date, pastWorkday);

    // POST /attendance/check-in MUST be rejected with HTTP 423 Locked and consistent body
    const lazyCheckIn = await api(
      "POST",
      "/attendance/check-in",
      { latitude: -6.87361, longitude: 107.6051, accuracy: 10 },
      { id: ids.magangLazyUser, role: "mahasiswa" }
    );
    assert.equal(lazyCheckIn.status, 423);
    assert.equal(lazyCheckIn.body.accessLocked, true);
    assert.equal(lazyCheckIn.body.locked, true);
    assert.equal(lazyCheckIn.body.active, true);
    assert.equal(lazyCheckIn.body.status, "LOCKED");
    assert.equal(lazyCheckIn.body.reason, ACCESS_LOCK_REASON_CHECKOUT_MISSING_22);
    assert.equal(lazyCheckIn.body.date, pastWorkday);
    assert.ok(lazyCheckIn.body.message);

    // Other student endpoints (GET /attendance, GET /logbooks, POST /attendance/check-out) also return 423
    const lazyLogbooks = await api("GET", "/logbooks", null, {
      id: ids.magangLazyUser,
      role: "mahasiswa"
    });
    assert.equal(lazyLogbooks.status, 423);
    assert.equal(lazyLogbooks.body.reason, ACCESS_LOCK_REASON_CHECKOUT_MISSING_22);

    const lazyGetAttendance = await api("GET", "/attendance", null, {
      id: ids.magangLazyUser,
      role: "mahasiswa"
    });
    assert.equal(lazyGetAttendance.status, 423);
    assert.equal(lazyGetAttendance.body.status, "LOCKED");

    // ------------------------------------------------------------------
    // 2. autoCheckoutEnabled = true at 22:00 WIB -> SYSTEM_AUTO STILL creates CHECKOUT_MISSING_22
    //    for Magang, Riset, AND Tugas Luar (and NOT Alumni)
    // ------------------------------------------------------------------
    await processAutoCheckout({
      targetDate: pastWorkday,
      checkoutTime: "22:00",
      performAutoCheckout: true,
      isPastDate: true
    });

    // Verify attendance_records were auto-checked out with SYSTEM_AUTO
    const autoCheckRows = await pool.query(
      `SELECT id, student_id, checkout_source, auto_checkout, auto_checkout_reason, check_out_at
       FROM attendance_records
       WHERE id = ANY($1::text[])`,
      [[ids.attAutoMagang, ids.attAutoRiset, ids.attTugasLuar]]
    );
    assert.equal(autoCheckRows.rowCount, 3);
    for (const row of autoCheckRows.rows) {
      assert.equal(row.checkout_source, "SYSTEM_AUTO");
      assert.equal(row.auto_checkout, true);
      assert.equal(row.auto_checkout_reason, "AUTO_CHECKOUT_22_00");
      assert.ok(row.check_out_at);
    }

    // All three active students (Magang, Riset, Tugas Luar) MUST be locked on H+1
    for (const userId of [ids.magangAutoUser, ids.risetAutoUser, ids.tugasLuarUser]) {
      const meRes = await api("GET", "/student-access-locks/me", null, {
        id: userId,
        role: "mahasiswa"
      });
      assert.equal(meRes.status, 200);
      assert.equal(meRes.body.locked, true, `Expected ${userId} to be locked`);
      assert.equal(meRes.body.active, true);
      assert.equal(meRes.body.status, "LOCKED");
      assert.equal(meRes.body.reason, ACCESS_LOCK_REASON_CHECKOUT_MISSING_22);
      assert.equal(meRes.body.date, pastWorkday);

      const checkInRes = await api(
        "POST",
        "/attendance/check-in",
        { latitude: -6.87361, longitude: 107.6051, accuracy: 10 },
        { id: userId, role: "mahasiswa" }
      );
      assert.equal(checkInRes.status, 423, `Expected ${userId} check-in to be 423`);
      assert.equal(checkInRes.body.accessLocked, true);
      assert.equal(checkInRes.body.reason, ACCESS_LOCK_REASON_CHECKOUT_MISSING_22);
    }

    // Operator active lock listing includes Riset student's CHECKOUT_MISSING_22 lock
    const operatorLocks = await api("GET", `/student-access-locks?status=active&search=${encodeURIComponent(prefix)}`, null, {
      id: ids.operatorUser,
      role: "operator"
    });
    assert.equal(operatorLocks.status, 200);
    const lockedStudentIds = new Set(operatorLocks.body.map((item) => item.studentId));
    assert.ok(lockedStudentIds.has(ids.magangLazyStd));
    assert.ok(lockedStudentIds.has(ids.magangAutoStd));
    assert.ok(lockedStudentIds.has(ids.risetAutoStd), "Riset student CHECKOUT_MISSING_22 must appear in active locks");
    assert.ok(lockedStudentIds.has(ids.tugasLuarStd), "Tugas Luar student CHECKOUT_MISSING_22 must appear in active locks");
    assert.ok(!lockedStudentIds.has(ids.alumniStd), "Alumni student must NOT be locked");

    // Alumni student is NEVER locked
    const alumniMe = await api("GET", "/student-access-locks/me", null, {
      id: ids.alumniUser,
      role: "mahasiswa"
    });
    assert.equal(alumniMe.status, 200);
    assert.equal(alumniMe.body.locked, false);

    // ------------------------------------------------------------------
    // 3. Admin Unlock -> Student is unlocked and NOT re-locked for the same H-1 date
    // ------------------------------------------------------------------
    const lockIdToUnlock = lazyMe.body.id;
    assert.ok(lockIdToUnlock);

    const unlockRes = await api("PATCH", `/student-access-locks/${lockIdToUnlock}/unlock`, null, {
      id: ids.operatorUser,
      role: "operator"
    });
    assert.equal(unlockRes.status, 200);
    assert.equal(unlockRes.body.status, "UNLOCKED");
    assert.equal(unlockRes.body.locked, false);

    // Re-run scheduler recovery & processAutoCheckout — must NOT re-lock H-1!
    await processAutoCheckout({
      targetDate: pastWorkday,
      checkoutTime: "22:00",
      performAutoCheckout: true,
      isPastDate: true
    });
    await runAutoCheckoutCycle(new Date());

    const afterUnlockMe = await api("GET", "/student-access-locks/me", null, {
      id: ids.magangLazyUser,
      role: "mahasiswa"
    });
    assert.equal(afterUnlockMe.status, 200);
    assert.equal(afterUnlockMe.body.locked, false);
    assert.equal(afterUnlockMe.body.active, false);
    assert.equal(afterUnlockMe.body.status, "UNLOCKED");

    const afterUnlockAttendance = await api("GET", "/attendance", null, {
      id: ids.magangLazyUser,
      role: "mahasiswa"
    });
    assert.equal(afterUnlockAttendance.status, 200);
    assert.equal(afterUnlockAttendance.body.student.id, ids.magangLazyStd);

    const afterUnlockCheckIn = await api(
      "POST",
      "/attendance/check-in",
      { latitude: -6.87361, longitude: 107.6051, accuracy: 10 },
      { id: ids.magangLazyUser, role: "mahasiswa" }
    );
    assert.notEqual(
      afterUnlockCheckIn.status,
      423,
      "Unlocked student must not receive 423 on check-in for already unlocked H-1 date"
    );

    // ------------------------------------------------------------------
    // 4. PATCH /system-settings without accessLocks does NOT disable accessLocks.enabled
    // ------------------------------------------------------------------
    const patchSettingsRes = await api(
      "PATCH",
      "/system-settings",
      { umum: { appName: "STAS-RG Regression Check" } },
      { id: ids.operatorUser, role: "operator" }
    );
    assert.equal(patchSettingsRes.status, 200);
    assert.equal(patchSettingsRes.body.settings.accessLocks.enabled, true);

    const getSettingsRes = await api("GET", "/system-settings", null, {
      id: ids.operatorUser,
      role: "operator"
    });
    assert.equal(getSettingsRes.status, 200);
    assert.equal(getSettingsRes.body.accessLocks.enabled, true);

    // ------------------------------------------------------------------
    // 5. Security: Unauthenticated GET /attendance rejected & IDOR ignored for mahasiswa
    // ------------------------------------------------------------------
    const unauthAttendance = await api("GET", `/attendance?studentId=${ids.cleanStd}`);
    assert.equal(unauthAttendance.status, 403);

    const idorAttempt = await api(
      "GET",
      `/attendance?studentId=${ids.magangAutoStd}`,
      null,
      { id: ids.cleanUser, role: "mahasiswa" }
    );
    assert.equal(idorAttempt.status, 200);
    assert.equal(
      idorAttempt.body.student.id,
      ids.cleanStd,
      "Mahasiswa GET /attendance must ignore req.query.studentId and use authenticated student"
    );

    // Locked student attempting IDOR check-in with another studentId still gets 423
    const idorCheckInAttempt = await api(
      "POST",
      "/attendance/check-in",
      { studentId: ids.cleanStd, latitude: -6.87361, longitude: 107.6051, accuracy: 10 },
      { id: ids.magangAutoUser, role: "mahasiswa" }
    );
    assert.equal(idorCheckInAttempt.status, 423);

    // ------------------------------------------------------------------
    // 6. autoCheckoutEnabled = false STILL enforces CHECKOUT_MISSING_22 without setting SYSTEM_AUTO
    // ------------------------------------------------------------------
    await updateSettings({
      attendanceRules: { autoCheckoutEnabled: false }
    });
    await pool.query(
      `INSERT INTO attendance_records (id, student_id, attendance_date, status, check_in_at, check_out_at)
       VALUES ($1, $2, $3::date, 'Hadir', (($3::date + TIME '09:00') AT TIME ZONE 'Asia/Jakarta'), NULL)`,
      [`${prefix}-ATD-CLN`, ids.cleanStd, pastWorkday]
    );

    const noAutoMe = await api("GET", "/student-access-locks/me", null, {
      id: ids.cleanUser,
      role: "mahasiswa"
    });
    assert.equal(noAutoMe.status, 200);
    assert.equal(noAutoMe.body.locked, true);
    assert.equal(noAutoMe.body.reason, ACCESS_LOCK_REASON_CHECKOUT_MISSING_22);
    assert.equal(noAutoMe.body.date, pastWorkday);

    const noAutoAttRow = await pool.query(
      "SELECT check_out_at, auto_checkout, checkout_source FROM attendance_records WHERE id = $1",
      [`${prefix}-ATD-CLN`]
    );
    assert.equal(noAutoAttRow.rows[0].check_out_at, null, "When autoCheckoutEnabled=false, check_out_at stays NULL");
    assert.equal(noAutoAttRow.rows[0].auto_checkout, false);
    assert.equal(noAutoAttRow.rows[0].checkout_source, null);

    const noAutoCheckIn = await api(
      "POST",
      "/attendance/check-in",
      { latitude: -6.87361, longitude: 107.6051, accuracy: 10 },
      { id: ids.cleanUser, role: "mahasiswa" }
    );
    assert.equal(noAutoCheckIn.status, 423);
  } finally {
    await new Promise((resolve) => server.close(resolve));

    // Clean up test records
    const studentIds = [
      ids.magangLazyStd,
      ids.magangAutoStd,
      ids.risetAutoStd,
      ids.tugasLuarStd,
      ids.alumniStd,
      ids.cleanStd
    ];
    const userIds = [
      ids.operatorUser,
      ids.magangLazyUser,
      ids.magangAutoUser,
      ids.risetAutoUser,
      ids.tugasLuarUser,
      ids.alumniUser,
      ids.cleanUser
    ];

    await pool.query("DELETE FROM student_access_locks WHERE student_id = ANY($1::text[])", [studentIds]).catch(() => {});
    await pool.query("DELETE FROM attendance_records WHERE student_id = ANY($1::text[])", [studentIds]).catch(() => {});
    await pool.query("DELETE FROM leave_requests WHERE student_id = ANY($1::text[])", [studentIds]).catch(() => {});
    await pool.query("DELETE FROM notifications WHERE recipient_user_id = ANY($1::text[])", [userIds]).catch(() => {});
    await pool.query("DELETE FROM notification_dispatches WHERE recipient_user_id = ANY($1::text[])", [userIds]).catch(() => {});
    await pool.query("DELETE FROM students WHERE id = ANY($1::text[])", [studentIds]).catch(() => {});
    await pool.query("DELETE FROM users WHERE id = ANY($1::text[])", [userIds]).catch(() => {});

    // Restore original system settings
    if (originalSettingsValue) {
      await pool.query(
        "UPDATE app_settings SET setting_value = $1::jsonb, updated_at = NOW() WHERE setting_key = 'system'",
        [JSON.stringify(originalSettingsValue)]
      ).catch(() => {});
    }
    resetSettingsCache();
  }
});

test.after(async () => {
  await pool.end().catch(() => {});
});
