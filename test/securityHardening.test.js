const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { assertSafeOutboundUrl, isPrivateOrReservedIp } = require("../utils/ssrfGuard");
const {
  assertValidUploadedBuffer,
  matchesDeclaredMimeType,
  resolveContainedUploadPath
} = require("../utils/uploadSecurity");
const { hasControlChars } = require("../utils/securityValidation");
const { buildCsvBuffer } = require("../utils/exportFiles");
const { authorizePrivateUploadAccess, resolveExistingUploadFile } = require("../utils/privateUploadGuard");
const {
  clearAllSseTickets,
  consumeSseTicket,
  issueSseTicket,
  resolveSseScopeFromPath
} = require("../utils/sseTicketStore");

test("ssrfGuard blocks private, loopback, metadata, CGNAT, and IPv4-mapped IPv6 addresses", () => {
  for (const ip of [
    "127.0.0.1",
    "10.0.0.5",
    "172.16.0.1",
    "192.168.1.10",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1"
  ]) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be rejected`);
  }

  assert.equal(isPrivateOrReservedIp("8.8.8.8"), false);
  assert.equal(isPrivateOrReservedIp("142.250.190.46"), false);
});

test("ssrfGuard validates DNS resolution, protocol, port, and host allowlist", async () => {
  await assert.rejects(
    () =>
      assertSafeOutboundUrl("https://evil.example/push", {
        allowedHostSuffixes: ["fcm.googleapis.com"],
        lookupFn: async () => [{ address: "142.250.190.46", family: 4 }]
      }),
    /tidak termasuk daftar/
  );

  await assert.rejects(
    () =>
      assertSafeOutboundUrl("https://fcm.googleapis.com:8443/fcm/send/abc", {
        allowedHostSuffixes: ["fcm.googleapis.com"],
        lookupFn: async () => [{ address: "142.250.190.46", family: 4 }]
      }),
    /Port URL/
  );

  await assert.rejects(
    () =>
      assertSafeOutboundUrl("https://fcm.googleapis.com/fcm/send/abc", {
        allowedHostSuffixes: ["fcm.googleapis.com"],
        lookupFn: async () => [{ address: "127.0.0.1", family: 4 }]
      }),
    /IP internal/
  );

  const parsed = await assertSafeOutboundUrl("https://fcm.googleapis.com/fcm/send/abc", {
    allowedHostSuffixes: ["fcm.googleapis.com"],
    lookupFn: async () => [{ address: "142.250.190.46", family: 4 }]
  });
  assert.equal(parsed.hostname, "fcm.googleapis.com");
});

test("uploadSecurity validates magic bytes and prevents path traversal", () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const jpegHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const pdfHeader = Buffer.from("%PDF-1.7\n");
  const htmlSpoof = Buffer.from("<html><body>alert</body></html>");

  assert.equal(matchesDeclaredMimeType(pngHeader, "image/png"), true);
  assert.equal(matchesDeclaredMimeType(jpegHeader, "image/jpeg"), true);
  assert.equal(matchesDeclaredMimeType(pdfHeader, "application/pdf"), true);

  assert.equal(matchesDeclaredMimeType(htmlSpoof, "image/png"), false);
  assert.equal(matchesDeclaredMimeType(htmlSpoof, "application/pdf"), false);
  assert.equal(matchesDeclaredMimeType(htmlSpoof, "text/plain"), false);
  assert.throws(() => assertValidUploadedBuffer(htmlSpoof, "image/png"), (err) => err.statusCode === 400);

  const root = path.join(__dirname, "..", "public", "uploads", "logbooks");
  assert.equal(resolveContainedUploadPath(root, "/uploads/logbooks/", "/uploads/logbooks/../../.env"), null);
  assert.equal(resolveContainedUploadPath(root, "/uploads/logbooks/", "/uploads/logbooks/sub/file.pdf"), null);
  assert.ok(resolveContainedUploadPath(root, "/uploads/logbooks/", "/uploads/logbooks/123-abc-file.pdf"));
});

test("hasControlChars rejects deeply nested payloads safely", () => {
  let obj = { ok: "value" };
  for (let i = 0; i < 30; i += 1) {
    obj = { nested: obj };
  }
  assert.equal(hasControlChars(obj), true);
  assert.equal(hasControlChars({ normal: "hello world" }), false);
});

test("buildCsvBuffer neutralizes formula characters in data rows", () => {
  const csv = buildCsvBuffer(["Nama", "Catatan"], [["=CMD()", "+SUM(A1:A2)"]]).toString("utf8");
  assert.match(csv, /'=CMD\(\)/);
  assert.match(csv, /'\+SUM\(A1:A2\)/);
});

test("privateUploadGuard enforces authentication, role boundaries, and DB ownership", async () => {
  const emptyQuery = async () => ({ rowCount: 0, rows: [] });
  const hitQuery = async () => ({ rowCount: 1, rows: [{ "?column?": 1 }] });

  // Unauthenticated denied (401)
  const unauth = await authorizePrivateUploadAccess({
    category: "leave-requests",
    canonicalUrl: "/uploads/leave-requests/doc.pdf",
    userId: null,
    role: "",
    queryFn: emptyQuery
  });
  assert.equal(unauth.allowed, false);
  assert.equal(unauth.status, 401);

  // External self-registered user blocked from private lab uploads, allowed on profile avatars
  const extLeave = await authorizePrivateUploadAccess({
    category: "leave-requests",
    canonicalUrl: "/uploads/leave-requests/doc.pdf",
    userId: "usr_ext_1",
    role: "external",
    queryFn: hitQuery
  });
  assert.equal(extLeave.allowed, false);
  assert.equal(extLeave.status, 403);

  const extProfile = await authorizePrivateUploadAccess({
    category: "profile",
    canonicalUrl: "/uploads/profile/avatar.png",
    userId: "usr_ext_1",
    role: "external",
    queryFn: emptyQuery
  });
  assert.equal(extProfile.allowed, true);

  // Mahasiswa denied on operator-only archives and other students' files
  const mhsArchive = await authorizePrivateUploadAccess({
    category: "activities",
    canonicalUrl: "/uploads/activities/notulensi.pdf",
    userId: "usr_mhs_1",
    role: "mahasiswa",
    queryFn: hitQuery
  });
  assert.equal(mhsArchive.allowed, false);
  assert.equal(mhsArchive.status, 403);

  const mhsOtherLeave = await authorizePrivateUploadAccess({
    category: "leave-requests",
    canonicalUrl: "/uploads/leave-requests/other.pdf",
    userId: "usr_mhs_1",
    role: "mahasiswa",
    queryFn: emptyQuery
  });
  assert.equal(mhsOtherLeave.allowed, false);

  const mhsOwnLeave = await authorizePrivateUploadAccess({
    category: "leave-requests",
    canonicalUrl: "/uploads/leave-requests/mine.pdf",
    userId: "usr_mhs_1",
    role: "mahasiswa",
    queryFn: hitQuery
  });
  assert.equal(mhsOwnLeave.allowed, true);

  // Path traversal rejected by file resolver
  assert.equal(await resolveExistingUploadFile("leave-requests", "../../.env"), null);
  assert.equal(await resolveExistingUploadFile("unknown-cat", "file.pdf"), null);
});

test("sseTicketStore issues single-use, scope-bound, short-lived tickets", () => {
  clearAllSseTickets();

  assert.equal(resolveSseScopeFromPath("/api/v1/notifications/stream"), "notifications");
  assert.equal(
    resolveSseScopeFromPath("/api/v1/research/PRJ-01/chat/mqtt-stream"),
    "research_chat:PRJ-01"
  );
  assert.equal(resolveSseScopeFromPath("/api/v1/students"), null);

  const issued = issueSseTicket({
    userId: "usr_1",
    role: "mahasiswa",
    name: "Test User",
    sessionId: "JTS-123",
    scope: "notifications"
  });
  assert.ok(issued.ticket && issued.ticket.length >= 32);

  // Wrong scope rejects AND burns the single-use ticket
  assert.equal(consumeSseTicket(issued.ticket, "research_chat:PRJ-01"), null);
  assert.equal(consumeSseTicket(issued.ticket, "notifications"), null);

  // Valid scope succeeds exactly once, replay fails
  const second = issueSseTicket({
    userId: "usr_2",
    role: "operator",
    sessionId: "JTS-456",
    scope: "research_chat:PRJ-01"
  });
  const consumed = consumeSseTicket(second.ticket, "research_chat:PRJ-01");
  assert.equal(consumed?.userId, "usr_2");
  assert.equal(consumed?.sessionId, "JTS-456");
  assert.equal(consumeSseTicket(second.ticket, "research_chat:PRJ-01"), null);
});
