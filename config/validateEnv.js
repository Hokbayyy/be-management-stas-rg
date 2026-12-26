const env = require("./env");

const WEAK_JWT_SECRETS = new Set([
  "ms-stas-dev-secret-key",
  "your-super-secret-key-here-change-in-production",
  "secret",
  "changeme",
  "change-me",
  "jwt-secret",
  "default-secret"
]);

function validateEnv() {
  const errors = [];

  if (!Number.isInteger(env.port) || env.port <= 0 || env.port > 65535) {
    errors.push("PORT harus angka valid pada rentang 1-65535.");
  }

  if (!Number.isInteger(env.dbPort) || env.dbPort <= 0 || env.dbPort > 65535) {
    errors.push("DB_PORT harus angka valid pada rentang 1-65535.");
  }

  if (!env.databaseUrl) {
    const requiredFields = [
      ["DB_HOST", env.dbHost],
      ["DB_NAME", env.dbName],
      ["DB_USER", env.dbUser]
    ];

    if (env.nodeEnv === "production") {
      requiredFields.push(["DB_PASSWORD", env.dbPassword]);
    }

    requiredFields.forEach(([key, value]) => {
      if (!value || String(value).trim() === "") {
        errors.push(`${key} wajib diisi jika DATABASE_URL tidak digunakan.`);
      }
    });
  }

  const trimmedJwtSecret = String(env.jwtSecret || "").trim();
  if (!trimmedJwtSecret) {
    errors.push("JWT_SECRET wajib diisi untuk keamanan token.");
  } else if (env.nodeEnv === "production") {
    if (trimmedJwtSecret.length < 32 || WEAK_JWT_SECRETS.has(trimmedJwtSecret.toLowerCase())) {
      errors.push("JWT_SECRET di production minimal 32 karakter acak dan tidak boleh memakai nilai placeholder/development.");
    }
  }

  if (!["strict", "lax", "none"].includes(env.cookieSameSite)) {
    errors.push("COOKIE_SAMESITE harus bernilai strict, lax, atau none.");
  }

  return {
    isValid: errors.length === 0,
    errors
  };
}

module.exports = validateEnv;
