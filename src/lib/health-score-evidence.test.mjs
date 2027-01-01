import assert from "node:assert/strict";
import test from "node:test";
import { buildHealthScoreEvidence } from "./health-score-evidence.ts";
import { loadCompleteFinanceRows } from "./finance-pagination.ts";
import { summarizeVendorReadiness } from "./dashboard-overview.ts";

const ready = (data) => ({ status: "ready", data });
const missing = (reason = "אין הרשאה") => ({ status: "unavailable", reason });
const expense = {
  id: "expense-1",
  name: "אולם",
  price: 1000,
  meal_price: null,
  requires_deposit: false,
  deposit_percent: 30,
  deposit_date: null,
  balance_date: "2026-11-28",
};

test("uses persisted RSVP and payment signals without treating vendor alternatives as required", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: ready({ groups: 10, respondedGroups: 7 }),
    vendors: ready({ total: 5, booked: 3, cancelled: 1 }),
    payments: ready({ expenses: [expense], payments: [] }),
  });
  assert.equal(view.result.score, null);
  assert.equal(view.result.coverage.availableAreas, 2);
  assert.equal(view.result.coverage.weightedPercent, 30);
  assert.ok(view.result.areas.rsvp.score < 100);
  assert.equal(view.result.areas.vendors, null);
  assert.match(view.details.vendors.missingReason, /אין סימון ספקים נדרשים/);
  assert.ok(view.result.areas.payments.score < 100);
  assert.match(view.details.rsvp.summary, /7 מתוך 10/);
  assert.match(view.details.payments.summary, /1 באיחור/);
  assert.equal(view.result.areas.tasks, null);
});

test("only explicitly required vendors affect readiness, including cancellations", () => {
  const row = (id, status, is_required) => ({ id, event_id: "event", status, is_required });
  const rows = [row("a", "booked", true), row("b", "cancelled", true), row("c", "booked", false)];
  const view = (data, daysUntilWedding = 5) =>
    buildHealthScoreEvidence({
      daysUntilWedding,
      today: "2026-11-29",
      rsvp: missing(),
      payments: missing(),
      vendors: ready(data),
    });
  const data = summarizeVendorReadiness("event", rows);
  assert.deepEqual(data, {
    total: 3,
    booked: 2,
    cancelled: 1,
    inProgress: 0,
    requiredCount: 2,
    confirmedCount: 1,
  });
  const near = view(data);
  assert.equal(near.result.areas.vendors.score, 50);
  assert.equal(near.result.coverage.weightedPercent, 15);
  assert.match(near.details.vendors.summary, /1 מתוך 2/);
  assert.equal(view(data, 180).result.areas.vendors.score, 80);
  assert.equal(view(data, null).result.areas.vendors, null);
  assert.equal(view({ ...data, confirmedCount: 3 }).result.areas.vendors, null);
  const noRequired = view(summarizeVendorReadiness("event", [rows[2]]));
  assert.equal(noRequired.result.areas.vendors, null);
  assert.match(noRequired.details.vendors.missingReason, /אין סימון ספקים נדרשים/);
  assert.throws(() => summarizeVendorReadiness("event", [rows[0], rows[0]]));
  assert.throws(() => summarizeVendorReadiness("elsewhere", rows));
  assert.throws(() => summarizeVendorReadiness("event", [row("missing", "booked", null)]));
});

test("linked contracts for booked vendors determine document readiness at the wedding's urgency", () => {
  const view = (documents, daysUntilWedding = 3) =>
    buildHealthScoreEvidence({
      daysUntilWedding,
      today: "2026-11-29",
      rsvp: missing(),
      vendors: missing(),
      payments: missing(),
      documents,
    });
  const partial = ready({ requiredCount: 2, completeCount: 1, missingCount: 1, noticeKey: "x" });
  const near = view(partial);
  assert.equal(near.result.coverage.weightedPercent, 8);
  assert.equal(near.result.areas.documents.score, 50);
  assert.match(near.details.documents.summary, /1 מתוך 2/);
  assert.match(near.details.documents.summary, /ספקים שנסגרו/);
  assert.match(near.details.documents.summary, /חוזה/);
  assert.ok(near.result.recommendedActions.includes("COMPLETE_DOCUMENTS"));
  assert.equal(view(partial, 100).result.areas.documents.score, 85);
  const complete = view(
    ready({ requiredCount: 2, completeCount: 2, missingCount: 0, noticeKey: null }),
  );
  assert.equal(complete.result.areas.documents.score, 100);
  assert.ok(!complete.result.recommendedActions.includes("COMPLETE_DOCUMENTS"));

  const unknown = [
    [view(missing()), /אין הרשאה/],
    [view(missing("שגיאת טעינה")), /שגיאת טעינה/],
    [
      view(ready({ requiredCount: 0, completeCount: 0, missingCount: 0, noticeKey: null })),
      /אין ספקים שנסגרו/,
    ],
    [view(ready({ requiredCount: 1, completeCount: 2, missingCount: 0, noticeKey: null })), /תקינ/],
    [view(partial, null), /תאריך חתונה/],
  ];
  for (const [result, reason] of unknown) {
    assert.equal(result.result.areas.documents, null);
    assert.equal(result.result.coverage.weightedPercent, 0);
    assert.match(result.details.documents.missingReason, reason);
  }
});

test("two due parts from one expense count as one payment health obligation", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing(),
    payments: ready({
      expenses: [
        {
          ...expense,
          requires_deposit: true,
          deposit_percent: 30,
          deposit_date: "2026-11-28",
          balance_date: "2026-12-01",
        },
      ],
      payments: [],
    }),
  });
  assert.match(view.details.payments.summary, /1 הוצאות עם יתרה מתוזמנת · 1 באיחור/);
  assert.equal(view.result.areas.payments.score, 30);
});

test("adding an alternative vendor does not reduce readiness", () => {
  const base = {
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    payments: missing(),
  };
  const booked = buildHealthScoreEvidence({
    ...base,
    vendors: ready({ total: 1, booked: 1, cancelled: 0 }),
  });
  const withAlternative = buildHealthScoreEvidence({
    ...base,
    vendors: ready({ total: 2, booked: 1, cancelled: 0 }),
  });
  assert.equal(booked.result.areas.vendors, null);
  assert.equal(withAlternative.result.areas.vendors, null);
  assert.equal(
    booked.result.coverage.weightedPercent,
    withAlternative.result.coverage.weightedPercent,
  );
  assert.match(withAlternative.details.vendors.missingReason, /1 מתוך 2/);
});

test("permissions and source failures do not become a healthy zero", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing("טעינה נכשלה"),
    payments: missing(),
  });
  assert.equal(view.result.score, null);
  assert.equal(view.result.coverage.availableAreas, 0);
  assert.equal(view.details.rsvp.missingReason, "אין הרשאה");
  assert.equal(view.details.vendors.missingReason, "טעינה נכשלה");
});

test("missing date and empty collections cannot claim preparedness", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: null,
    today: "2026-11-29",
    rsvp: ready({ groups: 2, respondedGroups: 2 }),
    vendors: ready({ total: 0, booked: 0, cancelled: 0 }),
    payments: ready({ expenses: [], payments: [] }),
  });
  assert.equal(view.result.areas.rsvp, null);
  assert.equal(view.result.areas.vendors, null);
  assert.equal(view.result.areas.payments, null);
  assert.match(view.details.rsvp.missingReason, /תאריך חתונה/);
});

test("verified meal forecast scores the same payment schedule with or without an event target", () => {
  const expenses = [
    {
      ...expense,
      price: 0,
      meal_price: 100,
      requires_deposit: true,
      deposit_percent: 20,
      deposit_date: "2026-11-26",
    },
  ];
  const settings = { attendance_rate: 80, reserve: 5 };
  const base = {
    daysUntilWedding: null,
    today: "2026-11-27",
    vendors: missing(),
    rsvp: missing(),
    payments: ready({ expenses, payments: [] }),
    guestCounts: ready({ groups: 2, invited: 100 }),
  };
  for (const planAmount of [null, 0, 8400]) {
    const view = buildHealthScoreEvidence({
      ...base,
      budget: ready({ planAmount, settings, expenses }),
    });
    assert.equal(view.result.areas.payments.score, 30);
    assert.match(view.details.payments.summary, /1 באיחור.*לפי תחזית.*85/);
    if (planAmount) assert.match(view.details.budget.summary, /8,500/);
    else assert.equal(view.result.areas.budget, null);
  }
  const amount = (value) =>
    buildHealthScoreEvidence({
      ...base,
      budget: ready({ planAmount: null, settings, expenses: [] }),
      payments: ready({
        expenses,
        payments: [
          {
            id: "p",
            expenseId: expense.id,
            paymentType: "מקדמה",
            amount: value,
            paymentDate: base.today,
          },
        ],
      }),
    });
  assert.equal(amount(1699.99).result.areas.payments.score, 30);
  assert.equal(amount(1700).result.areas.payments.score, 100);
  assert.match(amount(8500.01).details.payments.missingReason, /ביתר/);
  const restricted = buildHealthScoreEvidence({
    ...base,
    budget: ready({ planAmount: 9000, settings, expenses }),
    guestCounts: missing(),
  });
  assert.equal(restricted.result.areas.payments, null);
  assert.equal(restricted.result.areas.budget, null);
});

test("unverified variable expenses and undated unpaid expenses make payment area unknown", () => {
  const base = {
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing(),
  };
  const variable = buildHealthScoreEvidence({
    ...base,
    payments: ready({ expenses: [{ ...expense, meal_price: 300 }], payments: [] }),
  });
  assert.equal(variable.result.areas.payments, null);
  const undated = buildHealthScoreEvidence({
    ...base,
    payments: ready({ expenses: [{ ...expense, balance_date: null }], payments: [] }),
  });
  assert.equal(undated.result.areas.payments, null);
  assert.match(undated.details.payments.missingReason, /מועדי תשלום/);
});

test("fully paid fixed expense is verified as no overdue obligations", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing(),
    payments: ready({
      expenses: [expense],
      payments: [
        {
          id: "payment-1",
          expenseId: expense.id,
          amount: 1000,
          paymentDate: "2026-11-27",
          paymentType: "יתרה",
          paymentMethod: "מזומן",
          note: null,
        },
      ],
    }),
  });
  assert.equal(view.result.areas.payments.score, 100);
  assert.match(view.details.payments.summary, /0 באיחור/);
});

test("overpayment and zero-value placeholders do not count as healthy payment evidence", () => {
  const base = {
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing(),
  };
  const overpaid = buildHealthScoreEvidence({
    ...base,
    payments: ready({
      expenses: [expense],
      payments: [
        {
          id: "payment-2",
          expenseId: expense.id,
          amount: 1200,
          paymentDate: "2026-11-27",
          paymentType: "יתרה",
          paymentMethod: "מזומן",
          note: null,
        },
      ],
    }),
  });
  assert.equal(overpaid.result.areas.payments, null);
  assert.match(overpaid.details.payments.missingReason, /ביתר/);
  const placeholder = buildHealthScoreEvidence({
    ...base,
    payments: ready({ expenses: [{ ...expense, price: 0 }], payments: [] }),
  });
  assert.equal(placeholder.result.areas.payments, null);
  const mixed = buildHealthScoreEvidence({
    ...base,
    payments: ready({
      expenses: [expense, { ...expense, id: "unfinished", price: 0 }],
      payments: [
        {
          id: "payment-3",
          expenseId: expense.id,
          amount: 1000,
          paymentDate: "2026-11-27",
          paymentType: "יתרה",
          paymentMethod: "מזומן",
          note: null,
        },
      ],
    }),
  });
  assert.equal(mixed.result.areas.payments, null);
});

test("one agora overpayment makes payment evidence unknown", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing(),
    payments: ready({
      expenses: [{ ...expense, price: 100 }],
      payments: [
        {
          id: "payment-one-agora-over",
          expenseId: expense.id,
          amount: 100.01,
          paymentDate: "2026-11-27",
          paymentType: "יתרה",
          paymentMethod: "מזומן",
          note: null,
        },
      ],
    }),
  });
  assert.equal(view.result.areas.payments, null);
  assert.match(view.details.payments.missingReason, /ביתר/);
});

test("one open agora requires a due date and counts when scheduled", () => {
  const payment = {
    id: "payment-one-agora-open",
    expenseId: expense.id,
    amount: 99.99,
    paymentDate: "2026-11-27",
    paymentType: "יתרה",
    paymentMethod: "מזומן",
    note: null,
  };
  const base = {
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing(),
  };
  const undated = buildHealthScoreEvidence({
    ...base,
    payments: ready({
      expenses: [{ ...expense, price: 100, balance_date: null }],
      payments: [payment],
    }),
  });
  assert.equal(undated.result.areas.payments, null);
  assert.match(undated.details.payments.missingReason, /מועדי תשלום/);

  const scheduled = buildHealthScoreEvidence({
    ...base,
    payments: ready({ expenses: [{ ...expense, price: 100 }], payments: [payment] }),
  });
  assert.equal(scheduled.result.areas.payments.score, 30);
  assert.match(scheduled.details.payments.summary, /1 באיחור/);
});

test("fractional-agora payment cannot become health evidence", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing(),
    payments: ready({
      expenses: [{ ...expense, price: 100 }],
      payments: [
        {
          id: "payment-fractional-agora",
          expenseId: expense.id,
          amount: 99.999,
          paymentDate: "2026-11-27",
          paymentType: "יתרה",
          paymentMethod: "מזומן",
          note: null,
        },
      ],
    }),
  });
  assert.equal(view.result.areas.payments, null);
  assert.match(view.details.payments.missingReason, /סכומי תשלום/);
});

test("saved tasks contribute only when a complete dated task list supports overdue status", () => {
  const base = {
    daysUntilWedding: 5,
    today: "2026-11-29",
    rsvp: missing(),
    vendors: missing(),
    payments: missing(),
  };
  const empty = buildHealthScoreEvidence({ ...base, tasks: ready([]) });
  assert.equal(empty.result.areas.tasks, null);
  assert.equal(empty.result.coverage.weightedPercent, 0);
  assert.match(empty.details.tasks.missingReason, /אין משימות שמורות/);

  const dated = buildHealthScoreEvidence({
    ...base,
    tasks: ready([
      { id: "a", status: "in_progress", due_date: "2026-11-28" },
      { id: "b", status: "done", due_date: null },
    ]),
  });
  assert.equal(dated.result.coverage.weightedPercent, 15);
  assert.ok(dated.result.areas.tasks.score < 100);
  assert.match(dated.details.tasks.summary, /משימות פתוחות: 1 · באיחור: 1/);

  const undated = buildHealthScoreEvidence({
    ...base,
    tasks: ready([{ id: "a", status: "todo", due_date: null }]),
  });
  assert.equal(undated.result.areas.tasks, null);
  assert.match(undated.details.tasks.missingReason, /ללא תאריך יעד/);
  const duplicate = buildHealthScoreEvidence({
    ...base,
    tasks: ready([
      { id: "a", status: "done", due_date: null },
      { id: "a", status: "done", due_date: null },
    ]),
  });
  assert.equal(duplicate.result.areas.tasks, null);
});

test("saved seating scores the confirmed people still missing seats with wedding-date urgency", () => {
  const overview = {
    invited: 18,
    seated: 12,
    unseated: 6,
    confirmed: 10,
    confirmedUnseated: 3,
    conflictsKey: null,
  };
  const view = (data, daysUntilWedding = 2) =>
    buildHealthScoreEvidence({
      daysUntilWedding,
      today: "2026-11-29",
      rsvp: missing(),
      vendors: missing(),
      payments: missing(),
      seating: ready(data),
    });
  const near = view(overview);
  assert.equal(near.result.areas.seating.score, 70);
  assert.equal(near.result.coverage.weightedPercent, 12);
  assert.match(near.details.seating.summary, /7 מתוך 10/);
  assert.ok(view(overview, 365).result.areas.seating.score > near.result.areas.seating.score);
  assert.equal(view({ ...overview, confirmedUnseated: 0 }).result.areas.seating.score, 100);
  for (const [evidence, reason] of [
    [view(null), /אין סקיצת הושבה פעילה/],
    [view({ ...overview, confirmed: null, confirmedUnseated: null }), /הרשאת/],
    [view({ ...overview, confirmed: 0, confirmedUnseated: 0 }), /טרם התקבלו/],
    [view({ ...overview, confirmedUnseated: 11 }), /עקביים/],
    [view({ ...overview, confirmedUnseated: 0, conflictsKey: "over" }), /חריגות/],
    [view(overview, null), /תאריך/],
  ]) {
    assert.equal(evidence.result.areas.seating, null);
    assert.equal(evidence.result.coverage.weightedPercent, 0);
    assert.match(evidence.details.seating.missingReason, reason);
  }
});

test("saved fixed expenses can score against a positive event plan without guest access", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: 30,
    today: "2026-12-06",
    rsvp: missing(),
    vendors: missing(),
    payments: missing(),
    budget: ready({
      planAmount: 1000,
      expenses: [{ id: "fixed", price: 1200, meal_price: null }],
      settings: null,
    }),
    guestCounts: missing("אין הרשאה למוזמנים"),
  });
  assert.equal(view.result.areas.budget.score, 60);
  assert.equal(view.result.coverage.weightedPercent, 20);
  assert.match(view.details.budget.summary, /1,000.*1,200/);
  assert.doesNotMatch(view.details.budget.summary, /רשימת המוזמנים/);
});

test("meal expenses use complete invitation group sizes plus saved attendance and reserve", () => {
  const view = buildHealthScoreEvidence({
    daysUntilWedding: 30,
    today: "2026-12-06",
    rsvp: missing(),
    vendors: missing(),
    payments: missing(),
    budget: ready({
      planAmount: 1000,
      expenses: [
        { id: "fixed", price: 200, meal_price: null },
        { id: "meal", price: 9999, meal_price: 100 },
      ],
      settings: { attendance_rate: 80, reserve: 2 },
    }),
    guestCounts: ready({ groups: 2, invited: 10 }),
  });
  assert.equal(view.result.areas.budget.score, 60);
  assert.match(view.details.budget.summary, /1,200/);
  assert.match(view.details.budget.summary, /רשימת המוזמנים \(10\)/);
});

test("missing meal guest source, empty costs, zero plan and pagination failure never claim budget coverage", () => {
  const base = {
    daysUntilWedding: 30,
    today: "2026-12-06",
    rsvp: missing(),
    vendors: missing(),
    payments: missing(),
  };
  const meal = {
    planAmount: 1000,
    expenses: [{ id: "meal", price: 0, meal_price: 100 }],
    settings: { attendance_rate: 80, reserve: 2 },
  };
  for (const view of [
    buildHealthScoreEvidence({
      ...base,
      budget: ready(meal),
      guestCounts: missing("אין הרשאה למוזמנים"),
    }),
    buildHealthScoreEvidence({
      ...base,
      budget: ready(meal),
      guestCounts: ready({ groups: 0, invited: 0 }),
    }),
    buildHealthScoreEvidence({
      ...base,
      budget: ready({ planAmount: 1000, expenses: [], settings: null }),
      guestCounts: missing(),
    }),
    buildHealthScoreEvidence({
      ...base,
      budget: ready({
        planAmount: 1000,
        expenses: [{ id: "zero", price: 0, meal_price: null }],
        settings: null,
      }),
      guestCounts: missing(),
    }),
    buildHealthScoreEvidence({
      ...base,
      budget: ready({ planAmount: 0, expenses: [], settings: null }),
      guestCounts: missing(),
    }),
    buildHealthScoreEvidence({
      ...base,
      budget: missing("דפדוף ההוצאות נכשל"),
      guestCounts: missing(),
    }),
  ]) {
    assert.equal(view.result.areas.budget, null);
    assert.equal(view.result.coverage.weightedPercent, 0);
    assert.ok(view.details.budget.missingReason);
  }
});

test("budget expense pagination rejects a truncated exact-count result", async () => {
  await assert.rejects(
    loadCompleteFinanceRows(
      async (from) => ({
        data: from === 0 ? [{ id: "first", price: 100, meal_price: null }] : [],
        count: 2,
        error: null,
      }),
      1,
    ),
    /changed/,
  );
});
