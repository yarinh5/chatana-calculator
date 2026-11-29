import assert from "node:assert/strict";
import { test } from "node:test";
import { israelToday } from "../src/lib/dashboard-overview.ts";
import {
  checklistForWedding,
  daysUntilDate,
  parseDateISO,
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

test("validates title, date and duplicate IDs", () => {
  assert.throws(() => validateTask(task({ title: " " })), /שם המשימה/);
  assert.throws(() => validateTask(task({ dueDate: "2027-02-29" })), /תאריך/);
  assert.throws(() => validateTask(task(), [task()]), /מזהה/);
  assert.throws(
    () => validateTask(task({ id: "y", title: " לתאם ספק " }), [task()]),
    /כבר קיימת משימה/,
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
