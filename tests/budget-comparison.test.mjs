import assert from "node:assert/strict";
import test from "node:test";
import { compareBudget } from "../src/lib/budget-comparison.ts";
import { buildHealthScoreEvidence } from "../src/lib/health-score-evidence.ts";

const ready = (data) => ({ status: "ready", data });
const unavailable = (reason) => ({ status: "unavailable", reason });
const fixed = (price, id = "fixed") => ({ id, price, meal_price: null });
const budget = (planAmount, expenses, settings = null) => ready({ planAmount, expenses, settings });
const health = (source) =>
  buildHealthScoreEvidence({
    today: "2026-12-06",
    daysUntilWedding: 30,
    vendors: unavailable("missing"),
    payments: unavailable("missing"),
    rsvp: unavailable("missing"),
    budget: source,
  });

test("a zero plan makes the full commitment an overrun while a missing plan cannot be compared", () => {
  const source = budget(0, [fixed(55.07)]);
  assert.deepEqual(compareBudget(source), {
    kind: "ready",
    plannedAgorot: 0,
    committedAgorot: 5507,
    invitedFromList: null,
    overrunAgorot: 5507,
  });
  const view = health(source);
  assert.equal(view.result.areas.budget, null);
  assert.match(view.details.budget.missingReason, /₪0/);
  assert.equal(compareBudget(budget(null, [fixed(55.07)])).kind, "unavailable");
  assert.deepEqual(compareBudget(unavailable("דפדוף ההוצאות נכשל")), {
    kind: "unavailable",
    reason: "דפדוף ההוצאות נכשל",
  });
});

test("fixed commitments are compared down to the last agora without guest or payment access", () => {
  const denied = unavailable("אין הרשאה למוזמנים");
  const rows = [fixed(0.1), fixed(0.2, "second")];
  assert.equal(compareBudget(budget(0.3, rows), denied).overrunAgorot, 0);
  assert.equal(compareBudget(budget(0.35, rows), denied).overrunAgorot, 0);
  assert.equal(compareBudget(budget(0.29, rows), denied).overrunAgorot, 1);
  const large = 90071992547409;
  assert.equal(
    compareBudget(budget(large, [fixed(large), fixed(0.01, "second")])).overrunAgorot,
    1,
  );
});

test("meal pricing uses complete guest evidence and the same saved attendance rule as the calculator", () => {
  const rows = [fixed(10), { id: "meal", meal_price: 20.05, price: 500 }];
  const settings = { attendance_rate: 75, reserve: 2 };
  const source = budget(210.49, rows, settings);
  const guests = ready({ groups: 2, invited: 10 });
  assert.deepEqual(compareBudget(source, guests), {
    kind: "ready",
    plannedAgorot: 21049,
    committedAgorot: 21050,
    invitedFromList: 10,
    overrunAgorot: 1,
  });
  assert.equal(compareBudget(budget(0, rows, settings), guests).overrunAgorot, 21050);
  for (const counts of [
    undefined,
    unavailable("אין הרשאה"),
    ready({ groups: 0, invited: 0 }),
    ready({ groups: 4, invited: 3 }),
  ]) {
    assert.equal(compareBudget(source, counts).kind, "unavailable");
  }
  for (const invalid of [
    null,
    { attendance_rate: 101, reserve: 0 },
    { attendance_rate: 75, reserve: 0.5 },
  ]) {
    assert.equal(compareBudget(budget(0, rows, invalid), guests).kind, "unavailable");
  }
});

test("incomplete or invalid amounts and duplicate expenses cannot produce a budget signal", () => {
  for (const source of [
    budget(-1, [fixed(5)]),
    budget(0.001, [fixed(5)]),
    budget(10, []),
    budget(10, [fixed(20), fixed(40)]),
    budget(10, [fixed(null)]),
    budget(0, [fixed(0.001)]),
    budget(0, [fixed(90071992547409), fixed(1, "second")]),
  ]) {
    assert.equal(compareBudget(source).kind, "unavailable");
  }
  const view = health(budget(10, [fixed(0)]));
  assert.equal(view.result.areas.budget, null);
  assert.match(view.details.budget.missingReason, /אין התחייבות כספית חיובית/);
});
