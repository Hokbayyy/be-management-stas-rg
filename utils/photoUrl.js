function firstHeaderValue(value) {
  if (Array.isArray(value)) {
    return firstHeaderValue(value[0]);
  }
  const raw = String(value || "").trim();
  if (!raw) return "";
  return raw.split(",")[0].trim();
}

function getRequestBaseUrl(req) {
  if (!req) return "";
  const protocol = firstHeaderValue(req.headers?.["x-forwarded-proto"]) || req.protocol || "http";
  const host = firstHeaderValue(req.headers?.["x-forwarded-host"]) || firstHeaderValue(req.headers?.host);

  if (!host) return "";

  return `${protocol}://${host}`;
}

function extractCanonicalProfileUploadPath(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;

  if (raw.startsWith("/uploads/profile/")) {
    return raw;
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.pathname && parsed.pathname.startsWith("/uploads/profile/")) {
        return parsed.pathname;
      }
    } catch {
      return null;
    }
  }

  return null;
}

function normalizeStoredProfilePhotoUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;

  const canonicalUploadPath = extractCanonicalProfileUploadPath(raw);
  if (canonicalUploadPath) {
    return canonicalUploadPath;
  }

  return raw;
}

function resolvePhotoUrl(req, value) {
  const raw = String(value || "").trim();
  if (!raw) return null;

  const canonicalUploadPath = extractCanonicalProfileUploadPath(raw);
  if (canonicalUploadPath) {
    const baseUrl = getRequestBaseUrl(req);
    return baseUrl ? `${baseUrl}${canonicalUploadPath}` : canonicalUploadPath;
  }

  if (/^https?:\/\//i.test(raw)) {
    return raw;
  }

  if (raw.startsWith("/")) {
    const baseUrl = getRequestBaseUrl(req);
    return baseUrl ? `${baseUrl}${raw}` : raw;
  }

  return raw;
}

module.exports = {
  firstHeaderValue,
  getRequestBaseUrl,
  extractCanonicalProfileUploadPath,
  normalizeStoredProfilePhotoUrl,
  resolvePhotoUrl
};
