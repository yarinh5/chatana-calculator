import assert from "node:assert/strict";
import test from "node:test";
import { analyzeAdvisorQuestion } from "./advisor-analysis.ts";
import {
  ADVISOR_QUESTIONS as q,
  validateAdvisorRequest,
  requestAdvisorAdvice,
  buildAdvisorRequest,
} from "./ai-advisor.ts";
import { buildPlanPreviewSnapshot } from "./financial-plan-preview.ts";
import { calculateHealthScore } from "./health-score.ts";

const expenses = [
  {
    id: "private-meal",
    price: 999,
    mealPrice: 33.33,
    category: "hidden",
    vendorId: "private-vendor",
  },
  {
    id: "private-line",
    price: 100.01,
    mealPrice: null,
    category: "hidden",
    vendorId: "private-vendor",
  },
  { id: "other", price: 40.05, mealPrice: null, category: "hidden", vendorId: null },
];
const assumptions = { invitedGuests: 20, attendanceRate: 75, reserveGuests: 2, averageGift: 50 };
function source({
  rows = expenses,
  guests = 17,
  budget = 650,
  targets = new Map(),
  payments = null,
  canViewVendors = true,
} = {}) {
  return {
    expenses: rows,
    financial: buildPlanPreviewSnapshot(rows, guests, targets, budget, payments, canViewVendors),
    canViewVendors,
    assumptions,
    canViewPayments: payments !== null,
    overdueCount: payments ? 0 : null,
    health: calculateHealthScore({
      daysUntilWedding: 14,
      tasks: { openCount: 10, overdueCount: 1 },
    }),
    planPending: false,
    healthPending: false,
  };
}
const evaluate = (kind, input = source(), n) => analyzeAdvisorQuestion(q[kind], input, n);

test("uses the current calculator goal, distinguishes an explicit zero and reports only known line overruns", () => {
  const data = source({
    budget: 0,
    targets: new Map([
      ["private-line", 50],
      ["other", 100],
    ]),
  });
  const budget = evaluate("budget_review", data);
  assert.equal(budget.committed, 706.67);
  assert.equal(budget.variance, -706.67);
  assert.equal(budget.withTargets, 2);
  assert.equal(budget.aboveTarget, 1);
  assert.equal(budget.overrun, 50.01);
  const missing = evaluate("budget_review", source({ budget: null }));
  assert.equal(missing.planned, null);
  assert.equal(missing.variance, null);
});

test("reserve incurs variable costs but never contributes gift income, break-even rounds up", () => {
  const r = evaluate("break_even_gift", source({ budget: null }));
  assert.equal(r.attendees, 15);
  assert.equal(r.cost, 706.67);
  assert.equal(r.breakEvenGift, 47.12);
  assert.deepEqual(r.request.scenario, { breakEvenGift: 47.12 });
  const noGuests = { ...source({ guests: 2 }), assumptions: { ...assumptions, attendanceRate: 0 } };
  assert.equal(evaluate("break_even_gift", noGuests).kind, "unavailable");
});

test("cutting invitations compares both income and costs while preserving the original list and reserve", () => {
  const data = source();
  const before = structuredClone(data);
  const r = evaluate("guest_count_impact", data, 4);
  assert.equal(r.previousAttendees, 15);
  assert.equal(r.alternative.expectedAttendees, 12);
  assert.equal(r.alternative.expectedExpenses, 606.68);
  assert.equal(r.delta.potentialSavings, 99.99);
  assert.equal(r.delta.incomeDifference, -150);
  assert.equal(r.delta.profitDifference, -50.01);
  assert.deepEqual(data, before);
  for (const n of [0, -1, 21, 1.5, NaN, undefined])
    assert.equal(evaluate("guest_count_impact", data, n).kind, "unavailable");
  const lowerGift = evaluate(
    "guest_count_impact",
    { ...data, assumptions: { ...assumptions, averageGift: 25 } },
    4,
  );
  assert.equal(lowerGift.delta.profitDifference, 24.99);
});

test("savings caps the fixed option, rounds up the unit discount and keeps signed balances", () => {
  const data = { ...source(), assumptions: { ...assumptions, averageGift: 1 } };
  const save = (n) => analyzeAdvisorQuestion(`איך אפשר להוריד את עלות החתונה ב־${n} ₪?`, data);
  const r = save(150);
  assert.equal(r.fixedCut, 140.06);
  assert.equal(r.variableCut, 9.94);
  assert.equal(r.perSeat, 8.83);
  assert.equal(r.costAfter, 556.67);
  assert.equal(r.profitAfter, -541.67);
  // Only 15 gifts, but the discount applies to all 17 seats, including reserves.
  assert.deepEqual(r.seatOffer, {
    price: 24.5,
    saving: 150.11,
    cost: 556.56,
    profit: -541.56,
  });
  assert.equal(save(100).variableCut, 0);
  assert.equal(save(567).perSeat, null);
  assert.equal(save(567).seatOffer, null);
  assert.equal(save(707).kind, "unavailable");
  const noSeats = analyzeAdvisorQuestion("איך אפשר להוריד את עלות החתונה ב־100 ₪?", {
    ...source({ guests: 0 }),
    assumptions: { ...assumptions, attendanceRate: 0, reserveGuests: 0 },
  });
  assert.equal(noSeats.perSeat, null);
  assert.equal(noSeats.seatOffer, null);
  assert.equal(noSeats.costAfter, 40.06);
});

test("a uniform discount combines per-person lines, changes no data and stays out of the provider request", () => {
  const rows = [
    { ...expenses[0], mealPrice: 0.41 },
    { ...expenses[1], mealPrice: 0.59 },
  ];
  const data = source({ rows });
  const before = structuredClone(data);
  const save = (amount) =>
    analyzeAdvisorQuestion(`איך אפשר להוריד את עלות החתונה ב־${amount} ₪?`, data);
  const exact = save(17);
  assert.equal(exact.perSeat, 1);
  assert.deepEqual(exact.seatOffer, { price: 0, saving: 17, cost: 0, profit: 750 });
  const rounded = save(1);
  assert.equal(rounded.perSeat, 0.06);
  assert.deepEqual(rounded.seatOffer, { price: 0.94, saving: 1.02, cost: 15.98, profit: 734.02 });
  assert.deepEqual(rounded.request.scenario, { expectedExpenses: 17, expectedProfit: 733 });
  assert.equal(validateAdvisorRequest(rounded.request), true);
  assert.deepEqual(data, before);
});

test("only authorized, linked commitments appear in vendor analysis, no names, payments or IDs leave it", async () => {
  const data = source({ payments: new Map([["other", [30]]]) });
  const v = evaluate("vendor_review", data);
  assert.equal(v.unlinked, 40.05);
  assert.deepEqual(v.request.finance, {
    linkedVendors: 1,
    linkedCommitted: 666.62,
    largestCommitment: 666.62,
  });
  assert.equal(v.request.scenario, null);
  assert.equal(v.request.health, null);
  assert.doesNotMatch(JSON.stringify(v), /private-|hidden|paid|other/);
  assert.equal(validateAdvisorRequest({ ...v.request, health: false }), false);
  assert.equal(validateAdvisorRequest({ ...v.request, scenario: 0 }), false);
  assert.throws(() =>
    buildAdvisorRequest({ question: q.vendor_review, financial: data.financial }),
  );
  assert.equal(evaluate("vendor_review", { ...data, canViewVendors: false }).kind, "unavailable");
  assert.equal(evaluate("vendor_review", source({ rows: [expenses[2]] })).kind, "unavailable");
  for (const patch of [
    { linkedVendors: 0 },
    { largestCommitment: 667 },
    { linkedCommitted: 666.621 },
    { vendorId: "id" },
    { linkedVendors: 1.5 },
  ]) {
    const forged = { ...v.request, finance: { ...v.request.finance, ...patch } };
    assert.equal(validateAdvisorRequest(forged), false);
    const result = await requestAdvisorAdvice(
      () => assert.fail("Unexpected outbound request"),
      forged,
    );
    assert.equal(result.error, "invalid_request");
  }
});

test("payment access is checked on each calculation and overpayment never offsets another balance", () => {
  const data = source({ payments: new Map([["private-line", [120.01]]]) });
  const r = evaluate("payment_risks", data);
  assert.equal(r.remaining, 606.66);
  assert.equal(r.overpaid, 20);
  assert.equal(r.paid, 120.01);
  assert.equal(evaluate("payment_risks", { ...data, canViewPayments: false }).kind, "unavailable");
  assert.equal(evaluate("payment_risks", { ...data, overdueCount: null }).kind, "unavailable");
  assert.equal(
    evaluate("payment_risks", { ...source(), canViewPayments: true, overdueCount: 0 }).kind,
    "unavailable",
  );
});

test("health uses the same coverage and missing data semantics, independent of payment or finance loading", () => {
  const data = { ...source(), financial: null };
  const r = evaluate("planning_gaps", data);
  assert.equal(r.health.score, null);
  assert.equal(r.request.health.score, null);
  assert.equal(r.request.health.areaScores.tasks, data.health.areas.tasks.score);
  assert.deepEqual(r.request.finance, null);
  assert.equal(evaluate("planning_gaps", { ...data, healthPending: true }).kind, "unavailable");
});

test("missing, inconsistent or invalid expense sources do not become advice", () => {
  for (const sourcePatch of [
    { financial: null },
    { assumptions: null },
    { planPending: true },
    { expenses: [] },
    { expenses: expenses.slice(1) },
  ]) {
    assert.equal(evaluate("budget_review", { ...source(), ...sourcePatch }).kind, "unavailable");
  }
  assert.equal(evaluate("break_even_gift", source({ guests: 18 })).kind, "unavailable");
  assert.equal(
    evaluate("break_even_gift", {
      ...source(),
      assumptions: { ...assumptions, averageGift: 0.001 },
    }).kind,
    "unavailable",
  );
  assert.equal(
    analyzeAdvisorQuestion(q.budget_review + " personal@example.test", source()).kind,
    "unavailable",
  );
});
