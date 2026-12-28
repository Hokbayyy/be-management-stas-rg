const test = require("node:test");
const assert = require("node:assert/strict");
const {
  TOKEN_TTL_MS,
  validStart,
  computeHistory,
  issuePreview,
  verifyPreview,
  matchesPreview,
  insertAllocations
} = require("../utils/wfhOvertimeHistory");
const { getJakartaDateIso } = require("../utils/attendanceHistory");

function record(date, minutes, extra = {}) {
  return {
    id: date, attendance_date_text: date, check_in_at: date + "T01:00:00Z",
    check_out_at: date + "T12:00:00Z", status: "Hadir", seconds: 28800 + minutes * 60,
    reserved: 0, ...extra
  };
}
const input = {
  today: "2026-12-18", from: "2025-11-01", studentId: "a", used: 0, pending: 0,
  settings: { attendanceRules: { holidays: ["2026-12-16"] } },
  records: [record("2025-11-03", 80.99), record("2026-12-17", 120)]
};

test("WIB day boundary, leap day and strict date validation", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-31T16:59:59Z") });
  assert.equal(getJakartaDateIso(), "2026-12-31");
  t.mock.timers.tick(1000);
  assert.equal(getJakartaDateIso(), "2027-01-01");
  assert.ok(validStart("2024-02-29", input.today));
  for (const date of ["2025-02-29", "2026-12-19", "2025-1-01", "0000-01-01", ["2025-01-01"], null]) {
    assert.equal(validStart(date, input.today), false);
  }
});

test("minutes are floored per regular session and invalid, automatic and holiday sessions are excluded", () => {
  const history = computeHistory({ ...input, records: [
    record("2026-12-12", 200), record("2026-12-16", 200),
    ...[{ auto_checkout: true }, { checkout_source: "SYSTEM_AUTO" }, { check_out_at: null },
      { check_in_at: null }, { status: "Cuti" }].map(extra => record("2026-12-15", 200, extra)),
    record("2026-12-17", 0.99), record("2026-12-18", 190.99, { reserved: 170, status: "WFH" })
  ] });
  assert.equal(history.preview.totalMinutes, 20);
  assert.equal(issuePreview(history).previewToken, null);
  assert.equal(history.allocations.length, 0);
});

test("preview expires and binds owner, period, rules, reservations, source times and quota", () => {
  const h = computeHistory(input);
  const { previewToken } = issuePreview(h);
  assert.deepEqual(h.allocations.map(a => a.minutes), [80, 100]);
  assert.ok(matchesPreview(h, previewToken));
  assert.deepEqual(verifyPreview(h, previewToken).reason, null);
  const expired = verifyPreview(h, previewToken, Date.now() + TOKEN_TTL_MS + 1000);
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "EXPIRED_TOKEN");
  assert.equal(verifyPreview(h, "bad-token").reason, "MALFORMED_TOKEN");
  for (const change of [
    { studentId: "b" }, { from: "2025-10-31" }, { today: "2026-12-19" }, { used: 1 },
    { pending: 1 }, { settings: { attendanceRules: { wfhBonusMinOvertimeHours: 2.5 } } },
    { records: [input.records[0], record("2026-12-17", 120, { reserved: 1 })] },
    { records: [input.records[0], record("2026-12-17", 120.2)] }
  ]) {
    const res = verifyPreview(computeHistory({ ...input, ...change }), previewToken);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "FINGERPRINT_MISMATCH");
  }
});

test("unclosed today session, zero-overtime checkout, auto-checkout, and holidays do not invalidate previewToken", () => {
  const base = computeHistory(input);
  const { previewToken } = issuePreview(base);

  // Student checks in today (check_out_at = null)
  const openToday = record("2026-12-18", 0, { check_out_at: null, seconds: null });
  const afterCheckIn = computeHistory({ ...input, records: [...input.records, openToday] });
  assert.equal(matchesPreview(afterCheckIn, previewToken), true);

  // Student checks out today with 0 overtime minutes
  const zeroOvertimeToday = record("2026-12-18", 0, { check_out_at: "2026-12-18T09:00:00Z", seconds: "28800.000000" });
  const afterZeroCheckout = computeHistory({ ...input, records: [...input.records, zeroOvertimeToday] });
  assert.equal(matchesPreview(afterZeroCheckout, previewToken), true);

  // Auto-checkout or Cuti/holiday record added in range
  const autoCheckedOut = record("2026-12-15", 180, { auto_checkout: true, checkout_source: "SYSTEM_AUTO" });
  const holidayRow = record("2026-12-16", 200);
  const cutiRow = record("2026-12-14", 0, { status: "Cuti" });
  const afterNoise = computeHistory({
    ...input,
    records: [cutiRow, autoCheckedOut, holidayRow, ...input.records, zeroOvertimeToday]
  });
  assert.equal(matchesPreview(afterNoise, previewToken), true);

  // Token with surrounding whitespace is tolerated, while contributing session change still invalidates
  assert.equal(matchesPreview(afterNoise, ` ${previewToken} `), true);
  const changedContributing = computeHistory({
    ...input,
    records: [...input.records, record("2026-12-18", 30)]
  });
  assert.equal(verifyPreview(changedContributing, previewToken).reason, "FINGERPRINT_MISMATCH");
});

test("monthly cap, disabled rule and fractional daily threshold", () => {
  const make = attendanceRules => computeHistory({ ...input, settings: { attendanceRules } });
  assert.equal(make({ wfhBonusMaxMonthlyDays: 0 }).preview.requestedDays, 0);
  assert.equal(make({ wfhBonusEnabled: false }).preview.requestedDays, 0);
  const h = make({ wfhBonusMinOvertimeHours: 1.5, wfhBonusMaxMonthlyDays: 1 });
  assert.equal(h.preview.minutesPerDay, 90);
  assert.deepEqual(h.allocations.map(a => a.minutes), [80, 10]);
});

test("computeHistory, issuePreview, and insertAllocations tolerate null/invalid rows, partial settings, and bad numeric inputs", async () => {
  const mixed = computeHistory({
    studentId: "s1",
    userId: "u1",
    from: "2026-12-01",
    today: "2026-12-18",
    settings: null,
    used: undefined,
    pending: Number.NaN,
    records: [
      null,
      {},
      { id: "bad-date", attendance_date_text: "not-a-date", status: "Hadir", check_in_at: "2026-12-17T01:00:00Z", check_out_at: "2026-12-17T13:00:00Z", seconds: 43200 },
      { id: "bad-ts", attendance_date_text: "2026-12-17", status: "Hadir", check_in_at: "invalid", check_out_at: "2026-12-17T13:00:00Z", seconds: 43200 },
      { id: "nan-sec", attendance_date_text: "2026-12-17", status: "Hadir", check_in_at: "2026-12-17T01:00:00Z", check_out_at: "2026-12-17T13:00:00Z", seconds: "NaN" },
      { id: "nan-res", attendance_date_text: "2026-12-17", status: "Hadir", check_in_at: "2026-12-17T01:00:00Z", check_out_at: "2026-12-17T13:00:00Z", seconds: 43200, reserved: "bad" },
      {
        id: "valid-fallback-sec",
        attendance_date: new Date("2026-12-17T00:00:00Z"),
        status: "Hadir",
        check_in_at: new Date("2026-12-17T01:00:00Z"),
        check_out_at: new Date("2026-12-17T12:30:00Z"),
        seconds: null,
        reserved: null
      }
    ]
  });

  assert.equal(mixed.preview.totalMinutes, 210);
  assert.equal(mixed.preview.requestedDays, 1);
  assert.equal(mixed.allocations.length, 1);
  assert.equal(mixed.allocations[0].checkIn, "2026-12-17T01:00:00.000Z");

  const preview = issuePreview(mixed);
  assert.ok(preview.previewToken);
  assert.equal(matchesPreview(mixed, preview.previewToken), true);

  const empty = computeHistory({ studentId: "s1", userId: "u1", from: "2026-12-18", today: "2026-12-18", settings: {}, records: null });
  assert.equal(empty.preview.totalMinutes, 0);
  assert.equal(issuePreview(empty).previewToken, null);

  let queryCount = 0;
  await insertAllocations({ query: async () => { queryCount += 1; } }, "REQ-1", []);
  assert.equal(queryCount, 0);
});
