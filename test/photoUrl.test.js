const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  getRequestBaseUrl,
  normalizeStoredProfilePhotoUrl,
  resolvePhotoUrl
} = require("../utils/photoUrl");

test("getRequestBaseUrl splits comma-separated forwarded proxy headers", () => {
  const req = {
    protocol: "http",
    headers: {
      "x-forwarded-proto": "https, http",
      "x-forwarded-host": "ms-api.stas-rg.com, internal-proxy:3000",
      host: "127.0.0.1:3333"
    }
  };
  assert.equal(getRequestBaseUrl(req), "https://ms-api.stas-rg.com");
});

test("resolvePhotoUrl resolves relative paths and heals stored absolute profile upload URLs", () => {
  const req = {
    protocol: "https",
    headers: {
      "x-forwarded-proto": "https",
      host: "ms-api.stas-rg.com"
    }
  };

  assert.equal(resolvePhotoUrl(req, null), null);
  assert.equal(resolvePhotoUrl(req, "   "), null);
  assert.equal(
    resolvePhotoUrl(req, "/uploads/profile/usr-1.jpg"),
    "https://ms-api.stas-rg.com/uploads/profile/usr-1.jpg"
  );
  assert.equal(
    resolvePhotoUrl(req, "http://localhost:3333/uploads/profile/usr-1.jpg"),
    "https://ms-api.stas-rg.com/uploads/profile/usr-1.jpg"
  );
  assert.equal(
    resolvePhotoUrl(req, "https://cdn.example.com/avatar.png"),
    "https://cdn.example.com/avatar.png"
  );
});

test("normalizeStoredProfilePhotoUrl keeps canonical /uploads/profile path", () => {
  assert.equal(
    normalizeStoredProfilePhotoUrl("https://ms-api.stas-rg.com/uploads/profile/usr-1.jpg"),
    "/uploads/profile/usr-1.jpg"
  );
  assert.equal(
    normalizeStoredProfilePhotoUrl("/uploads/profile/usr-1.jpg"),
    "/uploads/profile/usr-1.jpg"
  );
  assert.equal(normalizeStoredProfilePhotoUrl(""), null);
});

test("critical backend routes include and resolve user profile photo URLs", () => {
  const leaveRequestsSrc = fs.readFileSync(
    path.join(__dirname, "../routes/api/leaveRequests.js"),
    "utf8"
  );
  assert.match(leaveRequestsSrc, /su\.photo_url AS student_photo_url/);
  assert.match(leaveRequestsSrc, /resolvePhotoUrl\(req,/);

  const dashboardSrc = fs.readFileSync(
    path.join(__dirname, "../routes/api/dashboard.js"),
    "utf8"
  );
  assert.match(dashboardSrc, /student_photo_url:\s*studentPhotoUrl/);

  const authSrc = fs.readFileSync(
    path.join(__dirname, "../routes/api/auth.js"),
    "utf8"
  );
  assert.match(authSrc, /u\.photo_url/);
  assert.match(authSrc, /photoUrl:\s*resolvedPhotoUrl/);
});
