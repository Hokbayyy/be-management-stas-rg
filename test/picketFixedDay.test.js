const test = require("node:test");
const assert = require("node:assert/strict");

const {
  assignNonRepeatingPicketTasks,
  buildRandomizedPicketDayAssignments,
  chooseLeastLoadedPicketDay,
  isEligiblePicketStudent,
  shufflePicketTasks
} = require("../utils/picketService");
const fs = require("node:fs");
const path = require("node:path");

test("new student is assigned to one of the least populated fixed days", () => {
  const counts = new Map([[1, 3], [2, 1], [3, 1], [4, 2], [5, 4]]);

  assert.equal(chooseLeastLoadedPicketDay([1, 2, 3, 4, 5], counts, () => 0), 2);
  assert.equal(chooseLeastLoadedPicketDay([1, 2, 3, 4, 5], counts, () => 0.99), 3);
});

test("random picker assigns every student exactly once and balances weekdays", () => {
  const students = Array.from({ length: 12 }, (_, index) => `student-${index + 1}`);
  const assignments = buildRandomizedPicketDayAssignments(students, [1, 2, 3, 4, 5], () => 0.42);

  assert.equal(assignments.length, students.length);
  assert.equal(new Set(assignments.map((item) => item.studentId)).size, students.length);

  const counts = assignments.reduce((result, item) => {
    result.set(item.dayId, Number(result.get(item.dayId) || 0) + 1);
    return result;
  }, new Map());
  const totals = [...counts.values()];
  assert.ok(Math.max(...totals) - Math.min(...totals) <= 1);
});

test("fixed weekday assignment is stable data, independent from dated schedules", () => {
  const assignments = buildRandomizedPicketDayAssignments(["student-a"], [4], () => 0.5);

  assert.deepEqual(assignments, [{ studentId: "student-a", dayId: 4 }]);
});

test("task shuffle returns one randomized list without replacement", () => {
  const tasks = [{ id: "task-a" }, { id: "task-b" }, { id: "task-c" }];
  const shuffled = shufflePicketTasks(tasks, () => 0);

  assert.deepEqual(shuffled.map((task) => task.id), ["task-b", "task-c", "task-a"]);
  assert.equal(new Set(shuffled.map((task) => task.id)).size, tasks.length);
  assert.deepEqual(tasks.map((task) => task.id), ["task-a", "task-b", "task-c"]);
});

test("isEligiblePicketStudent allows only active Magang and Riset students", () => {
  assert.equal(isEligiblePicketStudent({ status: "Aktif", tipe: "Magang", is_active: true }), true);
  assert.equal(isEligiblePicketStudent({ status: "Aktif", tipe: "Riset", is_active: true }), true);
  assert.equal(isEligiblePicketStudent({ status: "Alumni", tipe: "Magang", is_active: true }), false);
  assert.equal(isEligiblePicketStudent({ status: "Lulus", tipe: "Riset", is_active: true }), false);
  assert.equal(isEligiblePicketStudent({ status: "Cuti", tipe: "Magang", is_active: true }), false);
  assert.equal(isEligiblePicketStudent({ status: "Mengundurkan Diri", tipe: "Riset", is_active: true }), false);
  assert.equal(isEligiblePicketStudent({ status: "Aktif", tipe: "Magang", is_active: false }), false);
  assert.equal(isEligiblePicketStudent({ status: "Aktif", tipe: "Lainnya", is_active: true }), false);
});

test("randomize picket days avoids repeating any student's previous day across consecutive weeks while staying balanced", () => {
  const students = Array.from({ length: 43 }, (_, index) => `STD-${index + 1}`);
  const days = [1, 2, 3, 4, 5];

  let seed = 17;
  const deterministicRandom = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  let previous = new Map();
  for (let week = 1; week <= 5; week += 1) {
    const assignments = buildRandomizedPicketDayAssignments(
      students,
      days,
      deterministicRandom,
      previous
    );

    assert.equal(assignments.length, students.length);
    const counts = new Map(days.map((d) => [d, 0]));
    for (const item of assignments) {
      counts.set(item.dayId, counts.get(item.dayId) + 1);
      if (previous.has(item.studentId)) {
        assert.notEqual(
          item.dayId,
          previous.get(item.studentId),
          `Week ${week}: student ${item.studentId} repeated day ${item.dayId}`
        );
      }
    }

    const totals = [...counts.values()];
    assert.ok(Math.max(...totals) - Math.min(...totals) <= 1, `Week ${week} days must stay balanced`);
    previous = new Map(assignments.map((item) => [item.studentId, item.dayId]));
  }
});

test("randomize picket days handles odd student counts on 2 days and impossible all-same-day gracefully", () => {
  // 3 on Mon, 2 on Tue -> Tue gets cap 3, Mon gets cap 2 -> 0 repeats!
  const prevOdd = new Map([
    ["S1", 1], ["S2", 1], ["S3", 1],
    ["S4", 2], ["S5", 2]
  ]);
  const resOdd = buildRandomizedPicketDayAssignments(["S1", "S2", "S3", "S4", "S5"], [1, 2], () => 0.3, prevOdd);
  for (const item of resOdd) {
    assert.notEqual(item.dayId, prevOdd.get(item.studentId));
  }

  // All 5 on Mon across 2 days -> mathematically max 3 can move to Tue, 2 stay on Mon, balance <= 1
  const prevAllSame = new Map([["S1", 1], ["S2", 1], ["S3", 1], ["S4", 1], ["S5", 1]]);
  const resAllSame = buildRandomizedPicketDayAssignments(["S1", "S2", "S3", "S4", "S5"], [1, 2], () => 0.5, prevAllSame);
  const movedCount = resAllSame.filter((i) => i.dayId === 2).length;
  assert.equal(movedCount, 3);
  assert.equal(resAllSame.length, 5);
});

test("assignNonRepeatingPicketTasks avoids giving the same task as last week while preserving unique-first coverage", () => {
  const tasks = [
    { id: "T1", name: "Sapu" },
    { id: "T2", name: "Pel" },
    { id: "T3", name: "Meja" }
  ];

  // Case 1: equal count (3 students, 3 tasks) -> every student gets distinct task != previous week
  const prevEqual = new Map([["S1", "T1"], ["S2", "T2"], ["S3", "T3"]]);
  const resEqual = assignNonRepeatingPicketTasks({
    studentIds: ["S1", "S2", "S3"],
    activeTasks: tasks,
    previousTaskByStudent: prevEqual,
    random: () => 0
  });
  assert.equal(new Set(resEqual.map((r) => r.task.id)).size, 3);
  for (const r of resEqual) {
    assert.notEqual(r.task.id, prevEqual.get(r.studentId));
  }

  // Case 2: single student with 3 tasks -> never repeats previous task
  const resSingle = assignNonRepeatingPicketTasks({
    studentIds: ["S1"],
    activeTasks: tasks,
    previousTaskByStudent: new Map([["S1", "T2"]]),
    random: () => 0
  });
  assert.notEqual(resSingle[0].task.id, "T2");

  // Case 3: more students than tasks (5 students, 3 tasks) -> covers all 3 tasks & avoids repeats
  const prevMany = new Map([["S1", "T1"], ["S2", "T2"], ["S3", "T3"], ["S4", "T1"], ["S5", "T2"]]);
  const resMany = assignNonRepeatingPicketTasks({
    studentIds: ["S1", "S2", "S3", "S4", "S5"],
    activeTasks: tasks,
    previousTaskByStudent: prevMany,
    random: () => 0.25
  });
  assert.equal(resMany.length, 5);
  assert.equal(new Set(resMany.map((r) => r.task.id)).size, 3);
  for (const r of resMany) {
    assert.notEqual(r.task.id, prevMany.get(r.studentId));
  }
});

test("alumni/withdrawal transitions and dashboard misses enforce picket cleanup and active Magang/Riset filter", () => {
  const root = path.resolve(__dirname, "..");
  const profileSrc = fs.readFileSync(path.join(root, "routes/api/profile.js"), "utf8");
  const withdrawalSrc = fs.readFileSync(path.join(root, "routes/api/withdrawalRequests.js"), "utf8");
  const dashboardSrc = fs.readFileSync(path.join(root, "routes/api/dashboard.js"), "utf8");

  assert.match(profileSrc, /cleanupAlumniPicketData\(student\.id/);
  assert.match(withdrawalSrc, /cleanupAlumniPicketData\(wr\.student_id/);
  assert.match(dashboardSrc, /picket-weekly-misses[\s\S]*s\.status = 'Aktif'[\s\S]*s\.tipe IN \('Magang', 'Riset'\)/);
});
