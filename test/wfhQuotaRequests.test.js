const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseRequestedAdditionalDays,
  parseReason,
  assertStudentCanRequestWfhQuota,
  computeApprovedWfhQuotaAfter,
  reviewWfhQuotaRequest
} = require("../utils/wfhQuotaRequests");
const { pickLeaveAttachment } = require("../utils/leaveAttachmentStorage");

function createMockDbClient({ requestRow, studentRow }) {
  const state = {
    request: requestRow ? { ...requestRow } : null,
    student: studentRow ? { ...studentRow } : null,
    committed: 0,
    rolledBack: 0,
    auditLogs: [],
    studentQuotaUpdates: 0
  };

  const client = {
    state,
    async query(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, " ").trim();

      if (normalized.startsWith("CREATE TABLE IF NOT EXISTS wfh_quota_requests")) {
        return { rowCount: 0, rows: [] };
      }
      if (normalized === "BEGIN") {
        return { rowCount: 0, rows: [] };
      }
      if (normalized === "COMMIT") {
        state.committed += 1;
        return { rowCount: 0, rows: [] };
      }
      if (normalized === "ROLLBACK") {
        state.rolledBack += 1;
        return { rowCount: 0, rows: [] };
      }
      if (normalized.includes("FROM wfh_quota_requests WHERE id = $1")) {
        if (!state.request || state.request.id !== params[0]) {
          return { rowCount: 0, rows: [] };
        }
        return { rowCount: 1, rows: [{ ...state.request }] };
      }
      if (normalized.includes("FROM students s JOIN users u ON u.id = s.user_id WHERE s.id = $1")) {
        if (!state.student || state.student.id !== params[0]) {
          return { rowCount: 0, rows: [] };
        }
        return { rowCount: 1, rows: [{ ...state.student }] };
      }
      if (normalized.startsWith("UPDATE students SET wfh_quota = $2")) {
        state.student.wfh_quota = params[1];
        state.studentQuotaUpdates += 1;
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith("UPDATE wfh_quota_requests SET status = 'Disetujui'")) {
        state.request.status = "Disetujui";
        state.request.reviewed_by = params[1];
        state.request.review_note = params[2];
        state.request.current_quota_snapshot = params[3];
        state.request.approved_quota_after = params[4];
        state.request.applied_at = "2026-12-14T00:00:00.000Z";
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith("UPDATE wfh_quota_requests SET status = 'Ditolak'")) {
        state.request.status = "Ditolak";
        state.request.reviewed_by = params[1];
        state.request.review_note = params[2];
        return { rowCount: 1, rows: [] };
      }
      if (normalized.startsWith("INSERT INTO audit_logs")) {
        state.auditLogs.push({
          id: params[0],
          userId: params[1],
          action: params[2],
          detail: JSON.parse(params[3])
        });
        return { rowCount: 1, rows: [] };
      }

      throw new Error(`Unexpected SQL in mock client: ${normalized}`);
    }
  };

  return client;
}

test("parseRequestedAdditionalDays only accepts integers between 1 and 31", () => {
  assert.equal(parseRequestedAdditionalDays(1), 1);
  assert.equal(parseRequestedAdditionalDays("5"), 5);
  assert.equal(parseRequestedAdditionalDays(31), 31);

  for (const invalid of [0, -1, 1.5, 32, "", null, undefined, "abc"]) {
    assert.throws(
      () => parseRequestedAdditionalDays(invalid),
      (err) => err?.statusCode === 400
    );
  }
});

test("parseReason requires non-empty text within 2000 chars", () => {
  assert.equal(parseReason("  Kebutuhan lab penuh  "), "Kebutuhan lab penuh");
  assert.throws(() => parseReason("   "), (err) => err?.statusCode === 400);
  assert.throws(() => parseReason("x".repeat(2001)), (err) => err?.statusCode === 400);
});

test("assertStudentCanRequestWfhQuota allows active Magang and Riset students only", () => {
  assert.doesNotThrow(() => assertStudentCanRequestWfhQuota({ id: "STD-1", tipe: "Magang", status: "Aktif" }));
  assert.doesNotThrow(() => assertStudentCanRequestWfhQuota({ id: "STD-2", tipe: "Riset", status: "Aktif" }));

  assert.throws(() => assertStudentCanRequestWfhQuota(null), (err) => err?.statusCode === 404);
  assert.throws(
    () => assertStudentCanRequestWfhQuota({ id: "STD-3", tipe: "Magang", status: "Alumni" }),
    (err) => err?.statusCode === 403
  );
  assert.throws(
    () => assertStudentCanRequestWfhQuota({ id: "STD-4", tipe: "Riset", status: "Mengundurkan Diri" }),
    (err) => err?.statusCode === 403
  );
});

test("computeApprovedWfhQuotaAfter adds permanently onto existing monthly quota", () => {
  assert.equal(computeApprovedWfhQuotaAfter(0, 2), 2);
  assert.equal(computeApprovedWfhQuotaAfter(4, 3), 7);
  assert.equal(computeApprovedWfhQuotaAfter(-5, 2), 2);
});

test("reviewWfhQuotaRequest approves permanently for Riset student and prevents double application", async () => {
  const notifications = [];
  const client = createMockDbClient({
    requestRow: {
      id: "WFHQ-101",
      student_id: "STD-RISET-1",
      requested_additional_days: 3,
      status: "Menunggu",
      applied_at: null
    },
    studentRow: {
      id: "STD-RISET-1",
      user_id: "USR-RISET-1",
      tipe: "Riset",
      status: "Aktif",
      wfh_quota: 0,
      student_name: "Budi Riset"
    }
  });

  const result = await reviewWfhQuotaRequest({
    id: "WFHQ-101",
    reviewerUserId: "OP-01",
    body: { status: "Disetujui", reviewNote: "Disetujui untuk riset lapangan." },
    client,
    notifyFn: async (payload) => notifications.push(payload)
  });

  assert.deepEqual(result, {
    id: "WFHQ-101",
    studentId: "STD-RISET-1",
    status: "Disetujui",
    requestedAdditionalDays: 3,
    previousWfhQuota: 0,
    approvedQuotaAfter: 3,
    reviewNote: "Disetujui untuk riset lapangan."
  });
  assert.equal(client.state.student.wfh_quota, 3);
  assert.equal(client.state.studentQuotaUpdates, 1);
  assert.equal(client.state.request.status, "Disetujui");
  assert.equal(client.state.request.approved_quota_after, 3);
  assert.equal(client.state.committed, 1);
  assert.equal(client.state.rolledBack, 0);
  assert.equal(client.state.auditLogs.length, 1);
  assert.equal(client.state.auditLogs[0].action, "Approve");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].recipientUserId, "USR-RISET-1");
  assert.equal(notifications[0].eventId, "wfh_quota_request");

  await assert.rejects(
    () =>
      reviewWfhQuotaRequest({
        id: "WFHQ-101",
        reviewerUserId: "OP-01",
        body: { status: "Disetujui" },
        client,
        notifyFn: async (payload) => notifications.push(payload)
      }),
    (err) => err?.statusCode === 409
  );
  assert.equal(client.state.student.wfh_quota, 3);
  assert.equal(client.state.studentQuotaUpdates, 1);
  assert.equal(client.state.rolledBack, 1);
});

test("reviewWfhQuotaRequest adds onto existing Magang monthly quota without replacing it", async () => {
  const client = createMockDbClient({
    requestRow: {
      id: "WFHQ-102",
      student_id: "STD-MAGANG-1",
      requested_additional_days: 2,
      status: "Menunggu",
      applied_at: null
    },
    studentRow: {
      id: "STD-MAGANG-1",
      user_id: "USR-MAGANG-1",
      tipe: "Magang",
      status: "Aktif",
      wfh_quota: 4,
      student_name: "Siti Magang"
    }
  });

  const result = await reviewWfhQuotaRequest({
    id: "WFHQ-102",
    reviewerUserId: "OP-01",
    body: { status: "Disetujui" },
    client,
    notifyFn: async () => {}
  });

  assert.equal(result.previousWfhQuota, 4);
  assert.equal(result.approvedQuotaAfter, 6);
  assert.equal(client.state.student.wfh_quota, 6);
});

test("reviewWfhQuotaRequest keeps student wfh_quota unchanged when rejected", async () => {
  const notifications = [];
  const client = createMockDbClient({
    requestRow: {
      id: "WFHQ-103",
      student_id: "STD-MAGANG-2",
      requested_additional_days: 5,
      status: "Menunggu",
      applied_at: null
    },
    studentRow: {
      id: "STD-MAGANG-2",
      user_id: "USR-MAGANG-2",
      tipe: "Magang",
      status: "Aktif",
      wfh_quota: 4,
      student_name: "Andi Magang"
    }
  });

  const result = await reviewWfhQuotaRequest({
    id: "WFHQ-103",
    reviewerUserId: "OP-01",
    body: { status: "Ditolak", reviewNote: "Jatah bulanan saat ini sudah mencukupi." },
    client,
    notifyFn: async (payload) => notifications.push(payload)
  });

  assert.equal(result.status, "Ditolak");
  assert.equal(result.approvedQuotaAfter, null);
  assert.equal(client.state.student.wfh_quota, 4);
  assert.equal(client.state.studentQuotaUpdates, 0);
  assert.equal(client.state.request.status, "Ditolak");
  assert.equal(client.state.committed, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].body, /ditolak/i);
});

test("reviewWfhQuotaRequest blocks approving Alumni student and validates inputs", async () => {
  const client = createMockDbClient({
    requestRow: {
      id: "WFHQ-104",
      student_id: "STD-ALUMNI-1",
      requested_additional_days: 2,
      status: "Menunggu",
      applied_at: null
    },
    studentRow: {
      id: "STD-ALUMNI-1",
      user_id: "USR-ALUMNI-1",
      tipe: "Magang",
      status: "Alumni",
      wfh_quota: 4,
      student_name: "Ex Mahasiswa"
    }
  });

  await assert.rejects(
    () =>
      reviewWfhQuotaRequest({
        id: "WFHQ-104",
        reviewerUserId: "OP-01",
        body: { status: "Disetujui" },
        client
      }),
    (err) => err?.statusCode === 403
  );
  assert.equal(client.state.student.wfh_quota, 4);
  assert.equal(client.state.rolledBack, 1);

  await assert.rejects(
    () =>
      reviewWfhQuotaRequest({
        id: "WFHQ-104",
        reviewerUserId: "OP-01",
        body: { status: "Menunggu" },
        client
      }),
    (err) => err?.statusCode === 400
  );

  await assert.rejects(
    () =>
      reviewWfhQuotaRequest({
        id: "invalid id!",
        reviewerUserId: "OP-01",
        body: { status: "Disetujui" },
        client
      }),
    (err) => err?.statusCode === 400
  );
});

test("pickLeaveAttachment extracts supported attachment keys consistently", () => {
  assert.deepEqual(
    pickLeaveAttachment({ fileDataUrl: "data:application/pdf;base64,JVBERg==", fileName: "surat.pdf" }),
    { dataUrl: "data:application/pdf;base64,JVBERg==", name: "surat.pdf" }
  );
  assert.deepEqual(
    pickLeaveAttachment({ lampiranDataUrl: "data:image/png;base64,iVBORw0=", lampiranName: "bukti.png" }),
    { dataUrl: "data:image/png;base64,iVBORw0=", name: "bukti.png" }
  );
  assert.equal(pickLeaveAttachment({ fileDataUrl: "   " }), null);
});
