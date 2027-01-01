import assert from "node:assert/strict";
import test from "node:test";
import { derivePaymentDueItems } from "../src/lib/payment-notices.ts";
import { createNotices } from "../src/lib/notifications.ts";

const fixedExpense = (patch = {}) => ({
  id: "expense-1",
  name: "צלם",
  price: 1000,
  meal_price: null,
  requires_deposit: true,
  deposit_percent: 30,
  deposit_date: "2026-11-30",
  balance_date: "2026-12-20",
  ...patch,
});

const venue = fixedExpense({
  id: "venue",
  name: "אולם",
  price: 0,
  meal_price: "100",
  deposit_percent: 20,
  deposit_date: "2026-12-31",
  balance_date: "2027-05-01",
});
const forecast = {
  settings: { attendance_rate: 80, reserve: 5 },
  guestCounts: { status: "ready", data: { groups: 2, invited: 100 } },
};

test("the shared list and reserve set both parts of a per-person expense", () => {
  const today = "2027-01-01";
  const schedule = derivePaymentDueItems([venue], [], today, forecast);
  assert.deepEqual(
    schedule.items.map(({ part, dueAmount, forecastCount }) => [part, dueAmount, forecastCount]),
    [
      ["deposit", 1700, 85],
      ["balance", 6800, 85],
    ],
  );
  assert.equal(schedule.excludedVariableCount, 0);
  const notices = createNotices({ today, payments: schedule.items });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, "תשלום באיחור");
  assert.match(notices[0].detail, /לפי תחזית.*85/);
  const paid = {
    id: "partial",
    expenseId: venue.id,
    amount: 1699.99,
    paymentDate: today,
    paymentType: "מקדמה",
  };
  const tomorrow = { ...paid, id: "last", paymentDate: "2027-01-02", amount: 0.01 };
  const parts = (day) => derivePaymentDueItems([venue], [paid, tomorrow], day, forecast).items;
  assert.equal(parts(today)[0].dueAmount, 0.01);
  assert.equal(createNotices({ today, payments: parts(today) })[0].id, notices[0].id);
  assert.deepEqual(parts(tomorrow.paymentDate), [schedule.items[1]]);
});

test("a missing or invalid forecast suppresses only variable expenses, even with a stale saved price", () => {
  for (const input of [
    { ...forecast, guestCounts: { status: "unavailable", reason: "אין הרשאה" } },
    { ...forecast, guestCounts: { status: "ready", data: { groups: 0, invited: 0 } } },
    { ...forecast, guestCounts: { status: "ready", data: { groups: 2, invited: 1 } } },
    { ...forecast, settings: null },
    { ...forecast, settings: { attendance_rate: 101, reserve: 0 } },
    { ...forecast, settings: { attendance_rate: 75, reserve: -1 } },
  ]) {
    const result = derivePaymentDueItems(
      [{ ...venue, price: 9000 }, fixedExpense()],
      [],
      "2027-01-01",
      input,
    );
    assert.equal(result.excludedVariableCount, 1);
    assert.deepEqual(
      result.items.map((item) => item.id),
      ["expense-1", "expense-1"],
    );
    assert.ok(result.items.every((item) => item.forecastCount === undefined));
  }
});

test("price per guest uses exact rounding and invalid meal prices never fall back to price", () => {
  const result = derivePaymentDueItems(
    [
      { ...venue, price: 999, meal_price: "8.05", requires_deposit: false },
      { ...venue, id: "zero", price: 999, meal_price: 0 },
      { ...venue, id: "bad", price: 999, meal_price: 0.005 },
    ],
    [],
    "2027-01-01",
    {
      settings: { attendance_rate: 57, reserve: 0 },
      guestCounts: { status: "ready", data: { groups: 1, invited: 150 } },
    },
  );
  assert.equal(result.invalidExpenseCount, 1);
  assert.equal(result.excludedVariableCount, 0);
  assert.deepEqual(
    result.items.map((item) => item.dueAmount),
    [692.3],
  );
});

test("recorded deposit reduces the next due amount and creates a near-term notice", () => {
  const payment = {
    id: "paid-1",
    expenseId: "expense-1",
    amount: 100,
    paymentDate: "2026-11-20",
    paymentType: "מקדמה",
    paymentMethod: "מזומן",
    note: null,
  };
  const { obligations, forecastCount, ...result } = derivePaymentDueItems(
    [fixedExpense()],
    [payment],
    "2026-11-27",
  );
  assert.equal(forecastCount, undefined);
  assert.equal(obligations.length, 1);
  assert.equal(obligations[0].finance.remaining, 900);
  assert.equal(obligations[0].finance.depositPaid, 100);
  assert.deepEqual(result, {
    items: [
      { id: "expense-1", name: "צלם", part: "deposit", dueDate: "2026-11-30", dueAmount: 200 },
      { id: "expense-1", name: "צלם", part: "balance", dueDate: "2026-12-20", dueAmount: 700 },
    ],
    excludedVariableCount: 0,
    invalidExpenseCount: 0,
  });
  const notice = createNotices({ today: "2026-11-27", payments: result.items });
  assert.equal(notice.length, 1);
  assert.equal(notice[0].category, "payment");
  assert.equal(notice[0].title, "תשלום קרוב");
  assert.equal(notice[0].path, "/dashboard");
});

test("the last agora of a rounded deposit stays overdue until paid", () => {
  const expenses = [fixedExpense({ price: "1001.35" })];
  const today = "2026-12-01";
  const payment = {
    id: "paid-1",
    expenseId: "expense-1",
    amount: 300.4,
    paymentDate: "2026-11-20",
    paymentType: "מקדמה",
  };
  const { items } = derivePaymentDueItems(expenses, [payment], today);
  assert.deepEqual(items, [
    { id: "expense-1", name: "צלם", part: "deposit", dueDate: "2026-11-30", dueAmount: 0.01 },
    { id: "expense-1", name: "צלם", part: "balance", dueDate: "2026-12-20", dueAmount: 700.94 },
  ]);
  const notices = createNotices({ today, payments: items });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, "תשלום באיחור");

  const paid = derivePaymentDueItems(
    expenses,
    [payment, { ...payment, id: "paid-2", amount: 0.01 }],
    today,
  );
  assert.deepEqual(paid.items, [items[1]]);
  assert.deepEqual(createNotices({ today, payments: paid.items }), []);
});

test("fully paid, undated, variable-price and invalid expenses do not create false alerts", () => {
  const paid = [
    {
      id: "deposit",
      expenseId: "expense-1",
      amount: 300,
      paymentDate: "2026-11-20",
      paymentType: "מקדמה",
      paymentMethod: "מזומן",
      note: null,
    },
    {
      id: "balance",
      expenseId: "expense-1",
      amount: 700,
      paymentDate: "2026-11-21",
      paymentType: "יתרה",
      paymentMethod: "מזומן",
      note: null,
    },
  ];
  const result = derivePaymentDueItems(
    [
      fixedExpense(),
      fixedExpense({ id: "variable", meal_price: 200 }),
      fixedExpense({ id: "invalid", price: -1 }),
      fixedExpense({ id: "undated", deposit_date: null, balance_date: null }),
    ],
    paid,
    "2026-11-27",
  );
  assert.deepEqual(result.items, []);
  assert.equal(result.excludedVariableCount, 1);
  assert.equal(result.invalidExpenseCount, 1);
});

test("overdue fixed expense creates an urgent notice and invalid payment data fails closed", () => {
  const result = derivePaymentDueItems(
    [fixedExpense({ deposit_date: "2026-11-26" })],
    [],
    "2026-11-27",
  );
  const notices = createNotices({ today: "2026-11-27", payments: result.items });
  assert.equal(notices[0].title, "תשלום באיחור");
  assert.equal(notices[0].severity, "urgent");
  assert.throws(() =>
    derivePaymentDueItems(
      [fixedExpense()],
      [
        {
          id: "bad",
          expenseId: "expense-1",
          amount: -1,
          paymentDate: "2026-11-20",
          paymentType: "מקדמה",
          paymentMethod: "מזומן",
          note: null,
        },
      ],
      "2026-11-27",
    ),
  );
});

test("earlier overdue balance is not hidden by a later unpaid deposit", () => {
  const expense = fixedExpense({
    deposit_date: "2026-12-20",
    balance_date: "2026-11-28",
  });
  const result = derivePaymentDueItems([expense], [], "2026-11-29");
  assert.deepEqual(result.items, [
    { id: "expense-1", name: "צלם", part: "balance", dueDate: "2026-11-28", dueAmount: 700 },
    { id: "expense-1", name: "צלם", part: "deposit", dueDate: "2026-12-20", dueAmount: 300 },
  ]);
  const notices = createNotices({ today: "2026-11-29", payments: result.items });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, "תשלום באיחור");
  assert.equal(notices[0].severity, "urgent");

  const ordinary = derivePaymentDueItems([fixedExpense()], [], "2026-11-29");
  assert.deepEqual(ordinary.items, [
    { id: "expense-1", name: "צלם", part: "deposit", dueDate: "2026-11-30", dueAmount: 300 },
    { id: "expense-1", name: "צלם", part: "balance", dueDate: "2026-12-20", dueAmount: 700 },
  ]);
});

test("both open parts create distinct notices even when due on the same day", () => {
  const result = derivePaymentDueItems(
    [fixedExpense({ deposit_date: "2026-11-30", balance_date: "2026-11-30" })],
    [],
    "2026-11-27",
  );
  assert.deepEqual(
    result.items.map((item) => [item.part, item.dueAmount]).sort((a, b) => a[1] - b[1]),
    [
      ["deposit", 300],
      ["balance", 700],
    ],
  );
  const notices = createNotices({ today: "2026-11-27", payments: result.items });
  assert.equal(notices.length, 2);
  assert.equal(new Set(notices.map((item) => item.id)).size, 2);
  assert.ok(notices.some((item) => item.detail.includes("מקדמה")));
  assert.ok(notices.some((item) => item.detail.includes("יתרה")));
});
