const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const { getPrivateUploadDir } = require("../utils/privateUploadGuard");

const enabled = process.env.RUN_WFH_HISTORY_TESTS === "true";
const sqlFile = file => fs.readFile(path.join(__dirname, "../db", file), "utf8");

test("PostgreSQL WFH history and per-session requests", { skip: !enabled }, async t => {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(new URL(process.env.DATABASE_URL).pathname, "/stas_wfh_test");
  const { pool } = require("../db/pool");
  const schema = "wfhtest_" + randomUUID().replaceAll("-", "");
  pool.options.options = "-c search_path=" + schema;
  const sql = (q, args) => pool.query(q, args);
  assert.equal((await sql("SELECT current_database() AS db")).rows[0].db, "stas_wfh_test");
  await sql("CREATE SCHEMA " + schema);
  const files = new Set();
  t.after(async () => {
    for (const file of files) await fs.unlink(file).catch(() => {});
    await sql("DROP SCHEMA " + schema + " CASCADE");
    await pool.end();
  });
  assert.equal((await sql("SELECT current_schema() AS s")).rows[0].s, schema);
  const baseline = await sqlFile("schema.sql");
  await sql(baseline.replace(/-- 24\. wfh_quota_requests[\s\S]*?-- 25\. STAS/,
    await sqlFile("migrations/045_wfh_quota_requests.sql") + "\n-- 25. STAS"));
  await sql(await sqlFile("migrations/047_reconcile_wfh_quota_requests_columns.sql"));
  await sql(`
    INSERT INTO users(id,name,initials,role) VALUES
      ('u1','Ayu','A','mahasiswa'),('u2','Budi','B','mahasiswa'),('op','Reviewer','R','operator');
    INSERT INTO students(id,user_id,nim,status,tipe,wfh_quota) VALUES
      ('s1','u1','01','Aktif','Magang',2),('s2','u2','02','Aktif','Magang',3);
    INSERT INTO attendance_records(id,student_id,attendance_date,status,check_in_at,check_out_at)
    SELECT id,student,d::date,'Hadir',(d::date+time '01:00') AT TIME ZONE 'UTC',
           (d::date+time '09:00') AT TIME ZONE 'UTC' + extra * interval '1 minute' FROM
      (VALUES ('a','s1','2025-11-03',80.99),('b','s1','2026-12-17',120),
              ('old','s1','2025-11-04',300),('c','s2','2026-12-18',400)) v(id,student,d,extra);
    INSERT INTO wfh_quota_requests(id,student_id,attendance_record_id,attendance_date,
      claim_type,target_month,total_work_hours,project_name,urgency_category,work_summary,
      deliverable_output,evidence_url,evidence_name,evidence_mime_type,status)
    VALUES ('prior','s1','old','2025-11-04','overtime','2025-11',13,'Demo','Lainnya',
      'demo','demo','/test','test','image/png','Disetujui');
    INSERT INTO app_settings(setting_key,setting_value) VALUES ('system','{}');
  `);
  const migration = await sqlFile("migrations/049_wfh_overtime_history.sql");
  await sql(migration);
  await sql(migration);
  await sql(baseline);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-18T09:00:00Z") });
  t.mock.method(require("../utils/notificationService"), "createNotification", async () => {});
  const router = require("../routes/api/wfhQuotaRequests");
  const { getWfhStudentSettings } = require("../utils/wfhStudentSettings");
  const { getApprovedWfhBonusForStudent } = require("../utils/wfhQuotaBonus");
  const uploadDir = getPrivateUploadDir("wfh-quota-requests");
  const form = {
    projectName: "Lab", urgencyCategory: "Lainnya", workSummary: "Tes", deliverableOutput: "Laporan",
    evidenceDataUrl: "data:application/pdf;base64,JVBERi0=", evidenceName: schema + ".pdf"
  };
  function call(method, url, id, body = {}, query = {}) {
    const authUser = { id, role: id === "op" ? "operator" : "mahasiswa" };
    return new Promise((resolve, reject) => {
      router.handle({ method, url, authUser, query, body }, {
        statusCode: 200,
        setHeader(k, v) { if (k === "Cache-Control") this.cache = v; },
        status(code) { this.statusCode = code; return this; },
        json(data) {
          if (method === "POST" && data.item) files.add(path.join(uploadDir, path.basename(data.item.evidenceUrl)));
          resolve({ ...data, httpStatus: this.statusCode, cache: this.cache });
        }
      }, reject);
    });
  }
  const preview = (id = "u1", overtimeFrom = "2025-11-01") =>
    call("GET", "/eligible-sessions", id, {}, { overtimeFrom });
  const submit = (p, id = "u1", extras = {}) => call("POST", "/", id, {
    ...form, claimType: "overtime_history", previewToken: p.previewToken, overtimeFrom: p.overtimeFrom, ...extras
  });
  const review = (id, status = "Disetujui", reviewNote = "") =>
    call("PATCH", "/" + id + "/status", "op", { status, reviewNote });
  const cap = n => sql("UPDATE app_settings SET setting_value = $1 WHERE setting_key = 'system'",
    [{ attendanceRules: { wfhBonusMaxMonthlyDays: n } }]);
  const legacy = () => call("POST", "/", "u2", { ...form, attendanceRecordId: "c" });

  await t.test("historical upgrade, account isolation, validation, no-store and stale balances", async () => {
    const r = await preview();
    assert.equal(r.cache, "no-store");
    assert.equal(r.manualOvertimeEnabled, true);
    const p = r.overtimePreview;
    assert.equal(p.targetMonth, "2026-12");
    assert.equal(p.totalMinutes, 200);
    assert.deepEqual(p.sessions.map(s => s.minutes), [80, 120]);
    assert.equal((await preview("u1", "2026-12-18")).overtimePreview.totalMinutes, 0);
    assert.equal((await preview("u1", "2026-12-19")).httpStatus, 400);
    for (const key of ["studentId", "requestedDays", "attendanceRecordId", "overtimeHours", "sessions"]) {
      assert.equal((await submit(p, "u1", { [key]: "x" })).httpStatus, 400);
    }
    assert.equal((await submit(p, "u2")).httpStatus, 409);
    await cap(0);
    assert.equal((await preview()).overtimePreview.requestedDays, 0);
    assert.equal((await submit(p)).httpStatus, 409);
    await cap(3);
    await sql("UPDATE attendance_records SET check_out_at = check_out_at + interval '1 minute' WHERE id='b'");
    assert.equal((await submit(p)).httpStatus, 409);
    await sql("UPDATE attendance_records SET check_out_at = check_out_at - interval '1 minute' WHERE id='b'");
    t.mock.timers.tick(require("../utils/wfhOvertimeHistory").TOKEN_TTL_MS + 1000);
    assert.equal((await submit(p)).httpStatus, 409);
  });

  await t.test("FIFO, competing submissions, cancel, reject, rollback and audit", async () => {
    const p = (await preview()).overtimePreview;
    const results = await Promise.all([submit(p), submit(p)]);
    assert.deepEqual(results.map(r => r.httpStatus).sort(), [201,409]);
    const { item } = results.find(r => r.httpStatus === 201);
    assert.equal(item.attendanceRecordId, null);
    assert.equal(item.overtimeHours, 3);
    assert.deepEqual(item.overtimeSessions.map(s => s.minutes), [80,100]);
    assert.equal((await preview()).overtimePreview.totalMinutes, 20);
    assert.equal((await call("GET","/","u2")).items.length, 0);
    assert.equal((await call("GET","/","op",{}, {claimType:"overtime_history"})).items.length, 1);
    assert.equal((await call("DELETE","/"+item.id,"u2")).httpStatus,403);
    assert.equal((await call("DELETE","/"+item.id,"u1")).httpStatus,200);
    assert.equal((await preview()).overtimePreview.totalMinutes, 200);
    const next = (await submit((await preview()).overtimePreview)).item;
    assert.equal((await review(next.id,"Ditolak")).httpStatus,400);
    assert.equal((await review(next.id,"Ditolak","Kurang jelas")).item.reviewedBy,"op");
    assert.equal((await preview()).overtimePreview.totalMinutes,200);
    const audit = (await sql("SELECT detail FROM audit_logs")).rows[0].detail;
    assert.deepEqual(audit.overtime_sessions, item.overtimeSessions);
    await sql("ALTER TABLE wfh_overtime_allocations ADD CONSTRAINT reject_test CHECK(minutes < 80) NOT VALID");
    const testFiles = async () => (await fs.readdir(uploadDir)).filter(name => name.includes(schema)).sort();
    const before = await testFiles();
    await assert.rejects(submit((await preview()).overtimePreview), { code: "23514" });
    assert.deepEqual(await testFiles(), before);
    await sql("ALTER TABLE wfh_overtime_allocations DROP CONSTRAINT reject_test");
    assert.equal((await preview()).overtimePreview.totalMinutes,200);
  });

  await t.test("pending and approved holiday reduce multi-day history capacity without double counting", async () => {
    await sql(`INSERT INTO attendance_records(id,student_id,attendance_date,status,check_in_at,check_out_at)
      VALUES ('holiday','s2','2026-12-16','Hadir','2026-12-16 01:00Z','2026-12-16 12:00Z');
      UPDATE app_settings SET setting_value = '{"attendanceRules":{"holidays":["2026-12-16"],"wfhBonusMaxMonthlyDays":2}}'`);
    const holiday = await call("POST","/","u2",{ ...form, attendanceRecordId: "holiday" });
    assert.equal(holiday.item.claimType, "holiday");
    const r = await preview("u2");
    assert.equal(r.overtimePreview.totalMinutes,400);
    assert.equal(r.overtimePreview.requestedDays,1);
    await review(holiday.item.id);
    assert.equal((await preview("u2")).overtimePreview.requestedDays,1);
    assert.equal((await submit(r.overtimePreview,"u2")).httpStatus,409);
    await cap(3);
    const p = (await preview("u2")).overtimePreview;
    assert.equal(p.requestedDays,2);
    const multi = await submit(p,"u2");
    assert.equal(multi.item.requestedDays,2);
    assert.equal(multi.item.overtimeHours,6);
    assert.equal((await preview("u2")).monthlyBonusRemaining,0);
    assert.equal((await call("DELETE","/"+multi.item.id,"u2")).httpStatus,200);
  });

  await t.test("race against full claim, partial use and monthly cap shared by both paths", async () => {
    const p = (await preview("u2")).overtimePreview;
    const race = await Promise.all([legacy(),submit(p,"u2")]);
    assert.deepEqual(race.map(r => r.httpStatus).sort(), [201,409]);
    const winner = race.find(r => r.httpStatus === 201).item;
    assert.equal((await preview("u2")).overtimePreview.totalMinutes, winner.claimType === "overtime" ? 0 : 40);
    await call("DELETE","/"+winner.id,"u2");
    await cap(2);
    const partial = (await submit((await preview("u2")).overtimePreview,"u2")).item;
    assert.equal(partial.requestedDays,1);
    await cap(3);
    const balance = await preview("u2");
    assert.equal(balance.sessions[0].eligible,false);
    assert.equal(balance.overtimePreview.totalMinutes,220);
    assert.equal((await legacy()).httpStatus,409);
    await review(partial.id);
    assert.equal((await legacy()).httpStatus,409);
    const rest = await submit((await preview("u2")).overtimePreview,"u2");
    assert.equal(rest.item.overtimeSessions[0].minutes,180);
    assert.equal((await preview("u2")).overtimePreview.totalMinutes,40);
    await cap(1);
    assert.equal((await review(rest.item.id)).httpStatus,400);
    await cap(3);
  });

  await t.test("WIB rollover, approval once in original month and no duplicate bonus", async () => {
    const item = (await submit((await preview()).overtimePreview)).item;
    const settings = async () => (await getWfhStudentSettings()).find(r => r.studentId === "s1");
    assert.equal((await settings()).bonusWfhQuota,0);
    await cap(0);
    assert.equal((await review(item.id)).httpStatus,400);
    await cap(4);
    t.mock.timers.setTime(Date.parse("2026-12-31T16:59:59Z"));
    await sql(`INSERT INTO attendance_records(id,student_id,attendance_date,status,check_in_at,check_out_at)
      VALUES ('late','s2','2026-12-30','Hadir','2026-12-30 01:00Z','2026-12-30 12:00Z')`);
    const stale = (await preview("u2")).overtimePreview;
    assert.ok(stale.previewToken);
    t.mock.timers.tick(1000);
    assert.equal((await submit(stale,"u2")).httpStatus,409);
    assert.equal((await preview()).targetMonth,"2027-01");
    const results = await Promise.all([review(item.id),review(item.id)]);
    assert.deepEqual(results.map(r => r.httpStatus).sort(),[200,409]);
    const approval = results.find(r => r.httpStatus === 200);
    assert.equal(approval.item.targetMonth, "2026-12");
    assert.equal(approval.wfhSummary.bonusWfhQuota, 1);
    assert.equal(await getApprovedWfhBonusForStudent("s1","2026-12"),1);
    assert.equal((await settings()).baseWfhQuota,2);
    assert.equal((await settings()).bonusWfhQuota,0);
    assert.equal((await preview()).overtimePreview.totalMinutes,20);
    assert.equal((await call("DELETE","/"+item.id,"u1")).httpStatus,400);
  });

  await t.test("legacy 045 -> 047 -> 049 -> 050 schema with non-standard claim_type CHECK and NOT NULL columns reconciles cleanly", async () => {
    const legacySchema = "wfhtest_legacy_" + randomUUID().replaceAll("-", "");
    await sql("CREATE SCHEMA " + legacySchema);
    const client = await pool.connect();
    try {
      await client.query("SET search_path TO " + legacySchema);
      await client.query(`
        CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, initials TEXT NOT NULL DEFAULT 'U', role TEXT NOT NULL);
        CREATE TABLE students (id TEXT PRIMARY KEY, user_id TEXT UNIQUE NOT NULL REFERENCES users(id), nim TEXT, status TEXT NOT NULL, tipe TEXT NOT NULL, wfh_quota INT NOT NULL DEFAULT 0);
        CREATE TABLE research_projects (id TEXT PRIMARY KEY, title TEXT NOT NULL, short_title TEXT);
        CREATE TABLE attendance_records (
          id TEXT PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(id), attendance_date DATE NOT NULL,
          status TEXT NOT NULL, check_in_at TIMESTAMPTZ, check_out_at TIMESTAMPTZ,
          auto_checkout BOOLEAN NOT NULL DEFAULT FALSE, checkout_source TEXT
        );
        CREATE TABLE wfh_quota_requests (
          id TEXT PRIMARY KEY,
          student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
          requested_additional_days INTEGER NOT NULL CHECK (requested_additional_days >= 1 AND requested_additional_days <= 31),
          current_quota_snapshot INTEGER NOT NULL DEFAULT 0,
          approved_quota_after INTEGER,
          alasan TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'Menunggu' CHECK (status IN ('Menunggu', 'Disetujui', 'Ditolak')),
          reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          reviewed_at TIMESTAMPTZ,
          review_note TEXT,
          tanggal_pengajuan DATE NOT NULL DEFAULT CURRENT_DATE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        INSERT INTO users(id,name,role) VALUES ('lu1','Legacy User','mahasiswa');
        INSERT INTO students(id,user_id,nim,status,tipe,wfh_quota) VALUES ('ls1','lu1','901','Aktif','Magang',2);
        INSERT INTO wfh_quota_requests(id,student_id,requested_additional_days,alasan) VALUES ('lreq1','ls1',1,'Legacy row');
      `);

      // Apply 047 then simulate a non-standard legacy CHECK constraint name on claim_type
      // AND a pre-existing wfh_claim_source_check alongside lingering NOT NULL legacy columns.
      await client.query(await sqlFile("migrations/047_reconcile_wfh_quota_requests_columns.sql"));
      await client.query(`
        ALTER TABLE wfh_quota_requests
          ADD CONSTRAINT chk_custom_legacy_claim_type CHECK (claim_type IN ('overtime', 'holiday')),
          ALTER COLUMN requested_additional_days SET NOT NULL,
          ALTER COLUMN alasan SET NOT NULL
      `);
      await client.query(await sqlFile("migrations/049_wfh_overtime_history.sql"));
      // Re-inject a rogue claim_type check after wfh_claim_source_check exists and verify 050 cleans it up
      await client.query(`
        ALTER TABLE wfh_quota_requests
          ADD CONSTRAINT wfh_quota_requests_claim_type_check1 CHECK (claim_type IN ('overtime', 'holiday')) NOT VALID
      `);
      await client.query(await sqlFile("migrations/050_reconcile_wfh_overtime_history_constraints.sql"));

      const remainingClaimChecks = await client.query(`
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'wfh_quota_requests'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) ~* '\\mclaim_type\\M'
      `);
      assert.deepEqual(remainingClaimChecks.rows.map(r => r.conname), ["wfh_claim_source_check"]);

      // Verify overtime_history INSERT with NULL attendance_record_id, NULL attendance_date,
      // NULL requested_additional_days, NULL alasan succeeds cleanly!
      await client.query(`
        INSERT INTO wfh_quota_requests (
          id, student_id, attendance_record_id, claim_type, attendance_date, target_month,
          requested_days, total_work_hours, overtime_hours, project_name, urgency_category,
          work_summary, deliverable_output, evidence_url, evidence_name, evidence_mime_type,
          status, overtime_from, overtime_through
        ) VALUES (
          'hist-legacy-1', 'ls1', NULL, 'overtime_history', NULL, '2026-12',
          1, 0, 3.00, 'Lab', 'Lainnya', 'Ringkasan', 'Output',
          '/uploads/wfh-quota-requests/test.pdf', 'test.pdf', 'application/pdf',
          'Menunggu', '2026-12-01'::date, '2026-12-18'::date
        )
      `);

      // Verify readHistory handles infinite / null timestamps without throwing PG 22008
      await client.query(`
        INSERT INTO attendance_records(id,student_id,attendance_date,status,check_in_at,check_out_at)
        VALUES
          ('inf-row','ls1','2026-12-17','Hadir','infinity'::timestamptz,'infinity'::timestamptz),
          ('ok-row','ls1','2026-12-16','Hadir','2026-12-16T01:00:00Z','2026-12-16T12:00:00Z')
      `);
      const { readHistory, computeHistory } = require("../utils/wfhOvertimeHistory");
      const rows = await readHistory(client, "ls1", "2026-12-01", "2026-12-18", true);
      const history = computeHistory({
        studentId: "ls1",
        userId: "lu1",
        from: "2026-12-01",
        today: "2026-12-18",
        settings: {},
        records: rows,
        used: 0,
        pending: 0
      });
      assert.equal(history.preview.totalMinutes, 180);
      assert.equal(history.preview.requestedDays, 1);
    } finally {
      client.release();
      await sql("DROP SCHEMA IF EXISTS " + legacySchema + " CASCADE");
    }
  });
});
