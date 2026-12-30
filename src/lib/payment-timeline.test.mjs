import assert from "node:assert/strict";
import test from "node:test";
import { computeFinance } from "./payments.ts";
import {
  buildPaymentTimeline as projectTimeline,
  sumOpenDueWithinDays,
} from "./payment-timeline.ts";

const asOf = "2026-11-29";
const buildPaymentTimeline = (expenses, rows) => projectTimeline(expenses, rows, asOf);

const payment = (id, expenseId, amount, paymentDate, paymentType = "מקדמה") => ({
  id,
  expenseId,
  amount,
  paymentDate,
  paymentType,
  paymentMethod: "מזומן",
  note: null,
});

function expense(id, price, rows, options = {}) {
  const deposit = {
    requiresDeposit: options.requiresDeposit ?? false,
    depositPercent: options.depositPercent ?? 30,
    depositDate: options.depositDate ?? null,
    balanceDate: options.balanceDate ?? null,
  };
  return {
    id,
    finance: computeFinance(price, rows, deposit, asOf),
    depositDate: deposit.depositDate,
    balanceDate: deposit.balanceDate,
  };
}

test("groups actual payments and capped open deposit/balance by calendar month", () => {
  const rows = [payment("p1", "e1", 100, "2026-10-31")];
  const timeline = buildPaymentTimeline(
    [
      expense("e1", 1000, rows, {
        requiresDeposit: true,
        depositDate: "2026-11-30",
        balanceDate: "2026-12-15",
      }),
    ],
    rows,
  );
  assert.deepEqual(timeline.months, [
    {
      month: "2026-10",
      paidToDate: 100,
      paidChange: null,
      entries: [
        { id: "p1", expenseId: "e1", date: "2026-10-31", kind: "paid", type: "מקדמה", amount: 100 },
      ],
      paid: 100,
      paidCount: 1,
      future: 0,
      futureCount: 0,
      openDue: 0,
      openDueCount: 0,
    },
    {
      month: "2026-11",
      paidToDate: 100,
      paidChange: null,
      entries: [
        {
          id: "e1:deposit",
          expenseId: "e1",
          date: "2026-11-30",
          kind: "due",
          type: "מקדמה",
          amount: 200,
        },
      ],
      paid: 0,
      paidCount: 0,
      future: 0,
      futureCount: 0,
      openDue: 200,
      openDueCount: 1,
    },
    {
      month: "2026-12",
      paidToDate: null,
      paidChange: null,
      entries: [
        {
          id: "e1:balance",
          expenseId: "e1",
          date: "2026-12-15",
          kind: "due",
          type: "יתרה",
          amount: 700,
        },
      ],
      paid: 0,
      paidCount: 0,
      future: 0,
      futureCount: 0,
      openDue: 700,
      openDueCount: 1,
    },
  ]);
  assert.deepEqual(
    timeline.dueItems.map(({ part, amount }) => [part, amount]),
    [
      ["deposit", 200],
      ["balance", 700],
    ],
  );
  assert.equal(timeline.totalRemaining, 900);
  assert.equal(timeline.totalScheduled, 900);
  assert.equal(timeline.undatedRemaining, 0);
});

test("paid trend compares consecutive closed months only and keeps exact year-crossing totals", () => {
  const rows = [
    payment("f", "x", 45, "2026-11-30"),
    payment("b", "x", 30.19, "2026-01-10"),
    payment("c", "x", 30.2, "2026-02-15"),
    payment("d", "x", 50.55, "2026-10-09"),
    payment("a", "x", 100.2, "2025-12-09"),
    payment("e", "x", 11.01, "2026-11-29"),
  ];
  const timeline = buildPaymentTimeline([expense("x", 400, rows)], rows);
  assert.deepEqual(
    timeline.months.map(({ month, paidToDate, paidChange }) => [month, paidToDate, paidChange]),
    [
      ["2025-12", 100.2, null],
      ["2026-01", 130.39, -70.01],
      ["2026-02", 160.59, 0.01],
      ["2026-10", 211.14, null],
      ["2026-11", 222.15, null],
    ],
  );
  assert.equal(timeline.months.at(-1).paidToDate, timeline.totalPaid);
  assert.equal(timeline.totalFuture, 45);
  assert.deepEqual(
    timeline.months.at(-1).entries.map((row) => row.id),
    ["e", "f"],
  );
});

test("30-day due total includes every open part in the window and excludes later dates", () => {
  const bothDue = buildPaymentTimeline(
    [
      expense("e1", 1000, [], {
        requiresDeposit: true,
        depositPercent: 20,
        depositDate: "2026-12-05",
        balanceDate: "2026-12-15",
      }),
    ],
    [],
  );
  assert.equal(sumOpenDueWithinDays(bothDue.dueItems, "2026-11-29"), 1000);

  const partlyPaidRows = [payment("p1", "e1", 100, "2026-11-28")];
  const partlyPaid = buildPaymentTimeline(
    [
      expense("e1", 1000, partlyPaidRows, {
        requiresDeposit: true,
        depositPercent: 20,
        depositDate: "2026-12-05",
        balanceDate: "2027-01-05",
      }),
    ],
    partlyPaidRows,
  );
  assert.equal(sumOpenDueWithinDays(partlyPaid.dueItems, "2026-11-29"), 100);
  assert.equal(sumOpenDueWithinDays(partlyPaid.dueItems, "2026-11-29", 40), 900);

  assert.equal(
    sumOpenDueWithinDays(
      [
        { expenseId: "past", part: "balance", dueDate: "2026-11-28", amount: 8 },
        { expenseId: "boundary", part: "balance", dueDate: "2026-12-29", amount: 2 },
      ],
      "2026-11-29",
    ),
    2,
  );
});

test("same-date parts share one month without doubling the actual remaining", () => {
  const first = expense("e1", 100, [], {
    requiresDeposit: true,
    depositDate: "2026-12-15",
    balanceDate: "2026-12-15",
  });
  const second = expense("e2", 40, [], { balanceDate: "2026-12-15" });
  const timeline = buildPaymentTimeline([first, second], []);
  assert.deepEqual(timeline.months, [
    {
      month: "2026-12",
      paidToDate: null,
      paidChange: null,
      entries: [
        {
          id: "e1:deposit",
          expenseId: "e1",
          date: "2026-12-15",
          kind: "due",
          type: "מקדמה",
          amount: 30,
        },
        {
          id: "e1:balance",
          expenseId: "e1",
          date: "2026-12-15",
          kind: "due",
          type: "יתרה",
          amount: 70,
        },
        {
          id: "e2:balance",
          expenseId: "e2",
          date: "2026-12-15",
          kind: "due",
          type: "יתרה",
          amount: 40,
        },
      ],
      paid: 0,
      paidCount: 0,
      future: 0,
      futureCount: 0,
      openDue: 140,
      openDueCount: 3,
    },
  ]);
  assert.equal(timeline.totalScheduled, 140);
  assert.equal(timeline.totalRemaining, 140);
});

test("anomalous payment type cannot create more scheduled debt than is actually owed", () => {
  const rows = [payment("p1", "e1", 50, "2026-11-20", "מקדמה")];
  const timeline = buildPaymentTimeline(
    [
      expense("e1", 100, rows, {
        requiresDeposit: true,
        depositDate: "2026-12-20",
        balanceDate: "2026-11-28",
      }),
    ],
    rows,
  );
  assert.deepEqual(timeline.dueItems, [
    { expenseId: "e1", part: "balance", dueDate: "2026-11-28", amount: 50 },
  ]);
  assert.equal(timeline.totalScheduled, 50);
  assert.equal(timeline.totalRemaining, 50);
});

test("keeps the undated part separate from known due dates", () => {
  const timeline = buildPaymentTimeline(
    [
      expense("e1", 100, [], {
        requiresDeposit: true,
        depositDate: "2026-12-10",
        balanceDate: null,
      }),
    ],
    [],
  );
  assert.equal(timeline.totalScheduled, 30);
  assert.equal(timeline.undatedRemaining, 70);
  assert.equal(timeline.totalRemaining, 100);
  assert.equal(timeline.months[0].openDue, 30);
});

test("records overpayment without a false open obligation", () => {
  const rows = [payment("p1", "e1", 150, "2026-11-29", "יתרה")];
  const timeline = buildPaymentTimeline(
    [expense("e1", 100, rows, { balanceDate: "2026-12-10" })],
    rows,
  );
  assert.equal(timeline.totalPaid, 150);
  assert.equal(timeline.totalOverpaid, 50);
  assert.equal(timeline.totalRemaining, 0);
  assert.equal(timeline.totalScheduled, 0);
  assert.equal(timeline.months[0].paid, 150);
  assert.equal(timeline.months[0].openDue, 0);
});

test("one-agora obligations remain visible and one-agora stale finance is rejected", () => {
  const due = expense("e1", 100, [payment("p1", "e1", 99.99, "2026-11-28", "יתרה")], {
    balanceDate: "2026-12-10",
  });
  const rows = [payment("p1", "e1", 99.99, "2026-11-28", "יתרה")];
  const timeline = buildPaymentTimeline([due], rows);
  assert.equal(timeline.totalRemaining, 0.01);
  assert.equal(timeline.totalScheduled, 0.01);
  assert.equal(timeline.dueItems[0].amount, 0.01);

  const unpaid = expense("e2", 100, [], { balanceDate: "2026-12-10" });
  assert.throws(() =>
    buildPaymentTimeline([{ ...unpaid, finance: { ...unpaid.finance, remaining: 99.99 } }], []),
  );
  assert.throws(() =>
    buildPaymentTimeline([{ ...unpaid, finance: { ...unpaid.finance, price: 100.001 } }], []),
  );
});

test("rejects invalid dates, amounts, duplicate or cross-expense rows, and stale finance", () => {
  const base = expense("e1", 100, [], { balanceDate: "2026-12-10" });
  assert.throws(() => buildPaymentTimeline([{ ...base, balanceDate: "2026-02-30" }], []));
  assert.throws(() => buildPaymentTimeline([base], [payment("p1", "e1", 1, "2026-02-30")]));
  assert.throws(() => buildPaymentTimeline([base], [payment("p1", "e1", -1, "2026-11-29")]));
  assert.throws(() => buildPaymentTimeline([base], [payment("p1", "e1", 0, "2026-11-29")]));
  assert.throws(() => buildPaymentTimeline([base], [payment("p1", "e1", 1.001, "2026-11-29")]));
  assert.throws(() => buildPaymentTimeline([base], [payment("p1", "other", 1, "2026-11-29")]));
  assert.throws(() => buildPaymentTimeline([base, base], []));
  const row = payment("p1", "e1", 1, "2026-11-29");
  assert.throws(() => buildPaymentTimeline([expense("e1", 100, [row])], [row, row]));
  assert.throws(() => buildPaymentTimeline([base], [row]));
});
