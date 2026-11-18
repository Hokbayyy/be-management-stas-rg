const crypto = require("crypto");
const EventEmitter = require("events");
const { pool, query } = require("../db/pool");
const { createNotification } = require("./notificationService");

const mqttBrokerEvents = new EventEmitter();
mqttBrokerEvents.setMaxListeners(500);

let ensureResearchChatTablesPromise = null;

function runQuery(executor, text, params) {
  if (typeof executor === "function") return executor(text, params);
  return (executor || pool).query(text, params);
}

function getProjectMqttTopic(projectId) {
  return `stasrg/research/${String(projectId || "").trim()}/chat`;
}

async function ensureResearchChatTables(clientOrPool = pool) {
  if (!ensureResearchChatTablesPromise) {
    ensureResearchChatTablesPromise = (async () => {
      await runQuery(
        clientOrPool,
        `
        CREATE TABLE IF NOT EXISTS research_chat_messages (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE CASCADE,
          topic TEXT NOT NULL,
          sender_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          sender_name TEXT NOT NULL,
          sender_role TEXT NOT NULL,
          sender_peran TEXT,
          message TEXT NOT NULL,
          mqtt_qos INTEGER NOT NULL DEFAULT 1,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          edited_at TIMESTAMPTZ,
          deleted_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        `
      );

      await runQuery(
        clientOrPool,
        `
        ALTER TABLE research_chat_messages
          ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ,
          ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
          ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ
        `
      );

      await runQuery(
        clientOrPool,
        `
        CREATE INDEX IF NOT EXISTS idx_research_chat_project_created
        ON research_chat_messages (project_id, created_at DESC)
        `
      );

      await runQuery(
        clientOrPool,
        `
        CREATE INDEX IF NOT EXISTS idx_research_chat_project_updated
        ON research_chat_messages (project_id, updated_at DESC)
        `
      );
    })().catch((err) => {
      ensureResearchChatTablesPromise = null;
      throw err;
    });
  }

  return ensureResearchChatTablesPromise;
}

async function verifyResearchChatAccess({ userId, role, projectId }) {
  const normalizedUserId = String(userId || "").trim();
  const normalizedRole = String(role || "").trim().toLowerCase();
  const normalizedProjectId = String(projectId || "").trim();

  if (!normalizedUserId || !normalizedRole || !normalizedProjectId) {
    return { allowed: false, reason: "Identitas pengguna atau project tidak valid." };
  }

  const projectResult = await query(
    `
    SELECT rp.id, rp.title, rp.short_title, rp.status, rp.supervisor_lecturer_id
    FROM research_projects rp
    WHERE rp.id = $1
    LIMIT 1
    `,
    [normalizedProjectId]
  );

  if (projectResult.rowCount === 0) {
    return { allowed: false, notFound: true, reason: "Riset tidak ditemukan." };
  }

  const project = projectResult.rows[0];
  const userResult = await query(
    `SELECT id, name, role, photo_url FROM users WHERE id = $1 LIMIT 1`,
    [normalizedUserId]
  );
  const userRow = userResult.rows[0] || {
    id: normalizedUserId,
    name: normalizedUserId,
    role: normalizedRole,
    photo_url: null
  };

  if (normalizedRole === "operator" || normalizedRole === "admin") {
    return {
      allowed: true,
      project,
      user: userRow,
      senderName: userRow.name || "Operator STAS-RG",
      senderRole: "operator",
      senderPeran: "Operator Lab"
    };
  }

  if (normalizedRole === "dosen") {
    const accessResult = await query(
      `
      SELECT
        rm.peran AS membership_peran,
        l.id AS supervisor_id
      FROM research_projects rp
      LEFT JOIN research_memberships rm
        ON rm.project_id = rp.id
       AND rm.user_id = $1
       AND COALESCE(rm.status, 'Aktif') = 'Aktif'
       AND (rm.selesai IS NULL OR rm.selesai >= CURRENT_DATE)
      LEFT JOIN lecturers l
        ON l.id = rp.supervisor_lecturer_id
       AND l.user_id = $1
      WHERE rp.id = $2
        AND (rm.user_id IS NOT NULL OR l.user_id IS NOT NULL)
      LIMIT 1
      `,
      [normalizedUserId, normalizedProjectId]
    );

    if (accessResult.rowCount === 0) {
      return {
        allowed: false,
        reason: "Anda bukan dosen pembimbing atau anggota pada riset ini. Topik chat diisolasi per riset."
      };
    }

    const row = accessResult.rows[0];
    return {
      allowed: true,
      project,
      user: userRow,
      senderName: userRow.name || "Dosen",
      senderRole: "dosen",
      senderPeran: row.supervisor_id ? "Dosen Pembimbing" : (row.membership_peran || "Dosen Peneliti")
    };
  }

  const studentAccessResult = await query(
    `
    SELECT rm.peran, rm.status
    FROM research_memberships rm
    WHERE rm.project_id = $1
      AND rm.user_id = $2
    ORDER BY CASE WHEN COALESCE(rm.status, 'Aktif') = 'Aktif' THEN 0 ELSE 1 END
    LIMIT 1
    `,
    [normalizedProjectId, normalizedUserId]
  );

  if (studentAccessResult.rowCount === 0) {
    const boardAccessResult = await query(
      `
      SELECT 1
      FROM board_access ba
      WHERE ba.project_id = $1 AND ba.user_id = $2
      LIMIT 1
      `,
      [normalizedProjectId, normalizedUserId]
    );

    if (boardAccessResult.rowCount === 0) {
      return {
        allowed: false,
        reason: "Akses ditolak. Ruang diskusi MQTT ini hanya untuk anggota riset terkait agar topik tidak bercampur."
      };
    }
  }

  const memberRow = studentAccessResult.rows[0] || {};
  return {
    allowed: true,
    project,
    user: userRow,
    senderName: userRow.name || "Mahasiswa",
    senderRole: "mahasiswa",
    senderPeran: memberRow.peran || "Anggota Riset"
  };
}

function mapChatMessageRow(row) {
  const createdAt = row.created_at;
  const editedAt = row.edited_at || null;
  const deletedAt = row.deleted_at || null;
  return {
    id: row.id,
    projectId: row.project_id,
    topic: row.topic,
    senderUserId: row.sender_user_id,
    senderName: row.sender_name,
    senderRole: row.sender_role,
    senderPeran: row.sender_peran || null,
    senderPhotoUrl: row.sender_photo_url || null,
    message: row.message,
    qos: Number(row.mqtt_qos ?? 1),
    createdAt,
    editedAt,
    deletedAt,
    updatedAt: row.updated_at || deletedAt || editedAt || createdAt
  };
}

async function listProjectChatMembers(projectId) {
  const result = await query(
    `
    SELECT DISTINCT ON (u.id)
      u.id AS user_id,
      u.name,
      u.role,
      u.photo_url,
      COALESCE(rm.peran, CASE WHEN l.id IS NOT NULL THEN 'Dosen Pembimbing' ELSE u.role END) AS peran,
      COALESCE(rm.status, 'Aktif') AS status
    FROM research_projects rp
    LEFT JOIN research_memberships rm
      ON rm.project_id = rp.id
     AND COALESCE(rm.status, 'Aktif') = 'Aktif'
    LEFT JOIN lecturers l
      ON l.id = rp.supervisor_lecturer_id
    JOIN users u
      ON u.id = rm.user_id OR u.id = l.user_id
    WHERE rp.id = $1
    ORDER BY u.id, CASE WHEN u.role = 'dosen' THEN 0 ELSE 1 END
    `,
    [projectId]
  );

  return result.rows.map((row) => ({
    userId: row.user_id,
    name: row.name,
    role: row.role,
    photoUrl: row.photo_url || null,
    peran: row.peran || row.role,
    status: row.status || "Aktif"
  }));
}

async function listResearchChatHistory({ projectId, limit = 100, after = null }) {
  await ensureResearchChatTables();
  const boundedLimit = Math.min(Math.max(Number(limit) || 100, 1), 300);
  const params = [projectId];
  let filterClause = "AND m.deleted_at IS NULL";
  let orderColumn = "m.created_at";
  let outerOrderColumn = "recent.created_at";

  if (after) {
    const parsedDate = new Date(String(after));
    if (!Number.isNaN(parsedDate.getTime())) {
      params.push(parsedDate.toISOString());
      // Include newly edited/deleted rows after cursor so polling clients sync removals & edits
      filterClause = `AND COALESCE(m.updated_at, m.deleted_at, m.edited_at, m.created_at) > $${params.length}`;
      orderColumn = "COALESCE(m.updated_at, m.deleted_at, m.edited_at, m.created_at)";
      outerOrderColumn = "COALESCE(recent.updated_at, recent.deleted_at, recent.edited_at, recent.created_at)";
    }
  }

  params.push(boundedLimit);

  const result = await query(
    `
    SELECT *
    FROM (
      SELECT
        m.id,
        m.project_id,
        m.topic,
        m.sender_user_id,
        m.sender_name,
        m.sender_role,
        m.sender_peran,
        m.message,
        m.mqtt_qos,
        m.created_at,
        m.edited_at,
        m.deleted_at,
        m.updated_at,
        u.photo_url AS sender_photo_url
      FROM research_chat_messages m
      LEFT JOIN users u ON u.id = m.sender_user_id
      WHERE m.project_id = $1
      ${filterClause}
      ORDER BY ${orderColumn} DESC
      LIMIT $${params.length}
    ) recent
    ORDER BY ${outerOrderColumn} ASC
    `,
    params
  );

  const members = await listProjectChatMembers(projectId);

  return {
    topic: getProjectMqttTopic(projectId),
    messages: result.rows.map(mapChatMessageRow),
    members
  };
}

function normalizeChatMessageText(message) {
  const rawMessage = String(message ?? "");
  if (!rawMessage.trim()) {
    const err = new Error("Pesan tidak boleh kosong.");
    err.statusCode = 400;
    throw err;
  }
  // Keep leading indentation on multi-line code snippets while trimming blank wrapper lines
  return rawMessage.includes("\n")
    ? rawMessage.replace(/^(?:[ \t]*\r?\n)+|[ \t\r\n]+$/g, "")
    : rawMessage.trim();
}

function emitResearchChatPacket({ topic, qos = 1, action = "created", messageDto }) {
  const mqttPacket = {
    packetType: "PUBLISH",
    protocol: "MQTT/3.1.1",
    action,
    topic,
    qos,
    retain: false,
    packetId: crypto.randomInt(1, 65535),
    timestamp: new Date().toISOString(),
    payload: messageDto
  };
  mqttBrokerEvents.emit(`topic:${topic}`, mqttPacket);
  return mqttPacket;
}

async function verifyAccessAndLoadMessage({ projectId, messageId, userId, role }) {
  await ensureResearchChatTables();

  const access = await verifyResearchChatAccess({
    userId,
    role,
    projectId
  });
  if (!access.allowed) {
    const err = new Error(access.reason || "Akses ditolak.");
    err.statusCode = access.notFound ? 404 : 403;
    throw err;
  }

  const existingResult = await query(
    `
    SELECT m.*, u.photo_url AS sender_photo_url
    FROM research_chat_messages m
    LEFT JOIN users u ON u.id = m.sender_user_id
    WHERE m.id = $1 AND m.project_id = $2
    LIMIT 1
    `,
    [messageId, projectId]
  );

  if (existingResult.rowCount === 0 || existingResult.rows[0].deleted_at) {
    const err = new Error("Pesan chat tidak ditemukan atau sudah dihapus.");
    err.statusCode = 404;
    throw err;
  }

  return { access, existing: existingResult.rows[0] };
}

async function publishResearchChatMessage({
  projectId,
  senderUserId,
  senderRole,
  message,
  qos = 1
}) {
  await ensureResearchChatTables();

  const access = await verifyResearchChatAccess({
    userId: senderUserId,
    role: senderRole,
    projectId
  });

  if (!access.allowed) {
    const err = new Error(access.reason || "Akses ditolak.");
    err.statusCode = access.notFound ? 404 : 403;
    throw err;
  }

  const normalizedMessage = normalizeChatMessageText(message);
  const normalizedQos = [0, 1, 2].includes(Number(qos)) ? Number(qos) : 1;
  const topic = getProjectMqttTopic(projectId);
  const messageId = `MSG-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

  const insertResult = await query(
    `
    INSERT INTO research_chat_messages (
      id, project_id, topic, sender_user_id, sender_name, sender_role, sender_peran, message, mqtt_qos
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING *
    `,
    [
      messageId,
      projectId,
      topic,
      senderUserId,
      access.senderName,
      access.senderRole,
      access.senderPeran,
      normalizedMessage,
      normalizedQos
    ]
  );

  const savedRow = {
    ...insertResult.rows[0],
    sender_photo_url: access.user?.photo_url || null
  };
  const messageDto = mapChatMessageRow(savedRow);
  const mqttPacket = emitResearchChatPacket({
    topic,
    qos: normalizedQos,
    action: "created",
    messageDto
  });

  // Dispatch push / in-app notifications asynchronously to other active project members
  setImmediate(async () => {
    try {
      const members = await listProjectChatMembers(projectId);
      const projectLabel = access.project.short_title || access.project.title || "Riset";
      const preview = normalizedMessage.length > 110 ? `${normalizedMessage.slice(0, 107)}...` : normalizedMessage;

      for (const member of members) {
        if (!member.userId || member.userId === senderUserId) continue;
        await createNotification({
          recipientUserId: member.userId,
          senderUserId,
          type: "riset",
          title: `💬 [${projectLabel}] ${access.senderName}`,
          body: preview
        }).catch(() => {});
      }
    } catch (_err) {
      // Non-blocking notification fanout
    }
  });

  return {
    packet: mqttPacket,
    message: messageDto
  };
}

async function editResearchChatMessage({
  projectId,
  messageId,
  requesterUserId,
  requesterRole,
  message
}) {
  const { existing } = await verifyAccessAndLoadMessage({
    projectId,
    messageId,
    userId: requesterUserId,
    role: requesterRole
  });

  const normalizedRequesterId = String(requesterUserId || "").trim();
  if (String(existing.sender_user_id || "").trim() !== normalizedRequesterId) {
    const err = new Error("Anda hanya dapat mengedit pesan Anda sendiri.");
    err.statusCode = 403;
    throw err;
  }

  const normalizedMessage = normalizeChatMessageText(message);
  const updateResult = await query(
    `
    UPDATE research_chat_messages
    SET message = $1,
        edited_at = NOW(),
        updated_at = NOW()
    WHERE id = $2 AND project_id = $3 AND deleted_at IS NULL
    RETURNING *
    `,
    [normalizedMessage, messageId, projectId]
  );

  if (updateResult.rowCount === 0) {
    const err = new Error("Pesan chat tidak ditemukan atau sudah dihapus.");
    err.statusCode = 404;
    throw err;
  }

  const savedRow = {
    ...updateResult.rows[0],
    sender_photo_url: existing.sender_photo_url || null
  };
  const messageDto = mapChatMessageRow(savedRow);
  const mqttPacket = emitResearchChatPacket({
    topic: messageDto.topic || getProjectMqttTopic(projectId),
    qos: messageDto.qos,
    action: "updated",
    messageDto
  });

  return {
    packet: mqttPacket,
    message: messageDto
  };
}

async function deleteResearchChatMessage({
  projectId,
  messageId,
  requesterUserId,
  requesterRole
}) {
  const { existing } = await verifyAccessAndLoadMessage({
    projectId,
    messageId,
    userId: requesterUserId,
    role: requesterRole
  });

  const normalizedRequesterId = String(requesterUserId || "").trim();
  const normalizedRole = String(requesterRole || "").trim().toLowerCase();
  const isOperator = normalizedRole === "operator" || normalizedRole === "admin";
  if (String(existing.sender_user_id || "").trim() !== normalizedRequesterId && !isOperator) {
    const err = new Error("Anda tidak memiliki izin untuk menghapus pesan ini.");
    err.statusCode = 403;
    throw err;
  }

  const deleteResult = await query(
    `
    UPDATE research_chat_messages
    SET message = '',
        deleted_at = NOW(),
        updated_at = NOW()
    WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL
    RETURNING *
    `,
    [messageId, projectId]
  );

  if (deleteResult.rowCount === 0) {
    const err = new Error("Pesan chat tidak ditemukan atau sudah dihapus.");
    err.statusCode = 404;
    throw err;
  }

  const savedRow = {
    ...deleteResult.rows[0],
    sender_photo_url: existing.sender_photo_url || null
  };
  const messageDto = mapChatMessageRow(savedRow);
  const mqttPacket = emitResearchChatPacket({
    topic: messageDto.topic || getProjectMqttTopic(projectId),
    qos: messageDto.qos,
    action: "deleted",
    messageDto
  });

  return {
    packet: mqttPacket,
    message: messageDto,
    deletedId: messageDto.id
  };
}

function subscribeProjectMqttTopic(projectId, listener) {
  const topic = getProjectMqttTopic(projectId);
  const eventKey = `topic:${topic}`;
  mqttBrokerEvents.on(eventKey, listener);
  return () => {
    mqttBrokerEvents.off(eventKey, listener);
  };
}

module.exports = {
  deleteResearchChatMessage,
  editResearchChatMessage,
  ensureResearchChatTables,
  getProjectMqttTopic,
  listProjectChatMembers,
  listResearchChatHistory,
  publishResearchChatMessage,
  subscribeProjectMqttTopic,
  verifyResearchChatAccess
};
