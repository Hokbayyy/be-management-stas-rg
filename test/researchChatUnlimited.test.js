const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

test("researchChatService supports unlimited code, edit, and delete with proper permissions and sync", async () => {
  const poolPath = require.resolve("../db/pool");
  const notifPath = require.resolve("../utils/notificationService");
  const chatPath = require.resolve("../utils/researchChatService");

  const originalPoolCache = require.cache[poolPath];
  const originalNotifCache = require.cache[notifPath];
  const originalChatCache = require.cache[chatPath];

  const rows = [];
  const createdNotifs = [];
  const emittedPackets = [];
  const queriesSeen = [];

  const mockQuery = async (sql, params = []) => {
    const text = String(sql || "");
    queriesSeen.push(text);
    if (/CREATE TABLE|CREATE INDEX|ALTER TABLE/i.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    if (/DISTINCT ON \(u\.id\)/i.test(text)) {
      return {
        rows: [
          {
            user_id: "USR-OTHER",
            name: "Anggota Dua",
            role: "mahasiswa",
            photo_url: null,
            peran: "Backend",
            status: "Aktif",
          },
        ],
        rowCount: 1,
      };
    }
    if (/FROM research_projects rp/i.test(text)) {
      return {
        rows: [
          {
            id: params[0],
            title: "Riset IoT & Embedded",
            short_title: "IoT",
            status: "Aktif",
            supervisor_lecturer_id: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (/FROM users WHERE id = \$1/i.test(text)) {
      const uid = params[0];
      return {
        rows: [
          {
            id: uid,
            name: uid === "USR-OP" ? "Operator Lab" : "Developer Satu",
            role: uid === "USR-OP" ? "operator" : "mahasiswa",
            photo_url: null,
          },
        ],
        rowCount: 1,
      };
    }
    if (/FROM research_memberships rm/i.test(text)) {
      return {
        rows: [{ peran: "Developer", status: "Aktif" }],
        rowCount: 1,
      };
    }
    if (/INSERT INTO research_chat_messages/i.test(text)) {
      const now = "2026-11-18T04:35:00.000Z";
      const row = {
        id: params[0],
        project_id: params[1],
        topic: params[2],
        sender_user_id: params[3],
        sender_name: params[4],
        sender_role: params[5],
        sender_peran: params[6],
        message: params[7],
        mqtt_qos: params[8],
        created_at: now,
        edited_at: null,
        deleted_at: null,
        updated_at: now,
      };
      rows.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (/SELECT m\.\*, u\.photo_url AS sender_photo_url/i.test(text)) {
      const found = rows.find((r) => r.id === params[0] && r.project_id === params[1]);
      return { rows: found ? [{ ...found, sender_photo_url: null }] : [], rowCount: found ? 1 : 0 };
    }
    if (/UPDATE research_chat_messages\s+SET message = \$1,\s+edited_at = NOW\(\)/i.test(text)) {
      const found = rows.find((r) => r.id === params[1] && r.project_id === params[2] && !r.deleted_at);
      if (!found) return { rows: [], rowCount: 0 };
      const editedAt = "2026-11-18T04:36:00.000Z";
      found.message = params[0];
      found.edited_at = editedAt;
      found.updated_at = editedAt;
      return { rows: [{ ...found }], rowCount: 1 };
    }
    if (/UPDATE research_chat_messages\s+SET message = '',\s+deleted_at = NOW\(\)/i.test(text)) {
      const found = rows.find((r) => r.id === params[0] && r.project_id === params[1] && !r.deleted_at);
      if (!found) return { rows: [], rowCount: 0 };
      const deletedAt = "2026-11-18T04:37:00.000Z";
      found.message = "";
      found.deleted_at = deletedAt;
      found.updated_at = deletedAt;
      return { rows: [{ ...found }], rowCount: 1 };
    }
    if (/FROM research_chat_messages m/i.test(text)) {
      return { rows: rows.map((r) => ({ ...r, sender_photo_url: null })), rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };

  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: { pool: { query: mockQuery }, query: mockQuery },
  };
  require.cache[notifPath] = {
    id: notifPath,
    filename: notifPath,
    loaded: true,
    exports: {
      createNotification: async (payload) => {
        createdNotifs.push(payload);
        return { id: "NTF-TEST" };
      },
    },
  };

  delete require.cache[chatPath];
  const {
    publishResearchChatMessage,
    editResearchChatMessage,
    deleteResearchChatMessage,
    listResearchChatHistory,
    subscribeProjectMqttTopic,
  } = require(path.join("..", "utils", "researchChatService"));

  const unsubscribe = subscribeProjectMqttTopic("PRJ-1", (packet) => emittedPackets.push(packet));

  try {
    await assert.rejects(
      () =>
        publishResearchChatMessage({
          projectId: "PRJ-1",
          senderUserId: "USR-1",
          senderRole: "mahasiswa",
          message: "   \n\t  ",
        }),
      (err) => err && err.statusCode === 400 && /tidak boleh kosong/i.test(err.message)
    );

    const codeBlock =
      "\n  function analyzeSignal(samples) {\n" +
      Array.from({ length: 400 }, (_, idx) => `    const val_${idx} = samples[${idx}] * 2;`).join("\n") +
      "\n    return samples.length;\n  }\n  ";

    const published = await publishResearchChatMessage({
      projectId: "PRJ-1",
      senderUserId: "USR-1",
      senderRole: "mahasiswa",
      message: codeBlock,
      qos: 1,
    });
    const msgId = published.message.id;
    assert.ok(published.message.message.length > 10000);
    assert.ok(published.message.message.startsWith("  function analyzeSignal(samples)"));

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(createdNotifs.length, 1);
    assert.ok(createdNotifs[0].body.length <= 110);

    // Non-sender cannot edit someone else's message (even operator)
    await assert.rejects(
      () =>
        editResearchChatMessage({
          projectId: "PRJ-1",
          messageId: msgId,
          requesterUserId: "USR-OP",
          requesterRole: "operator",
          message: "diubah orang lain",
        }),
      (err) => err && err.statusCode === 403
    );

    // Sender can edit with long updated code and keep editedAt
    const edited = await editResearchChatMessage({
      projectId: "PRJ-1",
      messageId: msgId,
      requesterUserId: "USR-1",
      requesterRole: "mahasiswa",
      message: "  const updated = true;\n  export default updated;",
    });
    assert.equal(edited.message.message, "  const updated = true;\n  export default updated;");
    assert.equal(edited.message.editedAt, "2026-11-18T04:36:00.000Z");
    assert.equal(edited.packet.action, "updated");

    // Another student cannot delete sender's message
    await assert.rejects(
      () =>
        deleteResearchChatMessage({
          projectId: "PRJ-1",
          messageId: msgId,
          requesterUserId: "USR-OTHER",
          requesterRole: "mahasiswa",
        }),
      (err) => err && err.statusCode === 403
    );

    // Sender can delete their own message (or operator can delete)
    const deleted = await deleteResearchChatMessage({
      projectId: "PRJ-1",
      messageId: msgId,
      requesterUserId: "USR-1",
      requesterRole: "mahasiswa",
    });
    assert.equal(deleted.deletedId, msgId);
    assert.equal(deleted.message.deletedAt, "2026-11-18T04:37:00.000Z");
    assert.equal(deleted.message.message, "");
    assert.equal(deleted.packet.action, "deleted");

    // Deleted message cannot be edited or deleted again
    await assert.rejects(
      () =>
        editResearchChatMessage({
          projectId: "PRJ-1",
          messageId: msgId,
          requesterUserId: "USR-1",
          requesterRole: "mahasiswa",
          message: "revive",
        }),
      (err) => err && err.statusCode === 404
    );

    // Operator moderation delete works on active student message
    const second = await publishResearchChatMessage({
      projectId: "PRJ-1",
      senderUserId: "USR-1",
      senderRole: "mahasiswa",
      message: "salah kirim",
    });
    const opDeleted = await deleteResearchChatMessage({
      projectId: "PRJ-1",
      messageId: second.message.id,
      requesterUserId: "USR-OP",
      requesterRole: "operator",
    });
    assert.equal(opDeleted.deletedId, second.message.id);

    // History queries check initial vs cursor behavior
    await listResearchChatHistory({ projectId: "PRJ-1", limit: 50, after: null });
    assert.ok(queriesSeen.some((q) => /AND m\.deleted_at IS NULL/i.test(q)));
    await listResearchChatHistory({ projectId: "PRJ-1", limit: 50, after: "2026-11-18T04:30:00.000Z" });
    assert.ok(queriesSeen.some((q) => /AND COALESCE\(m\.updated_at/i.test(q)));

    assert.deepEqual(
      emittedPackets.map((p) => p.action),
      ["created", "updated", "deleted", "created", "deleted"]
    );
  } finally {
    unsubscribe();
    delete require.cache[chatPath];
    if (originalPoolCache) require.cache[poolPath] = originalPoolCache;
    else delete require.cache[poolPath];
    if (originalNotifCache) require.cache[notifPath] = originalNotifCache;
    else delete require.cache[notifPath];
    if (originalChatCache) require.cache[chatPath] = originalChatCache;
  }
});
