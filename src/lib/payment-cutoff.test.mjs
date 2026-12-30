import assert from "node:assert/strict";
import test from "node:test";
import { computeFinance, isPaymentDate, todayISO } from "./payments.ts";
import { buildPaymentTimeline } from "./payment-timeline.ts";
import { derivePaymentDueItems } from "./payment-notices.ts";
import { buildHealthScoreEvidence } from "./health-score-evidence.ts";

const deposit = {
  requiresDeposit: true,
  depositPercent: 20,
  depositDate: "2026-12-28",
  balanceDate: "2027-01-01",
};
const expense = {
  id: "e",
  name: "אולם",
  price: 1000,
  meal_price: null,
  requires_deposit: true,
  deposit_percent: 20,
  deposit_date: deposit.depositDate,
  balance_date: deposit.balanceDate,
};
const row = (id, amount, paymentDate, paymentType = "מקדמה") => ({
  id,
  expenseId: expense.id,
  amount,
  paymentDate,
  paymentType,
});
const tomorrow = row("1", 200, "2026-12-30");
const today = "2026-12-29";

test("payment dates require real calendar days with years 0001 through 9999", () => {
  for (const date of ["0001-01-01", "2000-02-29", "9999-12-31"]) {
    assert.equal(isPaymentDate(date), true, date);
  }
  for (const date of [
    "0000-01-01",
    "1900-02-29",
    "0001-01-01 BC",
    "10000-01-01",
    "-infinity",
    "infinity",
  ]) {
    assert.equal(isPaymentDate(date), false, date);
  }
});

function project(rows, asOf) {
  const finance = computeFinance(1000, rows, deposit, asOf);
  const timeline = buildPaymentTimeline([{ ...deposit, id: expense.id, finance }], rows, asOf);
  const notices = derivePaymentDueItems([expense], rows, asOf);
  return { finance, timeline, notices };
}

test("future deposit leaves overdue obligations open until midnight in Israel", () => {
  const before = project([tomorrow], todayISO(new Date("2026-12-29T21:59:59.999Z")));
  assert.equal(before.finance.status, "באיחור");
  assert.equal(before.finance.depositPaid, 0);
  assert.equal(before.finance.overdueAmount, 200);
  assert.equal(before.finance.remaining, 1000);
  assert.equal(before.timeline.totalScheduled, 1000);
  assert.equal(before.timeline.totalFuture, 200);
  assert.equal(before.timeline.totalPaid, 0);
  assert.deepEqual(
    before.notices.items.map((i) => [i.part, i.dueAmount]),
    [
      ["deposit", 200],
      ["balance", 800],
    ],
  );
  const after = project([tomorrow], todayISO(new Date("2026-12-29T22:00:00Z")));
  assert.equal(after.finance.status, "שולמה מקדמה");
  assert.equal(after.finance.depositPaid, 200);
  assert.equal(after.finance.remaining, 800);
  assert.equal(after.timeline.totalScheduled, 800);
  assert.equal(after.timeline.totalFuture, 0);
  assert.equal(after.timeline.totalPaid, 200);
  assert.deepEqual(
    after.notices.items.map((i) => [i.part, i.dueAmount]),
    [["balance", 800]],
  );
});

test("monthly ledger separates mixed dates without netting future overpayment", () => {
  const rows = [row("0", 100.05, today), tomorrow, row("2", 810.12, "2027-01-02", "יתרה")];
  const { finance, timeline } = project(rows, today);
  assert.equal(finance.overpaid, 0);
  assert.equal(finance.overdueAmount, 99.95);
  assert.equal(timeline.totalFuture, 1010.12);
  assert.equal(timeline.totalRemaining, 899.95);
  assert.deepEqual(timeline.months, [
    {
      month: "2026-12",
      paidToDate: 100.05,
      paidChange: null,
      entries: [
        {
          id: "e:deposit",
          expenseId: "e",
          date: "2026-12-28",
          kind: "due",
          type: "מקדמה",
          amount: 99.95,
        },
        {
          id: "0",
          expenseId: "e",
          date: "2026-12-29",
          kind: "paid",
          type: "מקדמה",
          amount: 100.05,
        },
        { id: "1", expenseId: "e", date: "2026-12-30", kind: "future", type: "מקדמה", amount: 200 },
      ],
      paid: 100.05,
      paidCount: 1,
      future: 200,
      futureCount: 1,
      openDue: 99.95,
      openDueCount: 1,
    },
    {
      month: "2027-01",
      paidToDate: null,
      paidChange: null,
      entries: [
        {
          id: "e:balance",
          expenseId: "e",
          date: "2027-01-01",
          kind: "due",
          type: "יתרה",
          amount: 800,
        },
        {
          id: "2",
          expenseId: "e",
          date: "2027-01-02",
          kind: "future",
          type: "יתרה",
          amount: 810.12,
        },
      ],
      paid: 0,
      paidCount: 0,
      future: 810.12,
      futureCount: 1,
      openDue: 800,
      openDueCount: 1,
    },
  ]);
  const final = project(rows, "2027-01-02");
  assert.equal(final.timeline.totalOverpaid, 110.17);
  assert.equal(final.timeline.totalRemaining, 0);
  assert.equal(final.timeline.totalFuture, 0);
});

test("future entries still require unique IDs, valid dates and positive whole agorot", () => {
  for (const rows of [
    [tomorrow, tomorrow],
    [row("1", 20, "2027-02-29")],
    [row("1", 0, "2027-01-01")],
    [row("1", 1.005, "2027-01-01")],
  ]) {
    assert.throws(() => project(rows, today));
  }
});

test("future payment cannot mask missing due dates in the readiness score", () => {
  const missing = { status: "unavailable", reason: "אין הרשאה" };
  const score = (date) =>
    buildHealthScoreEvidence({
      daysUntilWedding: 10,
      today: date,
      rsvp: missing,
      vendors: missing,
      payments: {
        status: "ready",
        data: {
          expenses: [{ ...expense, balance_date: null }],
          payments: [row("1", 1000, tomorrow.paymentDate)],
        },
      },
    });
  assert.equal(score(today).result.areas.payments, null);
  assert.match(score(today).details.payments.missingReason, /מועדי תשלום/);
  assert.equal(score(tomorrow.paymentDate).result.areas.payments.score, 100);
});
