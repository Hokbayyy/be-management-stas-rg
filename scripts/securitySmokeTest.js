const http = require("http");
const app = require("../app");
const { pool } = require("../db/pool");

let server;
let rootUrl;

function assert(condition, message, details) {
  if (!condition) {
    const suffix = details ? ` | ${JSON.stringify(details)}` : "";
    throw new Error(`${message}${suffix}`);
  }
}

async function request(method, path, body, headers = {}) {
  const response = await fetch(`${rootUrl}${path}`, {
    method,
    headers: {
      ...(body != null ? { "content-type": "application/json" } : {}),
      ...headers
    },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: response.status, headers: response.headers, body: json };
}

(async () => {
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  rootUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Security headers present & X-Powered-By disabled
  const rootRes = await request("GET", "/");
  assert(rootRes.headers.get("x-content-type-options") === "nosniff", "Missing nosniff header");
  assert(rootRes.headers.get("x-frame-options") === "DENY", "Missing X-Frame-Options: DENY");
  assert(Boolean(rootRes.headers.get("content-security-policy")), "Missing CSP header");
  assert(!rootRes.headers.get("x-powered-by"), "X-Powered-By must be disabled");

  // 2. Spoofed legacy identity headers must be ignored and rejected
  const spoofedHeaders = {
    "x-user-role": "operator",
    "x-user-id": "SECURITY-SMOKE-OPERATOR"
  };

  for (const protectedPath of [
    "/api/v1/students?limit=5",
    "/api/v1/lecturers",
    "/api/v1/logbooks",
    "/api/v1/letter-requests",
    "/api/v1/draft-reports?studentId=STD-1",
    "/api/v1/research/assigned?userId=USR-1",
    "/api/v1/picket/today",
    "/api/v1/rbac/roles"
  ]) {
    const res = await request("GET", protectedPath, null, spoofedHeaders);
    assert(
      res.status === 401 || res.status === 403,
      `Spoofed headers must be rejected on ${protectedPath}`,
      { status: res.status, body: res.body }
    );
  }

  // 3. Private upload categories must require authentication
  for (const uploadPath of [
    "/uploads/letters/sample.pdf",
    "/uploads/leave-requests/sample.pdf",
    "/uploads/drafts/sample.pdf",
    "/uploads/profile/sample.png"
  ]) {
    const res = await request("GET", uploadPath, null, spoofedHeaders);
    assert(res.status === 401, `Unauthenticated upload access must return 401 for ${uploadPath}`, {
      status: res.status,
      body: res.body
    });
  }

  // 4. SSE ticket issuance must require authentication & ?access_token= must not authenticate SSE
  const unauthTicket = await request("POST", "/api/v1/auth/sse-ticket", { scope: "notifications" });
  assert(unauthTicket.status === 401, "POST /auth/sse-ticket must require auth", unauthTicket);

  const queryTokenSse = await request("GET", "/api/v1/notifications/stream?access_token=invalid.jwt.value");
  assert(
    queryTokenSse.status === 401 || queryTokenSse.status === 403,
    "SSE ?access_token= must not authenticate",
    { status: queryTokenSse.status }
  );

  // 5. Deeply nested JSON payload rejected cleanly (DoS guard)
  let deep = { ok: 1 };
  for (let i = 0; i < 30; i += 1) deep = { a: deep };
  const deepRes = await request("POST", "/api/v1/auth/login", deep);
  assert(deepRes.status === 400, "Deeply nested payload must return 400", { status: deepRes.status });

  console.log(
    JSON.stringify(
      {
        ok: true,
        checks: [
          "Security headers verified and X-Powered-By disabled",
          "Spoofed x-user-role/x-user-id rejected across all internal routes",
          "Private /uploads/* blocked without authentication (401)",
          "SSE ticket issuance requires auth and ?access_token= rejected",
          "Deeply nested JSON payload rejected (400)"
        ]
      },
      null,
      2
    )
  );
})()
  .catch((error) => {
    console.error(error.stack || error.message || error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end().catch(() => {});
    process.exit(process.exitCode || 0);
  });
