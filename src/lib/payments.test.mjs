import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeFinance,
  matchesPayment,
  parseDepositPercent,
  parsePaymentAmount,
  todayISO,
} from "./payments.ts";

test("payment confirmation requires matching identity, destination, date and every entered field", () => {
  const payment = {
    id: "first",
    expenseId: "supplier",
    amount: 320.18,
    paymentDate: "2026-12-28",
    paymentType: "מקדמה",
    paymentMethod: "מזומן",
    note: null,
  };
  assert.equal(
    matchesPayment({ ...payment, updatedAt: "2026-12-28T10:00:00.000001Z" }, payment),
    true,
  );
  for (const [key, value] of Object.entries({
    id: "second",
    expenseId: "other",
    amount: 320.19,
    paymentDate: "2026-12-29",
    paymentType: "יתרה",
    paymentMethod: "אחר",
    note: "נוסף",
  }))
    assert.equal(matchesPayment({ ...payment, [key]: value }, payment), false, key);
});

test("payment dates and due status follow the calendar day in Israel", () => {
  const beforeMidnight = todayISO(new Date("2026-06-01T20:30:00Z"));
  const afterMidnight = todayISO(new Date("2026-06-01T22:30:00Z"));
  assert.equal(beforeMidnight, "2026-06-01");
  assert.equal(afterMidnight, "2026-06-02");

  const schedule = {
    requiresDeposit: false,
    depositPercent: 0,
    depositDate: null,
    balanceDate: "2026-06-01",
  };
  assert.equal(computeFinance(100, [], schedule, beforeMidnight).status, "לא שולם");
  assert.equal(computeFinance(100, [], schedule, afterMidnight).status, "באיחור");
});

test("accepts positive payment amounts in whole agorot", () => {
  assert.equal(parsePaymentAmount("12"), 12);
  assert.equal(parsePaymentAmount("12.3"), 12.3);
  assert.equal(parsePaymentAmount("12.34"), 12.34);
  assert.equal(parsePaymentAmount(" 12.34 "), 12.34);
});

test("rejects fractions of an agora and unsafe or ambiguous amounts", () => {
  for (const value of ["0", "0.001", "12.345", "1e3", "12,34", "", "-1", "90071992547410"]) {
    assert.equal(parsePaymentAmount(value), null, value);
  }
});

test("a deposit percentage is validated as one complete edit before saving", () => {
  assert.equal(parseDepositPercent("0"), 0);
  assert.equal(parseDepositPercent("25"), 25);
  assert.equal(parseDepositPercent(" 15 "), 15);
  assert.equal(parseDepositPercent("100"), 100);
  for (const value of ["", " ", "-1", "15.5", "100.01", "1e2", "12,5", "abc"]) {
    assert.equal(parseDepositPercent(value), null, value);
  }
});

test("round a deposit half an agora up and leave the exact remainder on the balance", () => {
  for (const [price, depositPercent, deposit, balance] of [
    [1001.34, 30, 300.4, 700.94],
    [1001.35, 30, 300.41, 700.94],
    [1001.36, 30, 300.41, 700.95],
    [1024.09, 50, 512.05, 512.04],
    [1001.35, 0, 0, 1001.35],
    [1001.35, 100, 1001.35, 0],
  ]) {
    const finance = computeFinance(
      price,
      [],
      { requiresDeposit: true, depositPercent, depositDate: null, balanceDate: null },
      "2026-12-01",
    );
    assert.equal(finance.depositAmount, deposit);
    assert.equal(finance.balanceAmount, balance);
  }
});

test("next due payment follows the earliest open date", () => {
  const schedule = {
    requiresDeposit: true,
    depositPercent: 30,
    depositDate: "2026-12-20",
    balanceDate: "2026-11-28",
  };
  const earlierBalance = computeFinance(1000, [], schedule, "2026-11-29");
  assert.equal(earlierBalance.nextDueDate, "2026-11-28");
  assert.equal(earlierBalance.nextDueAmount, 700);
  assert.equal(earlierBalance.overdueAmount, 700);

  const ordinary = computeFinance(
    1000,
    [],
    { ...schedule, depositDate: "2026-11-30", balanceDate: "2026-12-20" },
    "2026-11-29",
  );
  assert.equal(ordinary.nextDueDate, "2026-11-30");
  assert.equal(ordinary.nextDueAmount, 300);
});

test("a fully paid expense has no next due payment even when payments have another type", () => {
  const payment = {
    id: "payment-1",
    expenseId: "expense-1",
    amount: 1000,
    paymentDate: "2026-11-20",
    paymentType: "יתרה",
    paymentMethod: "מזומן",
    note: null,
  };
  const finance = computeFinance(
    1000,
    [payment],
    {
      requiresDeposit: true,
      depositPercent: 30,
      depositDate: "2026-11-30",
      balanceDate: "2026-12-20",
    },
    "2026-11-29",
  );
  assert.equal(finance.remaining, 0);
  assert.equal(finance.nextDueDate, null);
  assert.equal(finance.nextDueAmount, 0);
});

test("one unpaid agora does not mark the expense or balance as fully paid", () => {
  const payment = {
    id: "payment-1",
    expenseId: "expense-1",
    amount: 99.99,
    paymentDate: "2026-11-20",
    paymentType: "יתרה",
    paymentMethod: "מזומן",
    note: null,
  };
  const deposit = {
    requiresDeposit: false,
    depositPercent: 0,
    depositDate: null,
    balanceDate: "2026-11-28",
  };
  const partial = computeFinance(100, [payment], deposit, "2026-11-29");
  assert.equal(partial.remaining, 0.01);
  assert.equal(partial.balanceStatus, "שולם חלקית");
  assert.equal(partial.status, "באיחור");
  assert.equal(partial.percentPaid, 99);
  assert.equal(partial.overdueAmount, 0.01);

  const exact = computeFinance(100, [{ ...payment, amount: 100 }], deposit, "2026-11-29");
  assert.equal(exact.remaining, 0);
  assert.equal(exact.balanceStatus, "שולם במלואו");
  assert.equal(exact.status, "שולם במלואו");
  assert.equal(exact.percentPaid, 100);
});

test("due and overdue amounts cannot exceed the actual outstanding balance", () => {
  const finance = computeFinance(
    1000,
    [
      {
        id: "payment-1",
        expenseId: "expense-1",
        amount: 600,
        paymentDate: "2026-11-20",
        paymentType: "מקדמה",
        paymentMethod: "מזומן",
        note: null,
      },
    ],
    {
      requiresDeposit: true,
      depositPercent: 30,
      depositDate: "2026-11-20",
      balanceDate: "2026-11-28",
    },
    "2026-11-29",
  );
  assert.equal(finance.remaining, 400);
  assert.equal(finance.nextDueDate, "2026-11-28");
  assert.equal(finance.nextDueAmount, 400);
  assert.equal(finance.overdueAmount, 400);
});
