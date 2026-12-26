const express = require("express");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { query } = require("../db/pool");
const { extractRole } = require("./roleGuard");
const { resolveContainedUploadPath } = require("./uploadSecurity");

const PRIVATE_STORAGE_ROOT = path.join(__dirname, "../storage/uploads");
const LEGACY_PUBLIC_UPLOADS_ROOT = path.join(__dirname, "../public/uploads");

const PRIVATE_UPLOAD_CATEGORIES = new Set([
  "activities",
  "board-tasks",
  "certificates",
  "drafts",
  "leave-requests",
  "letter-database",
  "letters",
  "logbooks",
  "picket",
  "profile",
  "student-documents",
  "wfh-quota-requests"
]);

const EXT_MIME_MAP = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".zip": "application/zip",
  ".txt": "text/plain; charset=utf-8"
};

const INLINE_SAFE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".pdf"]);

function getPrivateUploadDir(category) {
  return path.join(PRIVATE_STORAGE_ROOT, category);
}

function getLegacyPublicUploadDir(category) {
  return path.join(LEGACY_PUBLIC_UPLOADS_ROOT, category);
}

async function resolveSafeRegularFileInRoot(rootDir, filename) {
  const safeName = path.basename(String(filename || "").trim());
  if (!safeName || safeName !== filename || !/^[A-Za-z0-9._-]+$/.test(safeName) || safeName.includes("..")) {
    return null;
  }

  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, safeName);
  const rel = path.relative(resolvedRoot, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }

  try {
    const stat = await fsp.lstat(candidate);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    const realRoot = await fsp.realpath(resolvedRoot);
    const realTarget = await fsp.realpath(candidate);
    const realRel = path.relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
      return null;
    }
    return { filePath: realTarget, size: stat.size, fileName: safeName };
  } catch {
    return null;
  }
}

async function resolveExistingUploadFile(category, filename) {
  if (category === "events") {
    return resolveSafeRegularFileInRoot(getLegacyPublicUploadDir("events"), filename);
  }
  if (!PRIVATE_UPLOAD_CATEGORIES.has(category)) {
    return null;
  }

  // Cek direktori storage privat terlebih dahulu, lalu fallback ke public/uploads lama agar file eksisting tetap terbaca.
  const privateHit = await resolveSafeRegularFileInRoot(getPrivateUploadDir(category), filename);
  if (privateHit) return privateHit;

  return resolveSafeRegularFileInRoot(getLegacyPublicUploadDir(category), filename);
}

async function removeUploadFileFromAllRoots(category, fileUrl) {
  if (!PRIVATE_UPLOAD_CATEGORIES.has(category)) return;
  const publicPrefix = `/uploads/${category}/`;

  const targets = [
    resolveContainedUploadPath(getPrivateUploadDir(category), publicPrefix, fileUrl),
    resolveContainedUploadPath(getLegacyPublicUploadDir(category), publicPrefix, fileUrl)
  ].filter(Boolean);

  for (const targetPath of targets) {
    try {
      await fsp.unlink(targetPath);
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }
}

async function authorizePrivateUploadAccess({
  category,
  canonicalUrl,
  userId,
  role,
  queryFn = query,
  isPicketManagerFn = null
}) {
  if (!userId || !role) {
    return { allowed: false, status: 401, message: "Autentikasi diperlukan untuk mengakses berkas ini." };
  }

  if (role === "operator" || role === "admin") {
    return { allowed: true };
  }

  if (category === "profile") {
    return { allowed: true };
  }

  if (category === "activities" || category === "letter-database") {
    return { allowed: false, status: 403, message: "Berkas ini hanya dapat diakses oleh operator." };
  }

  if (role !== "mahasiswa" && role !== "dosen") {
    return { allowed: false, status: 403, message: "Akses berkas ditolak." };
  }

  if (role === "dosen") {
    if (category === "wfh-quota-requests" || category === "picket") {
      return { allowed: false, status: 403, message: "Akses berkas ditolak." };
    }
    if (category === "letters") {
      const ownLetter = await queryFn(
        `
        SELECT 1
        FROM letter_requests lr
        WHERE lr.file_url = $1
          AND lr.requester_id = $2
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      if (ownLetter.rowCount > 0) return { allowed: true };
      return { allowed: false, status: 403, message: "Anda hanya dapat mengakses lampiran surat milik sendiri." };
    }
    return { allowed: true };
  }

  // role === "mahasiswa": wajib verifikasi kepemilikan / keanggotaan di database.
  switch (category) {
    case "leave-requests": {
      const res = await queryFn(
        `
        SELECT 1
        FROM leave_requests lr
        JOIN students s ON s.id = lr.student_id
        WHERE lr.file_url = $1 AND s.user_id = $2
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return res.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    case "student-documents": {
      const res = await queryFn(
        `
        SELECT 1
        FROM student_documents sd
        JOIN students s ON s.id = sd.student_id
        WHERE sd.file_url = $1 AND s.user_id = $2
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return res.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    case "wfh-quota-requests": {
      const res = await queryFn(
        `
        SELECT 1
        FROM wfh_quota_requests wr
        JOIN students s ON s.id = wr.student_id
        WHERE wr.evidence_url = $1 AND s.user_id = $2
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return res.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    case "drafts": {
      const res = await queryFn(
        `
        SELECT 1
        FROM draft_reports dr
        JOIN students s ON s.id = dr.student_id
        WHERE dr.file_url = $1 AND s.user_id = $2
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      if (res.rowCount > 0) return { allowed: true };
      const legacyRes = await queryFn(
        `
        SELECT 1
        FROM logbook_entries le
        JOIN students s ON s.id = le.student_id
        WHERE le.file_url = $1 AND s.user_id = $2
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return legacyRes.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    case "logbooks": {
      const res = await queryFn(
        `
        SELECT 1
        FROM logbook_entries le
        JOIN students s ON s.id = le.student_id
        LEFT JOIN research_memberships rm
          ON rm.project_id = le.project_id
         AND rm.user_id = $2
         AND COALESCE(rm.status, 'Aktif') <> 'Ditolak'
        WHERE le.file_url = $1
          AND (s.user_id = $2 OR rm.user_id IS NOT NULL)
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return res.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    case "letters": {
      const res = await queryFn(
        `
        SELECT 1
        FROM letter_requests lr
        LEFT JOIN students s ON s.id = lr.student_id
        WHERE lr.file_url = $1
          AND (s.user_id = $2 OR lr.requester_id = $2)
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return res.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    case "certificates": {
      const res = await queryFn(
        `
        SELECT 1
        FROM certificate_requests cr
        JOIN students s ON s.id = cr.student_id
        WHERE cr.file_url = $1 AND s.user_id = $2
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return res.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    case "board-tasks": {
      const res = await queryFn(
        `
        SELECT 1
        FROM research_board_task_attachments a
        JOIN research_board_tasks t ON t.id = a.task_id
        JOIN research_memberships rm
          ON rm.project_id = t.project_id
         AND rm.user_id = $2
         AND COALESCE(rm.status, 'Aktif') <> 'Ditolak'
        WHERE a.file_url = $1
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return res.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    case "picket": {
      if (typeof isPicketManagerFn === "function" && (await isPicketManagerFn(userId))) {
        return { allowed: true };
      }
      const res = await queryFn(
        `
        SELECT 1
        FROM picket_submissions ps
        JOIN students s ON s.id = ps.student_id
        WHERE (ps.photo_url = $1 OR ps.file_url = $1)
          AND s.user_id = $2
        LIMIT 1
        `,
        [canonicalUrl, userId]
      );
      return res.rowCount > 0
        ? { allowed: true }
        : { allowed: false, status: 403, message: "Akses ditolak." };
    }
    default:
      return { allowed: false, status: 403, message: "Akses ditolak." };
  }
}

function createPrivateUploadsRouter({ queryFn = query, isPicketManagerFn = null } = {}) {
  const router = express.Router();

  const resolvePicketManager = async (userId) => {
    if (typeof isPicketManagerFn === "function") return isPicketManagerFn(userId);
    const { isPicketManagerUser } = require("./picketService");
    return isPicketManagerUser(userId);
  };

  router.get("/:category/:filename", async (req, res, next) => {
    try {
      const category = String(req.params.category || "").trim();
      const filename = String(req.params.filename || "").trim();

      if (category !== "events" && !PRIVATE_UPLOAD_CATEGORIES.has(category)) {
        return res.status(404).json({ message: "Berkas tidak ditemukan." });
      }

      if (category !== "events") {
        const authz = await authorizePrivateUploadAccess({
          category,
          canonicalUrl: `/uploads/${category}/${filename}`,
          userId: req.authUser?.id || null,
          role: extractRole(req),
          queryFn,
          isPicketManagerFn: resolvePicketManager
        });
        if (!authz.allowed) {
          return res.status(authz.status || 403).json({ message: authz.message || "Akses ditolak." });
        }
      }

      const resolved = await resolveExistingUploadFile(category, filename);
      if (!resolved) {
        return res.status(404).json({ message: "Berkas tidak ditemukan." });
      }

      const ext = path.extname(resolved.fileName).toLowerCase();
      const contentType = EXT_MIME_MAP[ext] || "application/octet-stream";
      const disposition = INLINE_SAFE_EXTENSIONS.has(ext) ? "inline" : "attachment";

      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Length", String(resolved.size));
      res.setHeader("Content-Disposition", `${disposition}; filename="${resolved.fileName}"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.setHeader(
        "Cache-Control",
        category === "events"
          ? "public, max-age=300"
          : category === "profile"
            ? "private, max-age=300"
            : "private, no-store"
      );

      const stream = fs.createReadStream(resolved.filePath);
      stream.on("error", (err) => {
        if (!res.headersSent) {
          return next(err);
        }
        res.destroy(err);
      });
      return stream.pipe(res);
    } catch (error) {
      return next(error);
    }
  });

  // Tolak akses direktori atau path /uploads/* lainnya.
  router.use((_req, res) => {
    return res.status(404).json({ message: "Berkas tidak ditemukan." });
  });

  return router;
}

module.exports = {
  LEGACY_PUBLIC_UPLOADS_ROOT,
  PRIVATE_STORAGE_ROOT,
  PRIVATE_UPLOAD_CATEGORIES,
  authorizePrivateUploadAccess,
  createPrivateUploadsRouter,
  getLegacyPublicUploadDir,
  getPrivateUploadDir,
  removeUploadFileFromAllRoots,
  resolveExistingUploadFile
};
