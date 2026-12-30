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
  const result = derivePaymentDueItems([fixedExpense()], [payment], "2026-11-27");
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
