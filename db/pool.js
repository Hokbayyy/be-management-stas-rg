const { Pool } = require("pg");
const env = require("../config/env");

const useDbSsl = String(process.env.DB_SSL || "").trim().toLowerCase() === "true";
const sslConfig = useDbSsl
  ? {
      rejectUnauthorized:
        String(process.env.DB_SSL_REJECT_UNAUTHORIZED || "true").trim().toLowerCase() !== "false"
    }
  : undefined;

const poolConfig = {
  ...(env.databaseUrl
    ? { connectionString: env.databaseUrl }
    : {
        host: env.dbHost,
        port: env.dbPort,
        database: env.dbName,
        user: env.dbUser,
        password: env.dbPassword
      }),
  ...(sslConfig ? { ssl: sslConfig } : {}),
  max: 20,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000
};

const pool = new Pool(poolConfig);

pool.on("error", (error) => {
  console.error("Unexpected PostgreSQL pool error:", error);
});

async function query(text, params) {
  return pool.query(text, params);
}

module.exports = {
  pool,
  query
};
