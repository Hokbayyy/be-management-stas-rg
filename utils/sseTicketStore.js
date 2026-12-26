const crypto = require("crypto");

const SSE_TICKET_TTL_MS = 30 * 1000; // 30 detik, sekali pakai
const MAX_ACTIVE_SSE_TICKETS = 5000;

const activeTickets = new Map();

function pruneExpiredTickets(now = Date.now()) {
  for (const [key, entry] of activeTickets.entries()) {
    if (!entry || entry.expiresAt <= now) {
      activeTickets.delete(key);
    }
  }
}

function normalizeSseScope(scope) {
  const raw = String(scope || "").trim();
  if (!raw) return "notifications";
  if (raw === "notifications") return "notifications";
  if (/^research_chat:[A-Za-z0-9:_-]{1,128}$/.test(raw)) {
    return raw;
  }
  return null;
}

function resolveSseScopeFromPath(reqPath) {
  const normalized = String(reqPath || "");
  if (/\/notifications\/stream$/i.test(normalized)) {
    return "notifications";
  }
  const chatMatch = normalized.match(/\/research\/([^/]+)\/chat\/mqtt-stream$/i);
  if (chatMatch?.[1]) {
    try {
      return normalizeSseScope(`research_chat:${decodeURIComponent(chatMatch[1])}`);
    } catch {
      return null;
    }
  }
  return null;
}

function issueSseTicket({ userId, role, name = null, sessionId = null, scope = "notifications", ttlMs = SSE_TICKET_TTL_MS }) {
  if (!userId || !role) {
    const err = new Error("Autentikasi diperlukan untuk menerbitkan tiket SSE.");
    err.statusCode = 401;
    throw err;
  }

  const normalizedScope = normalizeSseScope(scope);
  if (!normalizedScope) {
    const err = new Error("Scope tiket SSE tidak valid.");
    err.statusCode = 400;
    throw err;
  }

  const now = Date.now();
  pruneExpiredTickets(now);

  if (activeTickets.size >= MAX_ACTIVE_SSE_TICKETS) {
    const oldestKey = activeTickets.keys().next().value;
    if (oldestKey) activeTickets.delete(oldestKey);
  }

  const ticket = crypto.randomBytes(32).toString("base64url");
  const expiresAt = now + Math.max(5000, Math.min(Number(ttlMs) || SSE_TICKET_TTL_MS, 60 * 1000));

  activeTickets.set(ticket, {
    userId: String(userId),
    role: String(role),
    name: name ? String(name) : null,
    sessionId: sessionId ? String(sessionId) : null,
    scope: normalizedScope,
    expiresAt
  });

  return {
    ticket,
    scope: normalizedScope,
    expiresInSeconds: Math.round((expiresAt - now) / 1000)
  };
}

/**
 * Mengonsumsi tiket SSE sekali pakai. Segera dihapus dari memori pada pemanggilan pertama.
 */
function consumeSseTicket(ticket, expectedScope = null) {
  const raw = String(ticket || "").trim();
  if (!raw) return null;

  const entry = activeTickets.get(raw);
  if (!entry) return null;

  // Single-use: selalu hapus langsung begitu dicek
  activeTickets.delete(raw);

  if (entry.expiresAt <= Date.now()) {
    return null;
  }

  if (expectedScope && entry.scope !== expectedScope) {
    return null;
  }

  return entry;
}

function clearAllSseTickets() {
  activeTickets.clear();
}

module.exports = {
  SSE_TICKET_TTL_MS,
  clearAllSseTickets,
  consumeSseTicket,
  issueSseTicket,
  normalizeSseScope,
  resolveSseScopeFromPath
};
