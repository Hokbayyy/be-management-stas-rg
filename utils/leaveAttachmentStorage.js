const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const MAX_LEAVE_ATTACHMENT_SIZE = 10 * 1024 * 1024;
const ALLOWED_LEAVE_ATTACHMENT_TYPES = {
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg"
};

function createAttachmentError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function sanitizeFilenameBase(name, fallback = "lampiran") {
  return (
    String(name || fallback)
      .replace(/\.[^/.]+$/, "")
      .replace(/[^a-zA-Z0-9-_]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || fallback
  );
}

function pickLeaveAttachment(body) {
  const candidates = [
    { dataUrl: body?.fileDataUrl, name: body?.fileName },
    { dataUrl: body?.attachmentDataUrl, name: body?.attachmentName },
    { dataUrl: body?.buktiPendukungDataUrl, name: body?.buktiPendukungName },
    { dataUrl: body?.lampiranDataUrl, name: body?.lampiranName }
  ];

  return (
    candidates.find(
      (item) => typeof item.dataUrl === "string" && item.dataUrl.trim()
    ) || null
  );
}

async function saveUploadedAttachment(
  fileDataUrl,
  originalFileName,
  { subdir = "leave-requests", fallbackBase = "lampiran-cuti" } = {}
) {
  const safeSubdir = String(subdir || "leave-requests").replace(/[^a-zA-Z0-9_-]/g, "");
  const match = String(fileDataUrl || "").match(/^data:([^;]+);base64,(.+)$/);

  if (!match) {
    throw createAttachmentError("Format lampiran tidak valid. Gunakan data URL base64.");
  }

  const mimeType = match[1];
  const base64Payload = match[2].replace(/\s/g, "");
  const extension = ALLOWED_LEAVE_ATTACHMENT_TYPES[mimeType];

  if (!extension) {
    throw createAttachmentError("Tipe lampiran harus PDF, DOC, DOCX, PNG, atau JPG.");
  }

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64Payload) || base64Payload.length % 4 !== 0) {
    throw createAttachmentError("Lampiran base64 tidak valid.");
  }

  let buffer;
  try {
    buffer = Buffer.from(base64Payload, "base64");
  } catch {
    throw createAttachmentError("Lampiran base64 tidak valid.");
  }

  if (!buffer || buffer.length === 0) {
    throw createAttachmentError("Lampiran kosong tidak dapat diunggah.");
  }

  if (buffer.length > MAX_LEAVE_ATTACHMENT_SIZE) {
    throw createAttachmentError("Ukuran lampiran maksimal 10 MB.");
  }

  const uploadDir = path.join(__dirname, "..", "public", "uploads", safeSubdir);
  await fs.mkdir(uploadDir, { recursive: true });

  const baseName = sanitizeFilenameBase(originalFileName, fallbackBase);
  const fileName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${baseName}${extension}`;
  await fs.writeFile(path.join(uploadDir, fileName), buffer);

  return {
    fileUrl: `/uploads/${safeSubdir}/${fileName}`,
    fileName: originalFileName || `${baseName}${extension}`,
    fileSize: buffer.length
  };
}

function resolveUploadedAttachmentPath(fileUrl, subdir = "leave-requests") {
  const safeSubdir = String(subdir || "leave-requests").replace(/[^a-zA-Z0-9_-]/g, "");
  const prefix = `/uploads/${safeSubdir}/`;
  const normalizedUrl = String(fileUrl || "").trim();

  if (!normalizedUrl.startsWith(prefix)) {
    return null;
  }

  return path.join(__dirname, "..", "public", "uploads", safeSubdir, path.basename(normalizedUrl));
}

async function removeUploadedAttachment(fileUrl, subdir = "leave-requests") {
  const targetPath = resolveUploadedAttachmentPath(fileUrl, subdir);
  if (!targetPath) return;

  try {
    await fs.unlink(targetPath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
}

module.exports = {
  MAX_LEAVE_ATTACHMENT_SIZE,
  ALLOWED_LEAVE_ATTACHMENT_TYPES,
  pickLeaveAttachment,
  saveUploadedAttachment,
  removeUploadedAttachment
};
