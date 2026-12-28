var createError = require("http-errors");
var express = require("express");
var path = require("path");
var cookieParser = require("cookie-parser");
var logger = require("morgan");
var cors = require("cors");
var jwt = require("jsonwebtoken");
var rateLimit = require("express-rate-limit");
var env = require("./config/env");
var validateEnv = require("./config/validateEnv");

var indexRouter = require("./routes/index");
var usersRouter = require("./routes/users");
var apiRouter = require("./routes/api");
var githubIntegrationRouter = require("./routes/api/githubIntegration");
var { query } = require("./db/pool");
var { studentAccessLockMiddleware } = require("./utils/studentAccessLocks");
var { hasControlChars } = require("./utils/securityValidation");
var { revokeJwtSession, verifyJwtSession, extendJwtSessionIfNeeded, JWT_SESSION_TTL_MS } = require("./utils/jwtSessionStore");
var { getAuthCookieOptions } = require("./utils/authCookieOptions");
var { ensureDatabaseAutoMigrated } = require("./db/autoMigrate");
var { createPrivateUploadsRouter } = require("./utils/privateUploadGuard");
var { consumeSseTicket, resolveSseScopeFromPath } = require("./utils/sseTicketStore");

var envValidationResult = validateEnv();
var INACTIVE_ACCOUNT_MESSAGE = "Akun Anda tidak aktif. Silakan hubungi administrator.";

if (!envValidationResult.isValid) {
  throw new Error(
    `Invalid environment configuration: ${envValidationResult.errors.join(" | ")}`
  );
}

var app = express();
app.disable("x-powered-by");

// Percayai proxy pertama (Nginx) agar req.ip = IP asli client, bukan 127.0.0.1
app.set("trust proxy", 1);

app.set("views", path.join(__dirname, "views"));
app.set("view engine", "pug");

// ======================================================
// SECURITY HEADERS (Dipasang paling awal agar mencakup static files & error)
// ======================================================
app.use(function (req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none';"
  );

  if (env.nodeEnv === "production") {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }

  next();
});

logger.token("sanitized-url", function (req) {
  var rawUrl = String(req.originalUrl || req.url || "");
  return rawUrl.replace(/([?&](?:access_token|sse_ticket|token|password|secret)=)[^&]*/gi, "$1[REDACTED]");
});
app.use(logger(":method :sanitized-url :status :response-time ms - :res[content-length]"));

// ======================================================
// CORS
// ======================================================
// env.corsOrigin bisa berisi satu atau banyak domain production yang sudah deploy.
// CORS_ORIGIN=https://ms.stas-rg.com,https://app.stas-rg.com

var deployedAllowedOrigins = [
  "https://ms.stas-rg.com",
  "https://www.ms.stas-rg.com"
];

function isLocalOrigin(origin) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin);
}

var configuredAllowedOrigins = String(env.corsOrigin || "")
  .split(",")
  .map(function (origin) {
    return origin.trim();
  })
  .filter(function (origin) {
    return origin && origin !== "*" && !isLocalOrigin(origin);
  });

var allowedOrigins = Array.from(new Set(deployedAllowedOrigins.concat(configuredAllowedOrigins)));

function isNoOriginAllowedPath(reqPath) {
  var p = String(reqPath || "").replace(/\/+$/, "") || "/";
  return (
    p === "/" ||
    p === "/api/health" ||
    p.startsWith("/api/health/") ||
    p === "/api/v1/health" ||
    p.startsWith("/api/v1/health/") ||
    p === "/api/integrations/github/webhook" ||
    p === "/api/v1/integrations/github/webhook" ||
    p.startsWith("/uploads/")
  );
}

var corsOptionsDelegate = function (req, callback) {
  var origin = req.header("Origin");
  var baseOptions = {
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Accept",
      "Content-Type",
      "Authorization"
    ],
    exposedHeaders: ["Content-Disposition"],
    optionsSuccessStatus: 204
  };

  if (!origin) {
    if (env.nodeEnv === "production" && !isNoOriginAllowedPath(req.path)) {
      var noOriginErr = new Error("CORS: Origin header wajib ada.");
      noOriginErr.status = 403;
      return callback(noOriginErr);
    }
    return callback(null, { ...baseOptions, origin: true });
  }

  if (env.nodeEnv !== "production" && isLocalOrigin(origin)) {
    return callback(null, { ...baseOptions, origin: true });
  }

  if (allowedOrigins.includes(origin)) {
    return callback(null, { ...baseOptions, origin: true });
  }

  var blockedErr = new Error("CORS blocked for origin: " + origin);
  blockedErr.status = 403;
  return callback(blockedErr);
};

app.use(cors(corsOptionsDelegate));
app.options(/.*/, cors(corsOptionsDelegate));

// ======================================================
// RATE LIMITING
// ======================================================
var loginIpRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, status: "error", message: "Terlalu banyak percobaan login dari IP ini. Coba lagi dalam 15 menit." }
});

var loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, status: "error", message: "Terlalu banyak percobaan login. Coba lagi dalam 15 menit." },
  keyGenerator: function (req) {
    return rateLimit.ipKeyGenerator(req.ip) + ":" + String(req.body && (req.body.login || req.body.identifier || req.body.email) || "").trim().toLowerCase().slice(0, 80);
  }
});

var registerRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, status: "error", message: "Terlalu banyak percobaan registrasi. Coba lagi dalam 15 menit." }
});

app.use(express.json({
  limit: "15mb",
  verify: function (req, res, buffer) {
    var normalizedPath = String(req.path || "").replace(/\/+$/, "");
    if (
      normalizedPath === "/api/v1/integrations/github/webhook" ||
      normalizedPath === "/api/integrations/github/webhook"
    ) {
      req.rawBody = Buffer.from(buffer);
    }
  }
}));
app.use(express.urlencoded({ extended: false, limit: "15mb" }));
app.use(cookieParser());
var publicStaticMiddleware = express.static(path.join(__dirname, "public"), {
  setHeaders: function (res) {
    res.setHeader("X-Content-Type-Options", "nosniff");
  }
});
app.use(function (req, res, next) {
  // Jangan pernah sajikan /uploads/* langsung dari express.static sebelum autentikasi JWT & otorisasi.
  if (req.path === "/uploads" || req.path.startsWith("/uploads/")) {
    return next();
  }
  return publicStaticMiddleware(req, res, next);
});

app.use("/api/auth/login", loginIpRateLimiter, loginRateLimiter);
app.use("/api/v1/auth/login", loginIpRateLimiter, loginRateLimiter);
app.use("/api/auth/register", registerRateLimiter);
app.use("/api/v1/auth/register", registerRateLimiter);

// ======================================================
// JWT AUTH MIDDLEWARE
// ======================================================
function clearAuthCookieResponse(res) {
  res.cookie("accessToken", "", {
    ...getAuthCookieOptions(),
    maxAge: 0
  });
}

function isAuthPublicEndpoint(req) {
  if (req.method !== "POST") return false;

  return (
    req.path === "/api/auth/login" ||
    req.path === "/api/v1/auth/login" ||
    req.path === "/api/auth/register" ||
    req.path === "/api/v1/auth/register" ||
    req.path === "/api/auth/logout" ||
    req.path === "/api/v1/auth/logout"
  );
}

app.use(async function (req, res, next) {
  if (hasControlChars(req.query) || hasControlChars(req.body)) {
    return res.status(400).json({ message: "Input tidak valid." });
  }

  if (isAuthPublicEndpoint(req)) {
    return next();
  }

  // Try to extract JWT from httpOnly cookie first (primary method)
  var token = req.cookies && req.cookies.accessToken;
  var hasBearerFallback = Boolean(req.headers["authorization"] && String(req.headers["authorization"]).startsWith("Bearer "));

  if (token) {
    try {
      var decoded = jwt.verify(token, env.jwtSecret, { algorithms: ["HS256"] });
      var sessionIsActive = await verifyJwtSession({
        id: decoded.jti,
        userId: decoded.id,
        token: token
      });

      if (!sessionIsActive) {
        clearAuthCookieResponse(res);
        if (!hasBearerFallback) {
          return res.status(401).json({
            message: "Sesi tidak valid atau sudah berakhir."
          });
        }
      } else {
        var activeUserResult = await query(
          "SELECT id, role, name, is_active FROM users WHERE id = $1 LIMIT 1",
          [decoded.id]
        );

        if (activeUserResult.rowCount === 0 || activeUserResult.rows[0].is_active === false) {
          await revokeJwtSession({
            id: decoded.jti,
            userId: decoded.id,
            token: token
          });
          clearAuthCookieResponse(res);

          return res.status(403).json({
            status: "error",
            message: INACTIVE_ACCOUNT_MESSAGE
          });
        }

        var activeCookieUser = activeUserResult.rows[0];
        req.authUser = {
          id: activeCookieUser.id,
          role: activeCookieUser.role,
          name: activeCookieUser.name || decoded.name
        };
        req.authSessionId = decoded.jti || null;

        return next();
      }
    } catch (error) {
      if (error && (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError")) {
        clearAuthCookieResponse(res);
        if (!hasBearerFallback) {
          return res.status(401).json({
            message: "Token tidak valid atau sudah expired."
          });
        }
      } else {
        return next(error);
      }
    }
  }

  // Fallback 1: Tiket SSE sekali pakai berumur 30 detik (tidak pernah menerima JWT penuh di URL query string)
  var sseScope = req.method === "GET" ? resolveSseScopeFromPath(req.path) : null;
  if (sseScope && req.query && req.query.sse_ticket) {
    var ticketEntry = consumeSseTicket(String(req.query.sse_ticket), sseScope);
    if (!ticketEntry) {
      return res.status(401).json({
        message: "Tiket stream SSE tidak valid atau sudah kedaluwarsa."
      });
    }

    if (ticketEntry.sessionId) {
      var sseSessionCheck = await query(
        `
        SELECT 1
        FROM jwt_sessions
        WHERE id = $1
          AND user_id = $2
          AND revoked_at IS NULL
          AND expires_at > NOW()
        LIMIT 1
        `,
        [ticketEntry.sessionId, ticketEntry.userId]
      );
      if (sseSessionCheck.rowCount === 0) {
        return res.status(401).json({
          message: "Sesi tidak valid atau sudah berakhir."
        });
      }
    }

    var activeSseUserResult = await query(
      "SELECT id, role, name, is_active FROM users WHERE id = $1 LIMIT 1",
      [ticketEntry.userId]
    );
    if (activeSseUserResult.rowCount === 0 || activeSseUserResult.rows[0].is_active === false) {
      return res.status(403).json({
        status: "error",
        message: INACTIVE_ACCOUNT_MESSAGE
      });
    }

    var activeSseUser = activeSseUserResult.rows[0];
    req.authUser = {
      id: activeSseUser.id,
      role: activeSseUser.role,
      name: activeSseUser.name || ticketEntry.name
    };
    req.authSessionId = ticketEntry.sessionId || null;

    return next();
  }

  // Fallback 2: Authorization Bearer header (untuk klien API/mobile; tidak menerima ?access_token= di URL)
  var authHeader = req.headers["authorization"];

  if (authHeader && authHeader.startsWith("Bearer ")) {
    var headerToken = authHeader.slice(7);

    try {
      var decodedHeader = jwt.verify(headerToken, env.jwtSecret, { algorithms: ["HS256"] });
      var headerSessionIsActive = await verifyJwtSession({
        id: decodedHeader.jti,
        userId: decodedHeader.id,
        token: headerToken
      });

      if (!headerSessionIsActive) {
        return res.status(401).json({
          message: "Sesi tidak valid atau sudah berakhir."
        });
      }

      var activeHeaderUserResult = await query(
        "SELECT id, role, name, is_active FROM users WHERE id = $1 LIMIT 1",
        [decodedHeader.id]
      );

      if (activeHeaderUserResult.rowCount === 0 || activeHeaderUserResult.rows[0].is_active === false) {
        await revokeJwtSession({
          id: decodedHeader.jti,
          userId: decodedHeader.id,
          token: headerToken
        });
        return res.status(403).json({
          status: "error",
          message: INACTIVE_ACCOUNT_MESSAGE
        });
      }

      var activeHeaderUser = activeHeaderUserResult.rows[0];
      req.authUser = {
        id: activeHeaderUser.id,
        role: activeHeaderUser.role,
        name: activeHeaderUser.name || decodedHeader.name
      };
      req.authSessionId = decodedHeader.jti || null;

      return next();
    } catch (error) {
      if (error && (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError")) {
        return res.status(401).json({
          message: "Token tidak valid atau sudah expired."
        });
      }

      return next(error);
    }
  }

  // Tidak ada JWT cookie / Bearer token yang valid.
  // Header `x-user-role` / `x-user-id` dari client TIDAK boleh dipercaya
  // karena bisa dimanipulasi (privilege escalation).
  // Lanjutkan tanpa req.authUser — route guard akan menolak request
  // ke endpoint yang butuh autentikasi (403 dari requireRoleStrict).
  next();
});

app.use(studentAccessLockMiddleware);

// ======================================================
// START CLEANUP JOB FOR WITHDRAWN STUDENTS
// ======================================================
var cleanupJob = require("./jobs/cleanupWithdrawnStudents");
cleanupJob.startMonitoring();

var notificationReminderJob = require("./jobs/notificationReminderScheduler");
notificationReminderJob.startMonitoring();

var autoCheckoutJob = require("./jobs/autoCheckoutScheduler");
autoCheckoutJob.startMonitoring();

var autoAlumniJob = require("./jobs/autoAlumniScheduler");
autoAlumniJob.startMonitoring();

var weeklyResearchAttendanceSuspensionJob = require("./jobs/weeklyResearchAttendanceSuspension");
weeklyResearchAttendanceSuspensionJob.startMonitoring();

var picketScheduleJob = require("./jobs/picketScheduleScheduler");
picketScheduleJob.startMonitoring();

// ======================================================
// DATABASE AUTO-GENERATION / MIGRATION ENSURE
// ======================================================
app.use(async function (req, res, next) {
  if (req.path.startsWith("/api")) {
    await ensureDatabaseAutoMigrated();
  }
  next();
});

// ======================================================
// ROUTES
// ======================================================
app.use("/", indexRouter);
app.use("/users", usersRouter);
app.use("/uploads", createPrivateUploadsRouter());
app.use("/api", apiRouter);
app.use("/api/v1", apiRouter);
app.use("/api/v1/integrations", githubIntegrationRouter);

// ======================================================
// ERROR HANDLING
// ======================================================
app.use(function (req, res, next) {
  next(createError(404, "Route tidak ditemukan"));
});

app.use(function (err, req, res, next) {
  if (req.path.startsWith("/api")) {
    var status = err.status || err.statusCode || 500;

    if (status >= 500) {
      console.error("[API Error]", {
        method: req.method,
        path: req.originalUrl || req.url,
        status: status,
        message: err.message,
        pgCode: err.code || null,
        constraint: err.constraint || null,
        detail: err.detail || null,
        table: err.table || null,
        column: err.column || null,
        syscall: err.syscall || null,
        errno: err.errno || null,
        fsPath: err.path || null,
        stage: err.stage || null,
        stack: err.stack
      });
    }

    var responseBody = {
      message:
        status >= 500 && err.expose !== true
          ? "Terjadi kesalahan pada server."
          : err.message || "Input tidak valid."
    };
    if (typeof err.success === "boolean") {
      responseBody.success = err.success;
    }
    if (
      status < 500 &&
      typeof err.code === "string" &&
      (err.code.startsWith("PICKET_") || err.code.startsWith("SCRUM_"))
    ) {
      responseBody.code = err.code;
    }
    return res.status(status).json(responseBody);
  }

  res.locals.message = err.message;
  res.locals.error = req.app.get("env") === "development" ? err : {};

  res.status(err.status || 500);
  res.render("error");
});

module.exports = app;
