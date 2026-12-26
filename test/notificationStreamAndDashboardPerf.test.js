const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  emitUserNotificationEvent,
  subscribeUserNotifications
} = require("../utils/notificationService");

const rootDir = path.resolve(__dirname, "..");

test("subscribeUserNotifications delivers events per user and cleans up on unsubscribe", () => {
  const receivedA = [];
  const receivedB = [];

  const unsubA1 = subscribeUserNotifications("USR-A", (payload) => receivedA.push({ sub: 1, payload }));
  const unsubA2 = subscribeUserNotifications("USR-A", (payload) => receivedA.push({ sub: 2, payload }));
  const unsubB = subscribeUserNotifications("USR-B", (payload) => receivedB.push(payload));

  emitUserNotificationEvent("USR-A", { type: "created", id: "NTF-1", title: "Halo" });
  assert.equal(receivedA.length, 2);
  assert.equal(receivedB.length, 0);
  assert.equal(receivedA[0].payload.id, "NTF-1");
  assert.equal(receivedA[1].payload.title, "Halo");

  unsubA1();
  emitUserNotificationEvent("USR-A", { type: "refresh", reason: "read_all" });
  assert.equal(receivedA.length, 3);
  assert.equal(receivedA[2].sub, 2);

  unsubA2();
  unsubB();
  emitUserNotificationEvent("USR-A", { type: "created", id: "NTF-2" });
  assert.equal(receivedA.length, 3);
});

test("app.js authenticates SSE notification and chat streams via single-use sse_ticket instead of query access_token", () => {
  const appSource = fs.readFileSync(path.join(rootDir, "app.js"), "utf8");
  const ticketStoreSource = fs.readFileSync(path.join(rootDir, "utils/sseTicketStore.js"), "utf8");
  assert.ok(appSource.includes("resolveSseScopeFromPath"));
  assert.ok(appSource.includes("consumeSseTicket"));
  assert.ok(!appSource.includes("req.query.access_token"));
  assert.match(ticketStoreSource, /notifications\\\/stream/);
  assert.match(ticketStoreSource, /chat\\\/mqtt-stream/);
});

test("dashboard and attendance memoize runtime schema guards instead of running DDL on every request", () => {
  const dashboardSource = fs.readFileSync(path.join(rootDir, "routes/api/dashboard.js"), "utf8");
  const attendanceSource = fs.readFileSync(path.join(rootDir, "routes/api/attendance.js"), "utf8");

  assert.ok(dashboardSource.includes("ensureStudentDashboardSchemaPromise"));
  assert.ok(dashboardSource.includes("await ensureStudentDashboardSchema();"));
  assert.ok(attendanceSource.includes("ensureStudentWeeklyHoursColumnsPromise"));
  assert.ok(attendanceSource.includes("await ensureStudentWeeklyHoursColumns();"));
});

test("notifications routes disable forceCheck spam and double test-push timers", () => {
  const notificationsRoute = fs.readFileSync(path.join(rootDir, "routes/api/notifications.js"), "utf8");
  const webPushSource = fs.readFileSync(path.join(rootDir, "utils/webPushService.js"), "utf8");
  const autoReminderSource = fs.readFileSync(path.join(rootDir, "utils/studentAutoReminders.js"), "utf8");

  assert.ok(notificationsRoute.includes("forceCheck: Boolean(req.body?.force)"));
  assert.ok(!notificationsRoute.includes("stasrg-push-delayed-"));
  assert.ok(notificationsRoute.includes('tag: "stasrg-test-push"'));
  assert.ok(notificationsRoute.includes("if (Boolean(forceCreate))"));
  assert.ok(webPushSource.includes("previousEndpoint"));
  assert.ok(webPushSource.includes("unreadRes.rows[0]?.cnt ?? 0"));
  assert.ok(autoReminderSource.includes("inflightSyncByUserMap"));
  assert.ok(autoReminderSource.includes("dispatchNotificationOnce"));
});

test("dispatchNotificationOnce deduplicates concurrent dispatch claims and cleans up skipped sends", async () => {
  const poolPath = require.resolve("../db/pool");
  const servicePath = require.resolve("../utils/notificationService");
  const settingsPath = require.resolve("../config/systemSettingsStore");

  const originalPoolCache = require.cache[poolPath];
  const originalServiceCache = require.cache[servicePath];
  const originalSettingsCache = require.cache[settingsPath];

  const claimedKeys = new Set();
  const insertedNotifs = [];
  const deletedClaims = [];

  require.cache[poolPath] = {
    id: poolPath,
    filename: poolPath,
    loaded: true,
    exports: {
      query: async (sql, params = []) => {
        const text = String(sql);
        if (text.includes("CREATE TABLE") || text.includes("CREATE INDEX") || text.includes("UPDATE notification_dispatch_logs")) {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("INSERT INTO notification_dispatch_logs")) {
          const [id, eventId, userId, refKey, slot] = params;
          const composite = `${eventId}:${userId}:${refKey}:${slot}`;
          if (claimedKeys.has(composite)) {
            return { rows: [], rowCount: 0 };
          }
          claimedKeys.add(composite);
          return { rows: [{ id }], rowCount: 1 };
        }
        if (text.includes("DELETE FROM notification_dispatch_logs")) {
          deletedClaims.push(params[0]);
          return { rows: [], rowCount: 1 };
        }
        if (text.includes("INSERT INTO notifications")) {
          insertedNotifs.push({ id: params[0], recipient: params[1], title: params[4] });
          return { rows: [], rowCount: 1 };
        }
        if (text.includes("FROM user_push_subscriptions")) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      }
    }
  };

  let eventEnabled = true;
  require.cache[settingsPath] = {
    id: settingsPath,
    filename: settingsPath,
    loaded: true,
    exports: {
      DEFAULT_SETTINGS: { notif: { events: [], reminder: {} } },
      getSettingsAsync: async () => ({
        notif: { events: eventEnabled ? [] : [{ id: "cuti_request", enabled: false }], reminder: {} }
      })
    }
  };

  delete require.cache[servicePath];
  const { dispatchNotificationOnce } = require("../utils/notificationService");

  try {
    const [first, second] = await Promise.all([
      dispatchNotificationOnce({
        eventId: "piket_reminder",
        recipientUserId: "USR-1",
        referenceKey: "picket:STD-1:2026-11-14",
        scheduleSlot: "piket_h0_2026-11-14",
        notification: { type: "piket", title: "Piket", body: "Hari ini" }
      }),
      dispatchNotificationOnce({
        eventId: "piket_reminder",
        recipientUserId: "USR-1",
        referenceKey: "picket:STD-1:2026-11-14",
        scheduleSlot: "piket_h0_2026-11-14",
        notification: { type: "piket", title: "Piket", body: "Hari ini" }
      })
    ]);

    assert.equal(first.sent, true);
    assert.equal(second.sent, false);
    assert.equal(second.duplicate, true);
    assert.equal(insertedNotifs.length, 1, "Only the winning claim must insert a notification");

    eventEnabled = false;
    const skipped = await dispatchNotificationOnce({
      eventId: "cuti_request",
      recipientUserId: "USR-1",
      referenceKey: "cuti:1",
      scheduleSlot: "slot1",
      notification: { type: "cuti", title: "Cuti", body: "Info" }
    });
    assert.equal(skipped.sent, false);
    assert.equal(skipped.skipped, true);
    assert.equal(deletedClaims.length, 1, "Skipped notification must release its dispatch log claim");
  } finally {
    delete require.cache[servicePath];
    if (originalPoolCache) require.cache[poolPath] = originalPoolCache;
    else delete require.cache[poolPath];
    if (originalSettingsCache) require.cache[settingsPath] = originalSettingsCache;
    else delete require.cache[settingsPath];
    if (originalServiceCache) require.cache[servicePath] = originalServiceCache;
  }
});
