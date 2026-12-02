import assert from "node:assert/strict";
import { test } from "node:test";
import { israelToday } from "../src/lib/dashboard-overview.ts";
import {
  checklistForWedding,
  daysUntilDate,
  groupTasksForTimeline,
  parseDateISO,
  saveTaskDraft,
  summarizeTasks,
  tasksForCalendarDate,
  validateTask,
  validateTaskLinks,
} from "../src/lib/task-domain.ts";

const task = (patch = {}) => ({
  id: "x",
  templateKey: null,
  title: "לתאם ספק",
  dueDate: "2027-06-01",
  priority: "high",
  status: "todo",
  category: "ספקים",
  assigneeUserId: null,
  vendorId: null,
  paymentId: null,
  ...patch,
});

test("uses valid UTC calendar dates and rejects impossible days", () => {
  assert.equal(parseDateISO("2027-02-29"), null);
  assert.ok(parseDateISO("2028-02-29"));
  assert.equal(daysUntilDate("2027-06-10", "2027-06-01"), 9);
});

test("generates deterministic checklist once and computes dates from wedding day", () => {
  const generated = checklistForWedding("2027-06-10", []);
  assert.equal(generated.length, 7);
  assert.equal(generated.find((item) => item.templateKey === "final")?.dueDate, "2027-06-03");
  assert.deepEqual(checklistForWedding("2027-06-10", generated), []);
  assert.equal(
    checklistForWedding("2027-06-10", [
      { ...generated[0], templateKey: null, title: "לבדוק\u00a0 ולבחור אולם" },
    ]).some((item) => item.templateKey === "venue"),
    false,
  );
});

test("summaries exclude completed tasks from overdue and due soon", () => {
  const summary = summarizeTasks(
    [
      task({ id: "late", dueDate: "2027-05-30" }),
      task({ id: "soon", dueDate: "2027-06-03" }),
      task({ id: "done", dueDate: "2027-05-29", status: "done" }),
    ],
    "2027-06-01",
  );
  assert.deepEqual(summary, { total: 3, open: 2, done: 1, overdue: 1, dueSoon: 1 });
});

test("task deadlines and countdown use the Israeli calendar day across UTC midnight", () => {
  const beforeIsraelMidnight = israelToday(new Date("2026-06-01T20:59:00Z"));
  const afterIsraelMidnight = israelToday(new Date("2026-06-01T21:01:00Z"));
  assert.equal(beforeIsraelMidnight, "2026-06-01");
  assert.equal(afterIsraelMidnight, "2026-06-02");
  assert.equal(daysUntilDate("2026-06-03", beforeIsraelMidnight), 2);
  assert.equal(daysUntilDate("2026-06-03", afterIsraelMidnight), 1);
  assert.equal(summarizeTasks([task({ dueDate: "2026-06-01" })], beforeIsraelMidnight).overdue, 0);
  assert.equal(summarizeTasks([task({ dueDate: "2026-06-01" })], afterIsraelMidnight).overdue, 1);
});

test("empty calendar cells never display tasks without a due date", () => {
  const due = task({ id: "due", dueDate: "2026-11-30" });
  const undated = task({ id: "undated", dueDate: null });
  assert.deepEqual(tasksForCalendarDate([due, undated], null), []);
  assert.deepEqual(tasksForCalendarDate([due, undated], "2026-11-30"), [due]);
});

test("timeline groups dates by month and day and keeps undated tasks once", () => {
  const input = [
    task({ id: "december", title: "דצמבר", dueDate: "2027-12-01" }),
    task({ id: "undated-b", title: "בלי תאריך ב", dueDate: null }),
    task({ id: "november-b", title: "משימה ב", dueDate: "2027-11-30" }),
    task({ id: "november-a", title: "משימה א", dueDate: "2027-11-30" }),
    task({ id: "earlier", title: "מוקדם", dueDate: "2027-11-02" }),
    task({ id: "undated-a", title: "בלי תאריך א", dueDate: null }),
  ];
  const grouped = groupTasksForTimeline(input);
  assert.deepEqual(
    grouped.months.map((group) => group.month),
    ["2027-11", "2027-12"],
  );
  assert.deepEqual(
    grouped.months[0].days.map((day) => day.date),
    ["2027-11-02", "2027-11-30"],
  );
  assert.deepEqual(
    grouped.months[0].days[1].tasks.map((entry) => entry.id),
    ["november-a", "november-b"],
  );
  assert.deepEqual(
    grouped.undated.map((entry) => entry.id),
    ["undated-a", "undated-b"],
  );
  const shownIds = [
    ...grouped.months.flatMap((month) =>
      month.days.flatMap((day) => day.tasks.map((entry) => entry.id)),
    ),
    ...grouped.undated.map((entry) => entry.id),
  ];
  assert.deepEqual(new Set(shownIds), new Set(input.map((entry) => entry.id)));
  assert.equal(shownIds.length, input.length);
  assert.deepEqual(groupTasksForTimeline([]), { months: [], undated: [] });
  assert.deepEqual(
    input.map((entry) => entry.id),
    ["december", "undated-b", "november-b", "november-a", "earlier", "undated-a"],
  );
});

test("validates title, date and duplicate IDs", () => {
  assert.throws(() => validateTask(task({ title: " " })), /שם המשימה/);
  assert.throws(() => validateTask(task({ dueDate: "2027-02-29" })), /תאריך/);
  assert.throws(() => validateTask(task(), [task()]), /מזהה/);
  assert.throws(
    () => validateTask(task({ id: "y", title: " לתאם ספק " }), [task()]),
    /כבר קיימת משימה/,
  );
  assert.throws(
    () => validateTask(task({ id: "z", title: "לתאם\u00a0 \tספק" }), [task()]),
    /כבר קיימת משימה/,
  );
  assert.doesNotThrow(() =>
    validateTask(task({ id: "z", title: "לתאם ספק", dueDate: "2027-06-02" }), [task()]),
  );
});

test("consecutive draft saves reject duplicate title and date but allow editing the existing task", () => {
  const first = task({ id: "first", templateKey: "venue" });
  const saved = saveTaskDraft([], first, null, [], [], []);
  assert.throws(
    () => saveTaskDraft(saved, task({ id: "second" }), null, [], [], []),
    /כבר קיימת משימה/,
  );
  assert.equal(saved.length, 1);

  const edited = saveTaskDraft(saved, { ...first, title: "לתאם ספק מעודכן" }, "first", [], [], []);
  assert.equal(edited.length, 1);
  assert.equal(edited[0].title, "לתאם ספק מעודכן");
  assert.equal(edited[0].templateKey, "venue");
  assert.throws(
    () => saveTaskDraft(edited, task({ id: "missing" }), "missing", [], [], []),
    /אינה קיימת/,
  );
});

test("accepts only currently available task vendor and payment links", () => {
  assert.doesNotThrow(() => validateTaskLinks(task(), [], []));
  assert.doesNotThrow(() =>
    validateTaskLinks(
      task({ vendorId: "vendor-one", paymentId: "payment-one" }),
      ["vendor-one"],
      ["payment-one"],
    ),
  );
  assert.throws(
    () => validateTaskLinks(task({ vendorId: "other-vendor" }), ["vendor-one"], []),
    /הספק שנבחר אינו זמין/,
  );
  assert.throws(
    () => validateTaskLinks(task({ paymentId: "other-payment" }), [], ["payment-one"]),
    /התשלום שנבחר אינו זמין/,
  );
  assert.throws(
    () => validateTaskLinks(task({ vendorId: "vendor-one" }), [], []),
    /הספק שנבחר אינו זמין/,
  );
  assert.throws(
    () => validateTaskLinks(task({ paymentId: "payment-one" }), [], []),
    /התשלום שנבחר אינו זמין/,
  );
});

test("assigns a task only to a participant available in the current workspace", () => {
  const assigned = task({ assigneeUserId: "11111111-1111-4111-8111-111111111111" });
  assert.doesNotThrow(() =>
    validateTaskLinks(assigned, [], [], ["11111111-1111-4111-8111-111111111111"]),
  );
  assert.throws(
    () => validateTaskLinks(assigned, [], [], ["22222222-2222-4222-8222-222222222222"]),
    /האחראי\/ת שנבחרו אינם זמינים/,
  );
  assert.throws(() => validateTaskLinks(assigned, [], []), /האחראי\/ת שנבחרו אינם זמינים/);
  assert.doesNotThrow(() => validateTaskLinks(task(), [], [], []));
});
