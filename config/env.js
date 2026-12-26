const path = require("path");
const dotenv = require("dotenv");

const envRoot = path.join(__dirname, "..");
const runtimeEnv = process.env.NODE_ENV || "development";

// 1) In non-production, load local .env defaults; in production never inherit tracked dev .env
if (runtimeEnv !== "production") {
  dotenv.config({ path: path.join(envRoot, ".env") });
} else {
  // 2) In production, only load dedicated .env.production (or injected process environment variables)
  dotenv.config({ path: path.join(envRoot, ".env.production"), override: true });
}

const env = {
  nodeEnv: runtimeEnv,
  port: Number(process.env.PORT || 3000),
  corsOrigin: process.env.CORS_ORIGIN || "http://localhost:5173",
  databaseUrl: process.env.DATABASE_URL || null,
  dbHost: process.env.DB_HOST || "localhost",
  dbPort: Number(process.env.DB_PORT || 5432),
  dbName: process.env.DB_NAME || "stasrg",
  dbUser: process.env.DB_USER || "postgres",
  dbPassword: process.env.DB_PASSWORD || (runtimeEnv === "production" ? "" : "postgres"),
  jwtSecret: process.env.JWT_SECRET || null,
  cookieSameSite: String(
    process.env.COOKIE_SAMESITE || (runtimeEnv === "production" ? "none" : "strict")
  ).trim().toLowerCase(),
  cookieDomain: process.env.COOKIE_DOMAIN || null,
  jwtSessionTtlHours: Number(process.env.JWT_SESSION_TTL_HOURS || 1)
};

module.exports = env;
