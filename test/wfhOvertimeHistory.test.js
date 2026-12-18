const test = require("node:test");
const assert = require("node:assert/strict");
const { validStart, computeHistory, issuePreview, matchesPreview } = require("../utils/wfhOvertimeHistory");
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
  assert.ok(!matchesPreview(h, previewToken, Date.now() + 301000));
  for (const change of [
    { studentId: "b" }, { from: "2025-10-31" }, { today: "2026-12-19" }, { used: 1 },
    { pending: 1 }, { settings: { attendanceRules: { wfhBonusMinOvertimeHours: 2.5 } } },
    { records: [input.records[0], record("2026-12-17", 120, { reserved: 1 })] },
    { records: [input.records[0], record("2026-12-17", 120.2)] }
  ]) assert.ok(!matchesPreview(computeHistory({ ...input, ...change }), previewToken));
});

test("monthly cap, disabled rule and fractional daily threshold", () => {
  const make = attendanceRules => computeHistory({ ...input, settings: { attendanceRules } });
  assert.equal(make({ wfhBonusMaxMonthlyDays: 0 }).preview.requestedDays, 0);
  assert.equal(make({ wfhBonusEnabled: false }).preview.requestedDays, 0);
  const h = make({ wfhBonusMinOvertimeHours: 1.5, wfhBonusMaxMonthlyDays: 1 });
  assert.equal(h.preview.minutesPerDay, 90);
  assert.deepEqual(h.allocations.map(a => a.minutes), [80, 10]);
});
