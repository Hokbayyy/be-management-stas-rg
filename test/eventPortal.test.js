const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs/promises");
const path = require("path");
const bcrypt = require("bcrypt");
const express = require("express");
const { PDFDocument } = require("pdf-lib");

const {
  clampCertNamePosY,
  mapPortalRole,
  sanitizeText
} = require("../utils/eventPortalHelpers");
const {
  A4_LANDSCAPE_HEIGHT,
  A4_LANDSCAPE_WIDTH,
  renderEventCertificatePdf
} = require("../utils/eventCertRenderer");

function createInMemoryEventPortalDb() {
  const users = new Map();
  const students = new Map();
  const events = new Map();
  const registrations = new Map();
  const supportTickets = new Map();
  const certReminders = new Map();

  const findEventCount = (eventId) => {
    let count = 0;
    for (const r of registrations.values()) {
      if (r.event_id === eventId) count += 1;
    }
    return count;
  };

  const mockQuery = async (sql, params = []) => {
    const text = String(sql).trim();

    if (/^(--[^\n]*\n\s*)*(BEGIN|COMMIT|ROLLBACK|ALTER|CREATE|DO\s+\$\$)/i.test(text)) {
      return { rows: [], rowCount: 0 };
    }

    // --- USERS / AUTH ---
    if (text.includes("SELECT id FROM users WHERE LOWER(email) = LOWER($1)")) {
      const target = String(params[0] || "").toLowerCase();
      for (const u of users.values()) {
        if (String(u.email || "").toLowerCase() === target) {
          return { rows: [{ id: u.id }], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (text.startsWith("INSERT INTO users")) {
      const [id, name, initials, email, phone, institution, password_hash] = params;
      users.set(id, {
        id,
        name,
        initials,
        role: "external",
        email,
        username: null,
        phone,
        institution,
        is_verified: true,
        password_hash,
        prodi: null,
        photo_url: null,
        is_active: true
      });
      return { rows: [{ id }], rowCount: 1 };
    }

    // Login lookup
    if (text.includes("FROM users u") && text.includes("LEFT JOIN lecturers l")) {
      const ident = String(params[0] || "");
      const identLower = ident.toLowerCase();
      for (const u of users.values()) {
        const s = Array.from(students.values()).find((st) => st.user_id === u.id);
        if (
          u.id === ident ||
          String(u.email || "").toLowerCase() === identLower ||
          String(u.username || "").toLowerCase() === identLower ||
          (s && s.nim === ident)
        ) {
          return {
            rows: [{
              ...u,
              nim: s?.nim || null,
              tipe: s?.tipe || null,
              student_status: s?.status || null,
              withdrawal_at: null,
              scheduled_deletion_at: null,
              nip: null
            }],
            rowCount: 1
          };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // GET /auth/me
    if (text.includes("s.fakultas AS student_fakultas") && text.includes("s.tipe AS student_tipe")) {
      const u = users.get(params[0]);
      if (!u) return { rows: [], rowCount: 0 };
      const s = Array.from(students.values()).find((st) => st.user_id === u.id);
      return {
        rows: [{
          ...u,
          student_fakultas: s?.fakultas || null,
          student_tipe: s?.tipe || null,
          student_status: s?.status || null
        }],
        rowCount: 1
      };
    }

    // Portal Profile GET /
    if (text.includes("FROM event_registrations er") && text.includes("AS events_count")) {
      const u = users.get(params[0]);
      if (!u) return { rows: [], rowCount: 0 };
      const s = Array.from(students.values()).find((st) => st.user_id === u.id);
      let eventsCount = 0;
      for (const r of registrations.values()) {
        if (r.user_id === u.id) eventsCount += 1;
      }
      return {
        rows: [{
          id: u.id,
          name: u.name,
          email: u.email,
          phone: u.phone,
          institution: u.institution,
          role: u.role,
          is_verified: u.is_verified,
          student_phone: s?.phone || null,
          student_fakultas: s?.fakultas || null,
          events_count: eventsCount
        }],
        rowCount: 1
      };
    }

    // Portal Profile PATCH /
    if (text.includes("UPDATE users") && text.includes("institution = CASE WHEN")) {
      const [id, name, initials, hasWhatsapp, whatsapp, hasInstitution, institution] = params;
      const u = users.get(id);
      if (!u) return { rows: [], rowCount: 0 };
      u.name = name;
      if (initials) u.initials = initials;
      if (hasWhatsapp) u.phone = whatsapp;
      if (hasInstitution) u.institution = institution;
      return { rows: [{ id }], rowCount: 1 };
    }

    if (text.includes("UPDATE students") && text.includes("SET phone = $2")) {
      return { rows: [], rowCount: 0 };
    }

    // Password lookup & update
    if (text.includes("SELECT id, password_hash FROM users WHERE id = $1")) {
      const u = users.get(params[0]);
      return u ? { rows: [{ id: u.id, password_hash: u.password_hash }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (text.includes("UPDATE users") && text.includes("SET password_hash = $2")) {
      const u = users.get(params[0]);
      if (!u) return { rows: [], rowCount: 0 };
      u.password_hash = params[1];
      return { rows: [{ id: u.id }], rowCount: 1 };
    }

    // --- EVENTS (ADMIN) ---
    if (text.startsWith("INSERT INTO events")) {
      const [
        id, title, category, speaker, event_date, location, quota,
        poster_url, cert_template_url, cert_name_pos_y, session_qr_token, status,
        description, organizer, format, facilities, scheduleJson,
        signer_name, signer_title, learning_hours, created_by
      ] = params;
      const row = {
        id,
        title,
        category,
        speaker,
        event_date,
        location,
        quota,
        poster_url,
        cert_template_url,
        cert_name_pos_y,
        session_qr_token,
        status,
        description,
        organizer,
        format,
        facilities,
        schedule: JSON.parse(scheduleJson || "[]"),
        signer_name,
        signer_title,
        learning_hours,
        created_by,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      events.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    if (text.includes("FROM events e") && text.includes("GROUP BY e.id") && !text.includes("WHERE e.status = 'PUBLISHED'") && !text.includes("WHERE e.id = $1")) {
      const rows = Array.from(events.values()).map((e) => ({
        ...e,
        registered: findEventCount(e.id)
      }));
      return { rows, rowCount: rows.length };
    }

    if (text.includes("SELECT id, session_qr_token, schedule FROM events WHERE id = $1")) {
      const e = events.get(params[0]);
      return e ? { rows: [e], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (text.startsWith("UPDATE events")) {
      const id = params[0];
      const e = events.get(id);
      if (!e) return { rows: [], rowCount: 0 };
      e.title = params[1];
      e.category = params[2];
      e.speaker = params[3];
      e.event_date = params[4];
      e.location = params[5];
      e.quota = params[6];
      e.poster_url = params[7];
      e.cert_template_url = params[8];
      e.cert_name_pos_y = params[9];
      e.session_qr_token = params[10];
      e.status = params[11];
      if (params[12]) e.description = params[13];
      if (params[14]) e.organizer = params[15];
      if (params[16]) e.format = params[17];
      if (params[18]) e.facilities = params[19];
      e.schedule = JSON.parse(params[20] || "[]");
      if (params[21]) e.signer_name = params[22];
      if (params[23]) e.signer_title = params[24];
      if (params[25]) e.learning_hours = params[26];
      e.updated_at = new Date().toISOString();
      return { rows: [{ ...e, registered: findEventCount(e.id) }], rowCount: 1 };
    }

    if (text.startsWith("DELETE FROM event_registrations WHERE event_id = $1")) {
      for (const [rid, r] of registrations.entries()) {
        if (r.event_id === params[0]) registrations.delete(rid);
      }
      return { rows: [], rowCount: 0 };
    }

    if (text.startsWith("DELETE FROM events WHERE id = $1")) {
      if (!events.has(params[0])) return { rows: [], rowCount: 0 };
      events.delete(params[0]);
      return { rows: [{ id: params[0] }], rowCount: 1 };
    }

    // Admin attendees & export
    if (text.includes("SELECT id FROM events WHERE id = $1 LIMIT 1")) {
      const e = events.get(params[0]);
      return e ? { rows: [{ id: e.id }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (text.includes("SELECT id, title, cert_template_url, cert_name_pos_y") && text.includes("FROM events")) {
      const e = events.get(params[0]);
      return e ? { rows: [e], rowCount: 1 } : { rows: [], rowCount: 0 };
    }

    if (text.includes("FROM event_registrations er") && text.includes("WHERE er.event_id = $1")) {
      const rows = Array.from(registrations.values())
        .filter((r) => r.event_id === params[0])
        .map((r) => {
          const u = users.get(r.user_id) || {};
          return {
            registration_id: r.id,
            name: u.name,
            contact: u.email,
            email: u.email,
            institution: u.institution || null,
            status: r.status,
            registered_at: r.registered_at,
            check_in_time: r.check_in_time
          };
        });
      return { rows, rowCount: rows.length };
    }

    // Manual checkin
    if (text.startsWith("UPDATE event_registrations") && text.includes("WHERE id = $1")) {
      const r = registrations.get(params[0]);
      if (!r) return { rows: [], rowCount: 0 };
      r.status = "ATTENDED";
      if (!r.check_in_time) r.check_in_time = new Date().toISOString();
      return { rows: [r], rowCount: 1 };
    }

    // Publish cert
    if (text.startsWith("UPDATE event_registrations") && text.includes("cert_published = TRUE")) {
      const updated = [];
      for (const r of registrations.values()) {
        if (r.event_id === params[0] && r.status === "ATTENDED") {
          r.cert_published = true;
          if (!r.cert_published_at) r.cert_published_at = new Date().toISOString();
          updated.push({ id: r.id });
        }
      }
      return { rows: updated, rowCount: updated.length };
    }

    // --- PARTICIPANT / INTERNAL ---
    // Catalog
    if (text.includes("FROM events e") && text.includes("WHERE e.status = 'PUBLISHED'") && !text.includes("WHERE e.id = $1")) {
      const rows = Array.from(events.values())
        .filter((e) => e.status === "PUBLISHED")
        .map((e) => {
          const reg = findEventCount(e.id);
          return { ...e, registered: reg, remaining: Math.max(e.quota - reg, 0) };
        });
      return { rows, rowCount: rows.length };
    }

    // Event detail
    if (text.includes("FROM events e") && text.includes("WHERE e.id = $1") && text.includes("AND e.status = 'PUBLISHED'")) {
      const e = events.get(params[0]);
      if (!e || e.status !== "PUBLISHED") return { rows: [], rowCount: 0 };
      const reg = findEventCount(e.id);
      return { rows: [{ ...e, registered: reg, remaining: Math.max(e.quota - reg, 0) }], rowCount: 1 };
    }

    // Registration transaction queries
    if (text.includes("FROM events") && text.includes("FOR UPDATE")) {
      const e = events.get(params[0]);
      if (!e || e.status !== "PUBLISHED") return { rows: [], rowCount: 0 };
      return { rows: [e], rowCount: 1 };
    }

    if (text.includes("FROM event_registrations") && text.includes("WHERE event_id = $1 AND user_id = $2")) {
      for (const r of registrations.values()) {
        if (r.event_id === params[0] && r.user_id === params[1]) {
          return { rows: [{ id: r.id }], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (text.includes("SELECT COUNT(*)::int AS registered") && text.includes("FROM event_registrations")) {
      return { rows: [{ registered: findEventCount(params[0]) }], rowCount: 1 };
    }

    if (text.startsWith("INSERT INTO event_registrations")) {
      const [id, event_id, user_id, ticket_code] = params;
      const row = {
        id,
        event_id,
        user_id,
        ticket_code,
        status: "REGISTERED",
        registered_at: new Date().toISOString(),
        check_in_time: null,
        cert_published: false,
        cert_published_at: null
      };
      registrations.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    // My tickets
    if (text.includes("FROM event_registrations er") && text.includes("WHERE er.user_id = $1")) {
      const rows = Array.from(registrations.values())
        .filter((r) => r.user_id === params[0])
        .map((r) => {
          const e = events.get(r.event_id) || {};
          return {
            event_id: r.event_id,
            title: e.title,
            category: e.category,
            speaker: e.speaker,
            event_date: e.event_date,
            location: e.location,
            cert_template_url: e.cert_template_url,
            cert_name_pos_y: e.cert_name_pos_y,
            ticket_code: r.ticket_code,
            status: r.status,
            registered_at: r.registered_at,
            check_in_time: r.check_in_time,
            cert_published: r.cert_published
          };
        });
      return { rows, rowCount: rows.length };
    }

    // QR Check-in
    if (text.startsWith("UPDATE event_registrations er") && text.includes("e.session_qr_token = $3")) {
      const [ticketCode, userId, qrToken] = params;
      for (const r of registrations.values()) {
        const e = events.get(r.event_id);
        if (
          e &&
          r.ticket_code.toUpperCase() === String(ticketCode).toUpperCase() &&
          r.user_id === userId &&
          r.status === "REGISTERED" &&
          e.session_qr_token === qrToken
        ) {
          r.status = "ATTENDED";
          r.check_in_time = new Date().toISOString();
          return { rows: [r], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // Download cert lookup
    if (text.includes("u.name AS participant_name") && text.includes("WHERE UPPER(er.ticket_code) = $1") && !text.includes("AND er.cert_published = TRUE")) {
      const ticketCode = String(params[0]).toUpperCase();
      for (const r of registrations.values()) {
        if (r.ticket_code.toUpperCase() === ticketCode) {
          const e = events.get(r.event_id) || {};
          const u = users.get(r.user_id) || {};
          return {
            rows: [{
              ...r,
              event_title: e.title,
              cert_template_url: e.cert_template_url,
              cert_name_pos_y: e.cert_name_pos_y,
              participant_name: u.name
            }],
            rowCount: 1
          };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // Public verify certificate
    if (text.includes("AND er.status = 'ATTENDED'") && text.includes("AND er.cert_published = TRUE")) {
      const ticketCode = String(params[0]).toUpperCase();
      for (const r of registrations.values()) {
        if (r.ticket_code.toUpperCase() === ticketCode && r.status === "ATTENDED" && r.cert_published) {
          const e = events.get(r.event_id) || {};
          const u = users.get(r.user_id) || {};
          return {
            rows: [{
              ticket_code: r.ticket_code,
              cert_published_at: r.cert_published_at,
              check_in_time: r.check_in_time,
              registered_at: r.registered_at,
              participant_name: u.name,
              event_title: e.title,
              event_date: e.event_date
            }],
            rowCount: 1
          };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // Cert reminder lookup & upsert
    if (text.includes("SELECT id, ticket_code") && text.includes("FROM event_registrations")) {
      const [ticketCode, userId] = params;
      for (const r of registrations.values()) {
        if (r.ticket_code.toUpperCase() === String(ticketCode).toUpperCase() && r.user_id === userId) {
          return { rows: [{ id: r.id, ticket_code: r.ticket_code }], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    }

    if (text.startsWith("INSERT INTO certificate_reminders")) {
      const [id, userId, ticketCode, enabled] = params;
      certReminders.set(`${userId}:${ticketCode}`, { id, userId, ticketCode, enabled });
      return { rows: [{ id }], rowCount: 1 };
    }

    // Support tickets
    if (text.startsWith("INSERT INTO support_tickets")) {
      const [id, user_id, certificate_code, description] = params;
      const row = {
        id,
        user_id,
        certificate_code,
        description,
        status: "OPEN",
        created_at: new Date().toISOString()
      };
      supportTickets.set(id, row);
      return { rows: [row], rowCount: 1 };
    }

    throw new Error(`Unhandled mock SQL: ${text.slice(0, 140)}`);
  };

  const mockPool = {
    query: mockQuery,
    connect: async () => ({
      query: mockQuery,
      release: () => {}
    })
  };

  return { users, students, events, registrations, supportTickets, certReminders, mockQuery, mockPool };
}

test("eventPortalHelpers role mapping, sanitization, and posY clamp", () => {
  assert.equal(mapPortalRole("operator"), "ADMIN_LAB");
  assert.equal(mapPortalRole("mahasiswa"), "INTERNAL");
  assert.equal(mapPortalRole("dosen"), "INTERNAL");
  assert.equal(mapPortalRole("external"), "EXTERNAL");

  assert.equal(sanitizeText("  <b>Hello</b> <script>x</script> World  "), "Hello x World");
  assert.equal(clampCertNamePosY(0.1), 0.3);
  assert.equal(clampCertNamePosY(0.9), 0.7);
  assert.equal(clampCertNamePosY(0.55), 0.55);
  assert.equal(clampCertNamePosY("invalid"), 0.54);
});

test("renderEventCertificatePdf produces valid A4 Landscape PDF with auto-scaling name", async () => {
  const buf = await renderEventCertificatePdf({
    participantName: "Prof. Dr. Ir. Ahmad Fajar Nugroho Kusumawardhana, S.T., M.Sc., Ph.D.",
    certTemplateUrl: null,
    certNamePosY: 0.54,
    eventTitle: "Seminar Nasional Teknologi STAS-RG",
    ticketCode: "A1B2C3D4"
  });

  assert.equal(buf.slice(0, 5).toString("latin1"), "%PDF-");
  const parsed = await PDFDocument.load(buf);
  assert.equal(parsed.getPageCount(), 1);
  const { width, height } = parsed.getPage(0).getSize();
  assert.ok(Math.abs(width - A4_LANDSCAPE_WIDTH) < 1);
  assert.ok(Math.abs(height - A4_LANDSCAPE_HEIGHT) < 1);
});

test("STAS-RG Event Portal end-to-end HTTP flows (Auth, Profile, Admin, Participant, Internal, Verify, Support)", async () => {
  const poolPath = require.resolve("../db/pool");
  const jwtSessionStorePath = require.resolve("../utils/jwtSessionStore");
  const helpersPath = require.resolve("../utils/eventPortalHelpers");
  const authRouterPath = require.resolve("../routes/api/auth");
  const profileRouterPath = require.resolve("../routes/api/profile");
  const adminEventsRouterPath = require.resolve("../routes/api/adminEvents");
  const userEventsRouterPath = require.resolve("../routes/api/eventPortalUserRoutes");
  const certRouterPath = require.resolve("../routes/api/certificates");
  const supportRouterPath = require.resolve("../routes/api/supportTickets");

  const cachePaths = [
    poolPath,
    jwtSessionStorePath,
    helpersPath,
    authRouterPath,
    profileRouterPath,
    adminEventsRouterPath,
    userEventsRouterPath,
    certRouterPath,
    supportRouterPath
  ];
  const originals = new Map(cachePaths.map((p) => [p, require.cache[p]]));
  const db = createInMemoryEventPortalDb();
  const createdUploads = [];

  // Seed admin (operator) and internal (mahasiswa) accounts
  const adminHash = await bcrypt.hash("AdminPass123", 10);
  const mhsHash = await bcrypt.hash("MhsPass123", 10);
  db.users.set("usr_admin", {
    id: "usr_admin",
    name: "Operator Lab",
    initials: "OL",
    role: "operator",
    email: "admin@stas-rg.ac.id",
    username: "adminlab",
    phone: "08111111111",
    institution: "STAS-RG Lab",
    is_verified: true,
    password_hash: adminHash,
    prodi: null,
    photo_url: null,
    is_active: true
  });
  db.users.set("usr_mhs", {
    id: "usr_mhs",
    name: "Budi Internal",
    initials: "BI",
    role: "mahasiswa",
    email: "budi@student.stas-rg.ac.id",
    username: "budi.mhs",
    phone: "08222222222",
    institution: null,
    is_verified: true,
    password_hash: mhsHash,
    prodi: "Informatika",
    photo_url: null,
    is_active: true
  });
  db.students.set("std_1", {
    id: "std_1",
    user_id: "usr_mhs",
    nim: "1301210001",
    fakultas: "Fakultas Informatika",
    phone: "08222222222",
    tipe: "Riset",
    status: "Aktif"
  });

  // Inject mock pool & session store
  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: { pool: db.mockPool, query: db.mockQuery }
  };
  require.cache[jwtSessionStorePath] = {
    id: jwtSessionStorePath,
    filename: jwtSessionStorePath,
    loaded: true,
    exports: {
      createJwtSession: async () => {},
      generateSessionId: () => "sess_test_1",
      getJwtSessionExpiresAt: () => new Date(Date.now() + 3600000),
      revokeJwtSession: async () => {},
      upgradeSessionToPermanent: async () => {},
      JWT_SESSION_TTL_MS: 3600000,
      JWT_SESSION_EXPIRES_IN: "1h",
      PWA_PERMANENT_TTL_MS: 365 * 24 * 3600000,
      PWA_PERMANENT_EXPIRES_IN: "365d"
    }
  };
  for (const p of cachePaths.slice(2)) delete require.cache[p];

  let server;
  try {
    const authRouter = require("../routes/api/auth");
    const profileRouter = require("../routes/api/profile");
    const adminEventsRouter = require("../routes/api/adminEvents");
    const { createEventPortalUserRouter } = require("../routes/api/eventPortalUserRoutes");
    const certRouter = require("../routes/api/certificates");
    const supportRouter = require("../routes/api/supportTickets");

    const app = express();
    app.use(express.json());
    // Test auth injector via x-test-user header
    app.use((req, _res, next) => {
      const uid = req.headers["x-test-user"];
      if (uid && db.users.has(uid)) {
        const u = db.users.get(uid);
        req.authUser = { id: u.id, role: u.role, name: u.name };
      }
      next();
    });
    app.use("/api/auth", authRouter);
    app.use("/api/profile", profileRouter);
    app.use("/api/admin/events", adminEventsRouter);
    app.use("/api/participant/events", createEventPortalUserRouter({ mode: "participant" }));
    app.use("/api/internal/events", createEventPortalUserRouter({ mode: "internal" }));
    app.use("/api/certificates", certRouter);
    app.use("/api/support", supportRouter);

    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const reqJson = async (method, urlPath, { user = null, body = undefined } = {}) => {
      const headers = {};
      if (user) headers["x-test-user"] = user;
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const json = await res.json();
      return { status: res.status, headers: res.headers, body: json };
    };

    // 1. Register external participant
    const regRes = await reqJson("POST", "/api/auth/register", {
      body: {
        name: "Dr. <b>Ahmad Fajar</b>, M.Sc.",
        email: "ahmad.fajar@email.com",
        whatsapp: "+6281234567890",
        institution: "Universitas Indonesia",
        password: "PasswordRahasia123"
      }
    });
    assert.equal(regRes.status, 201);
    assert.equal(regRes.body.success, true);
    assert.equal(regRes.body.data.role, "EXTERNAL");
    assert.equal(regRes.body.data.name, "Dr. Ahmad Fajar, M.Sc.");
    const extUserId = regRes.body.data.userId;

    // Duplicate email -> 409
    const dupReg = await reqJson("POST", "/api/auth/register", {
      body: {
        name: "Duplicate",
        email: "ahmad.fajar@email.com",
        whatsapp: "+6281234567890",
        institution: "UI",
        password: "PasswordRahasia123"
      }
    });
    assert.equal(dupReg.status, 409);

    // 2. Login (webseminar `login` + `remember` field, backward-compatible response)
    const loginRes = await reqJson("POST", "/api/auth/login", {
      body: { login: "ahmad.fajar@email.com", password: "PasswordRahasia123", remember: true }
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.body.success, true);
    assert.equal(loginRes.body.data.role, "EXTERNAL");
    assert.equal(loginRes.body.data.userId, extUserId);
    assert.equal(loginRes.body.user.id, extUserId);
    assert.equal(loginRes.body.user.role, "external");
    assert.ok(loginRes.body.token);

    // 3. GET /api/auth/me & POST /api/auth/logout
    const meUnauth = await reqJson("GET", "/api/auth/me");
    assert.equal(meUnauth.status, 401);

    const meRes = await reqJson("GET", "/api/auth/me", { user: "usr_mhs" });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.success, true);
    assert.equal(meRes.body.data.role, "INTERNAL");
    assert.equal(meRes.body.data.institution, "Fakultas Informatika");
    assert.equal(meRes.body.user.role, "mahasiswa");

    const logoutRes = await reqJson("POST", "/api/auth/logout", { user: extUserId });
    assert.equal(logoutRes.status, 200);
    assert.equal(logoutRes.body.success, true);

    // 4. Profile GET / PATCH / password + IDOR check
    const profRes = await reqJson("GET", "/api/profile", { user: extUserId });
    assert.equal(profRes.status, 200);
    assert.equal(profRes.body.data.email, "ahmad.fajar@email.com");
    assert.equal(profRes.body.data.eventsCount, 0);

    const patchProf = await reqJson("PATCH", "/api/profile", {
      user: extUserId,
      body: {
        name: "Dr. Ahmad Fajar Updated",
        whatsapp: "081234567899",
        institution: "Departemen Sains Data",
        email: "hacked@evil.com" // must be ignored (read-only)
      }
    });
    assert.equal(patchProf.status, 200);
    assert.equal(patchProf.body.data.name, "Dr. Ahmad Fajar Updated");
    assert.equal(patchProf.body.data.email, "ahmad.fajar@email.com");

    const badPass = await reqJson("PATCH", "/api/profile/password", {
      user: extUserId,
      body: { currentPassword: "WrongPassword", newPassword: "NewPassword456", confirmPassword: "NewPassword456" }
    });
    assert.equal(badPass.status, 401);

    const okPass = await reqJson("PATCH", "/api/profile/password", {
      user: extUserId,
      body: { currentPassword: "PasswordRahasia123", newPassword: "NewPassword456", confirmPassword: "NewPassword456" }
    });
    assert.equal(okPass.status, 200);
    assert.equal(okPass.body.success, true);

    // IDOR guard on legacy /:userId
    const idorGet = await reqJson("GET", "/api/profile/usr_mhs", { user: extUserId });
    assert.equal(idorGet.status, 403);

    // 5. Admin event CRUD + role guards
    const nonAdminCreate = await reqJson("POST", "/api/admin/events/manage", {
      user: extUserId,
      body: { title: "Unauthorized", category: "Seminar", quota: 10, status: "PUBLISHED" }
    });
    assert.equal(nonAdminCreate.status, 401);

    const createEvent = await reqJson("POST", "/api/admin/events/manage", {
      user: "usr_admin",
      body: {
        title: "Seminar Nasional AI STAS-RG",
        category: "Seminar",
        speaker: "Prof. Hendra",
        eventDate: "2026-10-18T02:00:00.000Z",
        location: "Auditorium Utama",
        quota: 2,
        certNamePosY: 0.54,
        sessionQrToken: "",
        status: "PUBLISHED",
        description: "Seminar riset AI.",
        format: "Hybrid Mode",
        facilities: "E-Sertifikat",
        schedule: [{ time: "08.30 - 09.00", title: "Check-in", description: "Scan QR", category: "Check-in" }]
      }
    });
    assert.equal(createEvent.status, 201);
    const eventId = createEvent.body.data.id;
    const qrToken = createEvent.body.data.sessionQrToken;
    assert.equal(qrToken.length, 24);

    // Update preserves QR token when empty
    const updateEvent = await reqJson("PUT", "/api/admin/events/manage", {
      user: "usr_admin",
      body: {
        id: eventId,
        title: "Seminar Nasional AI STAS-RG 2026",
        category: "Seminar",
        speaker: "Prof. Hendra",
        eventDate: "2026-10-18T02:00:00.000Z",
        location: "Auditorium Utama",
        quota: 2,
        certNamePosY: 0.55,
        sessionQrToken: "",
        status: "PUBLISHED"
      }
    });
    assert.equal(updateEvent.status, 200);
    assert.equal(updateEvent.body.data.sessionQrToken, qrToken);

    // 6. Catalog & Event Detail (public participant + guarded internal)
    const pubCatalog = await reqJson("GET", "/api/participant/events/catalog");
    assert.equal(pubCatalog.status, 200);
    assert.equal(pubCatalog.body.data.length, 1);
    assert.equal(pubCatalog.body.data[0].remaining, 2);

    const pubDetail = await reqJson("GET", `/api/participant/events/${eventId}`);
    assert.equal(pubDetail.status, 200);
    assert.equal(pubDetail.body.data.format, "Hybrid Mode");
    assert.equal(pubDetail.body.data.schedule.length, 1);

    const intUnauth = await reqJson("GET", "/api/internal/events/catalog");
    assert.equal(intUnauth.status, 401);

    const intForbidden = await reqJson("GET", "/api/internal/events/catalog", { user: extUserId });
    assert.equal(intForbidden.status, 403);

    const intCatalog = await reqJson("GET", "/api/internal/events/catalog", { user: "usr_mhs" });
    assert.equal(intCatalog.status, 200);
    assert.equal(intCatalog.body.data.length, 1);

    // 7. Register (external + internal), duplicate 409, quota full 409
    const regExt = await reqJson("POST", "/api/participant/events/register", {
      user: extUserId,
      body: { eventId }
    });
    assert.equal(regExt.status, 201);
    const extTicket = regExt.body.data.ticketCode;
    assert.match(extTicket, /^[A-F0-9]{8}$/);

    const regExtDup = await reqJson("POST", "/api/participant/events/register", {
      user: extUserId,
      body: { eventId }
    });
    assert.equal(regExtDup.status, 409);

    const regMhs = await reqJson("POST", "/api/internal/events/register", {
      user: "usr_mhs",
      body: { eventId }
    });
    assert.equal(regMhs.status, 201);
    const mhsTicket = regMhs.body.data.ticketCode;

    // Quota is 2 -> 3rd registration must return 409
    const regAdminQuotaFull = await reqJson("POST", "/api/participant/events/register", {
      user: "usr_admin",
      body: { eventId }
    });
    assert.equal(regAdminQuotaFull.status, 409);

    // 8. My Tickets enriched fields
    const myTickets = await reqJson("GET", "/api/participant/events/my-tickets", { user: extUserId });
    assert.equal(myTickets.status, 200);
    assert.equal(myTickets.body.data.length, 1);
    assert.equal(myTickets.body.data[0].location, "Auditorium Utama");
    assert.equal(myTickets.body.data[0].category, "Seminar");

    // 9. Check-in QR (wrong token -> 404, valid -> 200, second time -> 404)
    const badCheckin = await reqJson("POST", "/api/participant/events/check-in", {
      user: extUserId,
      body: { ticketCode: extTicket, sessionQrToken: "wrong_token" }
    });
    assert.equal(badCheckin.status, 404);

    const okCheckin = await reqJson("POST", "/api/participant/events/check-in", {
      user: extUserId,
      body: { ticketCode: extTicket, sessionQrToken: qrToken }
    });
    assert.equal(okCheckin.status, 200);
    assert.equal(okCheckin.body.data.status, "ATTENDED");

    const dupCheckin = await reqJson("POST", "/api/participant/events/check-in", {
      user: extUserId,
      body: { ticketCode: extTicket, sessionQrToken: qrToken }
    });
    assert.equal(dupCheckin.status, 404);

    // 10. Admin attendees list + manual check-in + CSV export
    const attendeesRes = await reqJson("GET", `/api/admin/events/attendees?eventId=${eventId}`, { user: "usr_admin" });
    assert.equal(attendeesRes.status, 200);
    assert.equal(attendeesRes.body.data.length, 2);

    const mhsReg = attendeesRes.body.data.find((a) => a.status === "REGISTERED");
    assert.ok(mhsReg);

    const manualRes = await reqJson("PATCH", "/api/admin/events/manual-checkin", {
      user: "usr_admin",
      body: { registrationId: mhsReg.registrationId }
    });
    assert.equal(manualRes.status, 200);
    assert.equal(manualRes.body.data.status, "ATTENDED");

    const csvRes = await fetch(`${baseUrl}/api/admin/events/attendees/export?eventId=${eventId}`, {
      headers: { "x-test-user": "usr_admin" }
    });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get("content-type"), /text\/csv/i);
    const csvText = await csvRes.text();
    assert.match(csvText, /registrationId,name,email,institution,status,registeredAt,checkInTime/);
    assert.match(csvText, /Dr\. Ahmad Fajar Updated/);

    // 11. Certificate download blocked before publish (403), anti-IDOR (403)
    const prePublishDl = await fetch(`${baseUrl}/api/participant/events/download-cert?ticketCode=${extTicket}`, {
      headers: { "x-test-user": extUserId }
    });
    assert.equal(prePublishDl.status, 403);

    const idorDl = await fetch(`${baseUrl}/api/participant/events/download-cert?ticketCode=${extTicket}`, {
      headers: { "x-test-user": "usr_mhs" }
    });
    assert.equal(idorDl.status, 403);

    // 12. Publish cert -> download PDF + preview PDF + public verify
    const pubCert = await reqJson("POST", "/api/admin/events/publish-cert", {
      user: "usr_admin",
      body: { eventId }
    });
    assert.equal(pubCert.status, 200);
    assert.equal(pubCert.body.published, 2);

    const dlCert = await fetch(`${baseUrl}/api/participant/events/download-cert?ticketCode=${extTicket}`, {
      headers: { "x-test-user": extUserId }
    });
    assert.equal(dlCert.status, 200);
    assert.equal(dlCert.headers.get("content-type"), "application/pdf");
    const dlBuf = Buffer.from(await dlCert.arrayBuffer());
    assert.equal(dlBuf.slice(0, 5).toString("latin1"), "%PDF-");

    const previewRes = await fetch(`${baseUrl}/api/admin/events/cert-preview?eventId=${eventId}&posY=0.52&sampleName=Test%20Preview`, {
      headers: { "x-test-user": "usr_admin" }
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get("content-type"), "application/pdf");
    const prevBuf = Buffer.from(await previewRes.arrayBuffer());
    assert.equal(prevBuf.slice(0, 5).toString("latin1"), "%PDF-");

    const verifyOk = await reqJson("GET", `/api/certificates/verify/${mhsTicket}`);
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.body.data.valid, true);
    assert.equal(verifyOk.body.data.participantName, "Budi Internal");

    const verifyMissing = await reqJson("GET", "/api/certificates/verify/ZZZZ9999");
    assert.equal(verifyMissing.status, 404);

    // 13. Support ticket & cert reminder
    const tktRes = await reqJson("POST", "/api/support/tickets", {
      user: extUserId,
      body: { certificateCode: extTicket, description: "Mohon perbaiki gelar pada e-sertifikat." }
    });
    assert.equal(tktRes.status, 201);
    assert.equal(tktRes.body.data.status, "OPEN");

    const remRes = await reqJson("POST", "/api/participant/events/cert-reminder", {
      user: extUserId,
      body: { ticketCode: extTicket, enabled: true }
    });
    assert.equal(remRes.status, 200);
    assert.equal(remRes.body.data.enabled, true);

    // 14. Admin upload (multipart/form-data PNG)
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64"
    );
    const form = new FormData();
    form.append("type", "poster");
    form.append("file", new Blob([tinyPng], { type: "image/png" }), "poster-test.png");
    const uploadRes = await fetch(`${baseUrl}/api/admin/events/upload`, {
      method: "POST",
      headers: { "x-test-user": "usr_admin" },
      body: form
    });
    assert.equal(uploadRes.status, 201);
    const uploadJson = await uploadRes.json();
    assert.equal(uploadJson.success, true);
    assert.equal(uploadJson.data.mimeType, "image/png");
    assert.match(uploadJson.data.url, /\/uploads\/events\//);
    createdUploads.push(path.join(__dirname, "../public/uploads/events", uploadJson.data.filename));

    // 15. Delete event
    const delRes = await reqJson("DELETE", "/api/admin/events/manage", {
      user: "usr_admin",
      body: { id: eventId }
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.success, true);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    for (const filePath of createdUploads) {
      await fs.unlink(filePath).catch(() => {});
    }
    for (const [p, orig] of originals.entries()) {
      if (orig) require.cache[p] = orig;
      else delete require.cache[p];
    }
  }
});

test("Event Portal Swagger UI & OpenAPI 3.0.3 JSON serve only Event Portal endpoints", async () => {
  const eventPortalDocsRouter = require("../routes/api/eventPortalDocs");
  const app = express();
  app.use("/api/docs/event-portal", eventPortalDocsRouter);

  let server;
  try {
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const jsonRes = await fetch(`${baseUrl}/api/docs/event-portal/openapi.json`);
    assert.equal(jsonRes.status, 200);
    const spec = await jsonRes.json();
    assert.equal(spec.openapi, "3.0.3");
    assert.equal(spec.info.title, "STAS-RG Event Portal API");

    const paths = Object.keys(spec.paths);
    assert.ok(paths.includes("/api/admin/events/manage"));
    assert.ok(paths.includes("/api/participant/events/catalog"));
    assert.ok(paths.includes("/api/internal/events/catalog"));
    assert.ok(paths.includes("/api/certificates/verify/{ticketCode}"));
    assert.ok(paths.includes("/api/support/tickets"));
    // Ensure internal lab routes are not included
    assert.ok(!paths.some((p) => p.includes("/picket") || p.includes("/students") || p.includes("/research")));

    const uiRes = await fetch(`${baseUrl}/api/docs/event-portal/`);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.match(html, /swagger-ui/i);
    assert.match(html, /STAS-RG Event Portal API/);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
