const path = require("path");

function hasPrefixBytes(buffer, bytes) {
  if (!Buffer.isBuffer(buffer) || buffer.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[i] !== bytes[i]) return false;
  }
  return true;
}

function isZipSignature(buffer) {
  return (
    hasPrefixBytes(buffer, [0x50, 0x4b, 0x03, 0x04]) ||
    hasPrefixBytes(buffer, [0x50, 0x4b, 0x05, 0x06]) ||
    hasPrefixBytes(buffer, [0x50, 0x4b, 0x07, 0x08])
  );
}

function isOle2Signature(buffer) {
  return hasPrefixBytes(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
}

function isSafePlainText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  if (buffer.includes(0x00)) return false;
  const head = buffer.subarray(0, Math.min(buffer.length, 512)).toString("utf8").trimStart().toLowerCase();
  if (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<svg") ||
    head.startsWith("<script")
  ) {
    return false;
  }
  return true;
}

/**
 * Verifikasi magic bytes aktual terhadap MIME type yang dideklarasikan oleh client.
 * Mencegah upload file HTML/SVG/skrip yang disamarkan sebagai gambar atau PDF.
 */
function matchesDeclaredMimeType(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  const normalized = String(mimeType || "").trim().toLowerCase();

  switch (normalized) {
    case "image/jpeg":
    case "image/jpg":
      return hasPrefixBytes(buffer, [0xff, 0xd8, 0xff]);
    case "image/png":
      return hasPrefixBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/gif": {
      if (buffer.length < 6) return false;
      const sig = buffer.subarray(0, 6).toString("ascii");
      return sig === "GIF87a" || sig === "GIF89a";
    }
    case "image/webp":
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
        buffer.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case "application/pdf":
      return buffer.length >= 5 && buffer.subarray(0, 5).toString("latin1") === "%PDF-";
    case "application/zip":
    case "application/x-zip-compressed":
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
    case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
      return isZipSignature(buffer);
    case "application/msword":
    case "application/vnd.ms-excel":
    case "application/vnd.ms-powerpoint":
      return isOle2Signature(buffer) || isZipSignature(buffer);
    case "text/plain":
      return isSafePlainText(buffer);
    default:
      return false;
  }
}

function assertValidUploadedBuffer(buffer, mimeType, message = "Isi file tidak cocok dengan tipe file yang diunggah.") {
  if (!matchesDeclaredMimeType(buffer, mimeType)) {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
  }
}

function capFilenameBase(baseName, maxLength = 60) {
  return String(baseName || "file").slice(0, maxLength) || "file";
}

function resolveContainedUploadPath(uploadDir, publicPrefix, fileUrl) {
  const normalizedUrl = String(fileUrl || "").trim();
  if (!normalizedUrl.startsWith(publicPrefix)) return null;

  const relativePart = normalizedUrl.slice(publicPrefix.length).split("?")[0].split("#")[0];
  if (!relativePart || relativePart.includes("/") || relativePart.includes("\\") || relativePart.includes("..")) {
    return null;
  }

  const safeName = path.basename(relativePart);
  if (!safeName || safeName !== relativePart || !/^[A-Za-z0-9._-]+$/.test(safeName)) {
    return null;
  }

  const rootDir = path.resolve(uploadDir);
  const targetPath = path.resolve(rootDir, safeName);
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }

  return targetPath;
}

module.exports = {
  assertValidUploadedBuffer,
  capFilenameBase,
  matchesDeclaredMimeType,
  resolveContainedUploadPath
};
