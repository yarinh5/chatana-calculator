import assert from "node:assert/strict";
import test from "node:test";
import { attendanceRatio, forecastAttendees } from "../src/lib/attendance-forecast.ts";
import { compareBudget } from "../src/lib/budget-comparison.ts";
import { estimateCommittedExpenses } from "../src/lib/expense-pricing.ts";
import { simulateScenario } from "../src/lib/scenario-domain.ts";

const event = {
  invitedGuests: 150,
  attendanceRate: 0.57,
  reserveGuests: 4,
  mealPrice: 250,
  fixedCosts: 9007,
  extraCostPerAttendee: 0,
  averageGift: 400,
  budget: 30000,
};
const expenses = [
  { id: "meal", price: 0, meal_price: 250 },
  { id: "fixed", price: 9007, meal_price: null },
];

test("57% of 150 invites means 86 contributors and 90 charged seats across financial views", () => {
  const settings = { attendance_rate: 57, reserve: 4 };
  assert.equal(estimateCommittedExpenses(expenses, { ...settings, total_invited: 150 }), 31507);
  const comparison = compareBudget(
    { status: "ready", data: { planAmount: 30000, expenses, settings } },
    { status: "ready", data: { groups: 50, invited: 150 } },
  );
  assert.deepEqual(comparison, {
    kind: "ready",
    plannedAgorot: 3000000,
    committedAgorot: 3150700,
    invitedFromList: 150,
    overrunAgorot: 150700,
  });
  assert.deepEqual(simulateScenario(event), {
    expectedAttendees: 86,
    expectedExpenses: 31507,
    expectedGiftIncome: 34400,
    expectedProfit: 2893,
    budgetVariance: -1507,
    breakEvenGift: 366.37,
  });
});

for (const [invitedGuests, percent, ratio, expected] of [
  [25, 58, 0.58, 15],
  [100, 56.5, 0.565, 57],
  [250, 64.6, 0.646, 162],
]) {
  test(`${percent}% of ${invitedGuests} rounds half up to ${expected} attendees`, () => {
    const forecast = simulateScenario({ ...event, invitedGuests, attendanceRate: ratio });
    assert.equal(forecast.expectedAttendees, expected);
    const committed = estimateCommittedExpenses(expenses, {
      total_invited: invitedGuests,
      attendance_rate: percent,
      reserve: 4,
    });
    assert.equal(committed, (expected + 4) * 250 + 9007);
    assert.equal(forecast.expectedExpenses, committed);
  });
}

test("every tenth of a percent stays consistent with an independent integer headcount", () => {
  for (let tenths = 0; tenths <= 1000; tenths++) {
    const ratio = attendanceRatio(tenths / 10);
    assert.equal(ratio, tenths / 1000);
    for (const invited of [0, 1, 25, 50, 100, 150, 250, 500, 9999]) {
      const expected = Math.floor((invited * tenths + 500) / 1000);
      assert.equal(forecastAttendees(invited, ratio), expected);
    }
  }
});

test("values strictly below a half stay below the threshold", () => {
  const forecast = (attendanceRate) =>
    simulateScenario({ ...event, invitedGuests: 100, attendanceRate }).expectedAttendees;
  assert.equal(forecast(0.5649999999999998), 56);
  assert.equal(forecast(0.5650000000000001), 57);
});

test("actual attendance, including zero, overrides the forecast without removing the reserve", () => {
  const empty = simulateScenario({ ...event, actualGuests: 0 });
  assert.equal(empty.expectedAttendees, 0);
  assert.equal(empty.expectedExpenses, 10007);
  assert.equal(empty.expectedGiftIncome, 0);
  assert.equal(empty.breakEvenGift, null);
  const observed = simulateScenario({ ...event, actualGuests: 80 });
  assert.equal(observed.expectedAttendees, 80);
  assert.equal(observed.expectedExpenses, 30007);
  assert.equal(observed.expectedGiftIncome, 32000);
});
