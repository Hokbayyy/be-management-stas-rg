const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

function getTodayDateInJakarta() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date());
}

test("Profile & Logbooks studentId resolution: nim=null, user_id/empty studentId, missing students row (422)", async () => {
  const poolPath = require.resolve("../db/pool");
  const studentResolverPath = require.resolve("../utils/studentResolver");
  const studentDocsPath = require.resolve("../utils/studentDocuments");
  const wfhBonusPath = require.resolve("../utils/wfhQuotaBonus");
  const profileRouterPath = require.resolve("../routes/api/profile");
  const logbooksRouterPath = require.resolve("../routes/api/logbooks");

  const cachePaths = [
    poolPath,
    studentResolverPath,
    studentDocsPath,
    wfhBonusPath,
    profileRouterPath,
    logbooksRouterPath
  ];
  const originals = new Map(cachePaths.map((p) => [p, require.cache[p]]));

  const users = new Map([
    [
      "usr_mhs_nonim",
      {
        id: "usr_mhs_nonim",
        name: "Mahasiswa Tanpa NIM",
        initials: "MT",
        email: "nonim@student.stasrg.local",
        prodi: "Informatika",
        role: "mahasiswa",
        photo_url: null,
        is_active: true
      }
    ],
    [
      "usr_mhs_other",
      {
        id: "usr_mhs_other",
        name: "Mahasiswa Lain",
        initials: "ML",
        email: "other@student.stasrg.local",
        prodi: "Informatika",
        role: "mahasiswa",
        photo_url: null,
        is_active: true
      }
    ],
    [
      "usr_mhs_orphan",
      {
        id: "usr_mhs_orphan",
        name: "Mahasiswa Belum Terdaftar",
        initials: "MB",
        email: "orphan@student.stasrg.local",
        prodi: "Informatika",
        role: "mahasiswa",
        photo_url: null,
        is_active: true
      }
    ]
  ]);

  const students = new Map([
    [
      "STD-NONIM-1",
      {
        id: "STD-NONIM-1",
        user_id: "usr_mhs_nonim",
        nim: null,
        phone: "081234567890",
        angkatan: "2024",
        fakultas: "FIF",
        status: "Aktif",
        tipe: "Riset",
        pembimbing: null,
        bergabung: null,
        bio: null,
        wfh_quota: 2
      }
    ],
    [
      "STD-OTHER-2",
      {
        id: "STD-OTHER-2",
        user_id: "usr_mhs_other",
        nim: "1301219999",
        phone: null,
        angkatan: "2024",
        fakultas: "FIF",
        status: "Aktif",
        tipe: "Riset",
        pembimbing: null,
        bergabung: null,
        bio: null,
        wfh_quota: 2
      }
    ]
  ]);

  const logbooks = [];

  const findStudent = (lookup) => {
    for (const s of students.values()) {
      if (s.id === lookup || s.user_id === lookup) return s;
    }
    return null;
  };

  const mockQuery = async (sql, params = []) => {
    const text = String(sql).trim();
    if (/^(--[^\n]*\n\s*)*(BEGIN|COMMIT|ROLLBACK|ALTER|CREATE|DO\s+\$\$)/i.test(text)) {
      return { rows: [], rowCount: 0 };
    }

    // studentResolver.js lookup
    if (text.includes("FROM students s") && text.includes("WHERE s.id = $1 OR s.user_id = $1")) {
      const s = findStudent(params[0]);
      if (!s) return { rows: [], rowCount: 0 };
      const u = users.get(s.user_id);
      return {
        rows: [{
          id: s.id,
          user_id: s.user_id,
          nim: s.nim,
          status: s.status,
          tipe: s.tipe,
          is_active: u?.is_active ?? true,
          name: u?.name || ""
        }],
        rowCount: 1
      };
    }

    // GET /api/v1/profile/:userId
    if (text.includes("FROM users u") && text.includes("LEFT JOIN students s ON s.user_id = u.id")) {
      const lookup = params[0];
      let u = users.get(lookup);
      let s = null;
      if (u) {
        s = Array.from(students.values()).find((st) => st.user_id === u.id || st.id === u.id) || null;
      } else {
        s = students.get(lookup) || null;
        if (s) u = users.get(s.user_id);
      }
      if (!u) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          id: u.id,
          name: u.name,
          email: u.email,
          prodi: u.prodi,
          role: u.role,
          photo_url: u.photo_url,
          student_id: s?.id || null,
          nim: s?.nim ?? null,
          phone: s?.phone ?? null,
          angkatan: s?.angkatan ?? null,
          fakultas: s?.fakultas ?? null,
          status: s?.status ?? null,
          tipe: s?.tipe ?? null,
          pembimbing: s?.pembimbing ?? null,
          bergabung: s?.bergabung ?? null,
          bio: s?.bio ?? null,
          wfh_quota: s?.wfh_quota ?? 0,
          wfh_used: 0
        }],
        rowCount: 1
      };
    }

    // WFH bonus query
    if (text.includes("FROM wfh_quota_requests")) {
      return { rows: [], rowCount: 0 };
    }

    // Student documents query
    if (text.includes("FROM student_documents")) {
      return { rows: [], rowCount: 0 };
    }

    // INSERT logbook_entries
    if (text.startsWith("INSERT INTO logbook_entries")) {
      const [id, student_id, project_id, date, title, description, output, kendala, has_attachment] = params;
      logbooks.push({
        id,
        student_id,
        project_id,
        date,
        title,
        description,
        output,
        kendala,
        has_attachment
      });
      return { rows: [{ id }], rowCount: 1 };
    }

    // SELECT logbook_entries
    if (text.includes("FROM logbook_entries le")) {
      const filterStudentId = params[0];
      const rows = logbooks
        .filter((item) => !filterStudentId || item.student_id === filterStudentId)
        .map((item) => ({
          ...item,
          student_name: "Mahasiswa Tanpa NIM",
          student_initials: "MT",
          student_photo_url: null,
          project_name: "Logbook Umum",
          comments: [],
          comments_count: 0
        }));
      return { rows, rowCount: rows.length };
    }

    throw new Error(`Unhandled mock SQL: ${text.slice(0, 140)}`);
  };

  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: { pool: { query: mockQuery }, query: mockQuery }
  };
  for (const p of cachePaths.slice(1)) delete require.cache[p];

  let server;
  try {
    const profileRouter = require("../routes/api/profile");
    const logbooksRouter = require("../routes/api/logbooks");

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const uid = req.headers["x-test-user"];
      if (uid && users.has(uid)) {
        const u = users.get(uid);
        req.authUser = { id: u.id, role: u.role, name: u.name };
      }
      next();
    });
    app.use("/api/v1/profile", profileRouter);
    app.use("/api/v1/logbooks", logbooksRouter);

    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const today = getTodayDateInJakarta();

    // 1. Mahasiswa dengan nim = null tetap bisa GET /api/v1/profile/:id (via user_id maupun student_id)
    const profByUser = await fetch(`${baseUrl}/api/v1/profile/usr_mhs_nonim`, {
      headers: { "x-test-user": "usr_mhs_nonim" }
    });
    assert.equal(profByUser.status, 200);
    const profByUserJson = await profByUser.json();
    assert.equal(profByUserJson.student_id, "STD-NONIM-1");
    assert.equal(profByUserJson.studentId, "STD-NONIM-1");
    assert.equal(profByUserJson.nim, null);

    const profByStudent = await fetch(`${baseUrl}/api/v1/profile/STD-NONIM-1`, {
      headers: { "x-test-user": "usr_mhs_nonim" }
    });
    assert.equal(profByStudent.status, 200);
    const profByStudentJson = await profByStudent.json();
    assert.equal(profByStudentJson.student_id, "STD-NONIM-1");
    assert.equal(profByStudentJson.studentId, "STD-NONIM-1");

    // 2. POST /api/v1/logbooks berhasil ketika studentId dikosongkan (resolve dari JWT)
    const postEmpty = await fetch(`${baseUrl}/api/v1/logbooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "usr_mhs_nonim" },
      body: JSON.stringify({
        id: "LB-1",
        date: today,
        title: "Eksperimen tanpa studentId di body",
        description: "Berhasil resolve studentId dari JWT"
      })
    });
    assert.equal(postEmpty.status, 201);
    assert.equal(logbooks[0].student_id, "STD-NONIM-1");

    // 3. POST /api/v1/logbooks berhasil ketika client mengirim users.id sebagai studentId
    const postUserId = await fetch(`${baseUrl}/api/v1/logbooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "usr_mhs_nonim" },
      body: JSON.stringify({
        id: "LB-2",
        studentId: "usr_mhs_nonim",
        date: today,
        title: "Eksperimen dengan users.id",
        description: "Berhasil resolve users.id menjadi students.id"
      })
    });
    assert.equal(postUserId.status, 201);
    assert.equal(logbooks[1].student_id, "STD-NONIM-1");

    // 4. GET /api/v1/logbooks untuk mahasiswa nim=null mengembalikan logbook miliknya
    const getList = await fetch(`${baseUrl}/api/v1/logbooks`, {
      headers: { "x-test-user": "usr_mhs_nonim" }
    });
    assert.equal(getList.status, 200);
    const listJson = await getList.json();
    assert.equal(listJson.length, 2);

    // 5. Spoofing studentId milik mahasiswa lain ditolak 403
    const spoofRes = await fetch(`${baseUrl}/api/v1/logbooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "usr_mhs_nonim" },
      body: JSON.stringify({
        id: "LB-3",
        studentId: "STD-OTHER-2",
        date: today,
        title: "Spoof attempt",
        description: "Harus ditolak"
      })
    });
    assert.equal(spoofRes.status, 403);

    // 6. Mahasiswa tanpa record di tabel students -> HTTP 422 dengan pesan spesifik (POST & GET)
    const orphanPost = await fetch(`${baseUrl}/api/v1/logbooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "usr_mhs_orphan" },
      body: JSON.stringify({
        id: "LB-4",
        date: today,
        title: "Orphan student",
        description: "Tidak ada di tabel students"
      })
    });
    assert.equal(orphanPost.status, 422);
    const orphanPostJson = await orphanPost.json();
    assert.match(orphanPostJson.message, /belum terdaftar di tabel students/i);

    const orphanGet = await fetch(`${baseUrl}/api/v1/logbooks`, {
      headers: { "x-test-user": "usr_mhs_orphan" }
    });
    assert.equal(orphanGet.status, 422);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    for (const [p, orig] of originals.entries()) {
      if (orig) require.cache[p] = orig;
      else delete require.cache[p];
    }
  }
});
