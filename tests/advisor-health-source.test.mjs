import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { loadAdvisorHealth } from "../supabase/functions/_shared/advisor-health.ts";
import { calculateHealthScore } from "../src/lib/health-score.ts";

// Exercise the real query builder with an in-memory PostgREST response.
function fixture(sources, access = {}) {
  const calls = [];
  const client = createClient("https://offline.invalid", "offline", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      async fetch(input, init) {
        const { pathname, searchParams } = new URL(input);
        const source = pathname.split("/").at(-1);
        const headers = new Headers(init.headers);
        const offset = Number(searchParams.get("offset"));
        const rows = sources[source];
        calls.push({
          source,
          offset,
          select: searchParams.get("select"),
          event: init.body
            ? JSON.parse(init.body)._event_id
            : (searchParams.get("event_id") ?? searchParams.get("expenses.event_id")),
        });
        if (!rows) return Response.json({ message: "private-diagnostic" }, { status: 403 });
        const body = rows.slice(offset, offset + 1);
        const exact = headers.get("prefer")?.includes("count=exact");
        const single = headers.get("accept")?.includes("vnd.pgrst.object");
        return Response.json(single ? body[0] : body, {
          headers: exact ? { "content-range": "*/" + rows.length } : {},
        });
      },
    },
  });
  const scope = {
    client,
    eventId: "workspace",
    today: "2027-03-01",
    weddingDate: "2027-03-05",
    can: () => true,
    canViewPayments: true,
    ...access,
  };
  return { calls, load: () => loadAdvisorHealth(scope) };
}

test("health uses paged authorized projections and returns dashboard aggregates only", async () => {
  const event_id = "workspace";
  const { calls, load } = fixture({
    event_budget_plans: [{ amount: 100 }],
    expenses: [
      {
        id: "expense",
        price: 110,
        meal_price: null,
        requires_deposit: false,
        deposit_percent: 0,
        deposit_date: null,
        balance_date: "2027-02-28",
      },
    ],
    expense_payments: [
      {
        id: "payment",
        expense_id: "expense",
        amount: 90,
        payment_date: "2027-02-28",
        payment_type: "מקדמה",
      },
    ],
    list_workspace_rsvps: [
      { guest_id: "a", group_size: 2, confirmed_count: 2, status: "confirmed" },
      { guest_id: "b", group_size: 4, confirmed_count: null, status: "not_sent" },
    ],
    list_workspace_guests: [
      { id: "a", group_size: 2 },
      { id: "b", group_size: 4 },
    ],
    list_workspace_tasks: [{ id: "task", event_id, status: "todo", due_date: "2027-02-01" }],
    vendors: [{ id: "vendor", event_id, status: "booked", is_required: true }],
    list_event_documents: [
      { id: "contract", event_id, vendor_id: "vendor", category: "contract", state: "ready" },
    ],
    list_seating_layouts: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        event_id,
        is_active: true,
        updated_at: "2027-02-01",
        version: 1,
        hall: { widthMeters: 10, lengthMeters: 10, shape: "rectangle", unit: "m" },
        objects: [],
        assignments: [],
        tables: [
          {
            id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            number: 1,
            capacity: 8,
            name: "private-label",
            notes: "private-note",
            shape: "round",
            x: 250,
            y: 250,
            rotation: 0,
            locked: false,
          },
        ],
      },
    ],
  });
  assert.deepEqual(
    await load(),
    calculateHealthScore({
      daysUntilWedding: 4,
      budget: { plannedAmount: 100, projectedAmount: 110 },
      payments: { dueCount: 1, overdueCount: 1 },
      tasks: { openCount: 1, overdueCount: 1 },
      rsvp: { invitedCount: 2, respondedCount: 1 },
      vendors: { requiredCount: 1, confirmedCount: 1 },
      documents: { requiredCount: 1, completeCount: 1 },
      seating: { guestCount: 2, seatedCount: 0 },
    }),
  );
  for (const { event, select } of calls) {
    assert.ok(event === "workspace" || event === "eq.workspace");
    assert.doesNotMatch(select, /\*|name|phone|email|note|title|path|background|gift/);
  }
  assert.deepEqual(
    calls.filter((call) => call.source === "list_workspace_rsvps").map((call) => call.offset),
    [0, 1],
  );
});

test("no access means no reads, and Trial budget reads exclude payment metadata", async () => {
  const denied = fixture({}, { can: () => false });
  assert.equal((await denied.load()).coverage.availableAreas, 0);
  assert.deepEqual(denied.calls, []);
  const { calls, load } = fixture(
    {
      event_budget_plans: [{ amount: 100 }],
      expenses: [{ id: "e", price: 120, meal_price: null }],
    },
    { canViewPayments: false, weddingDate: null, can: (cap) => cap !== "tasks_view" },
  );
  assert.deepEqual(
    await load(),
    calculateHealthScore({ budget: { plannedAmount: 100, projectedAmount: 120 } }),
  );
  assert.deepEqual(
    calls.map((call) => call.select),
    ["amount", "id,price,meal_price"],
  );
});

test("bad pages and denied sources stay unknown without suppressing unrelated scores", async () => {
  const { load, calls } = fixture({
    vendors: [{ id: "v", event_id: "workspace", status: "booked", is_required: true }],
    list_workspace_rsvps: Array(2).fill({
      guest_id: "a",
      group_size: 2,
      confirmed_count: 2,
      status: "confirmed",
    }),
    list_workspace_tasks: [{ id: "t", event_id: "other", status: "done", due_date: null }],
  });
  assert.deepEqual(
    await load(),
    calculateHealthScore({
      daysUntilWedding: 4,
      vendors: { requiredCount: 1, confirmedCount: 1 },
    }),
  );
  assert.ok(!calls.some((call) => call.source === "list_seating_layouts"));
});

test("per-person budget needs an authorized guest count even without a wedding date", async () => {
  const sources = {
    event_budget_plans: [{ amount: 300 }],
    expenses: [{ id: "e", price: 0, meal_price: 100 }],
    guest_settings: [{ attendance_rate: 100, reserve: 0 }],
    list_workspace_guests: [{ id: "g", group_size: 4 }],
  };
  const access = { weddingDate: null, canViewPayments: false };
  const limited = fixture(sources, {
    ...access,
    can: (cap) => cap === "expenses_view" || cap === "budget_view",
  });
  assert.equal((await limited.load()).areas.budget, null);
  assert.deepEqual(
    limited.calls.map((call) => call.source),
    ["event_budget_plans", "expenses"],
  );
  const allowed = fixture(sources, access);
  assert.deepEqual(
    await allowed.load(),
    calculateHealthScore({
      budget: { plannedAmount: 300, projectedAmount: 400 },
    }),
  );
});

// 100 invited, 80% attendance and 5 reserve places at ₪100. A 20% deposit is ₪1,700.
function mealSources(paid) {
  return {
    event_budget_plans: [],
    expenses: [
      {
        id: "venue",
        price: 0,
        meal_price: 100,
        requires_deposit: true,
        deposit_percent: 20,
        deposit_date: "2027-02-28",
        balance_date: "2027-05-01",
      },
    ],
    expense_payments: [
      {
        id: "deposit",
        expense_id: "venue",
        amount: paid,
        payment_date: "2027-02-25",
        payment_type: "מקדמה",
      },
    ],
    guest_settings: [{ attendance_rate: 80, reserve: 5 }],
    list_workspace_guests: [
      { id: "a", group_size: 40 },
      { id: "b", group_size: 60 },
    ],
  };
}

test("a per-person deposit is scored from both guest pages without a target or date", async () => {
  for (const [paid, overdueCount] of [
    [1699.99, 1],
    [1700, 0],
  ]) {
    const { load, calls } = fixture(mealSources(paid), { weddingDate: null });
    const result = await load();
    assert.deepEqual(
      calls.filter((c) => c.source === "list_workspace_guests").map((c) => c.offset),
      [0, 1],
    );
    for (const { event, select } of calls) {
      assert.ok(event === "workspace" || event === "eq.workspace");
      assert.doesNotMatch(select, /\*|name|phone|email|note|gift|arrived|total_invited/);
    }
    assert.deepEqual(result, calculateHealthScore({ payments: { dueCount: 1, overdueCount } }));
  }
});

test("a budget target and the payment score share one saved meal forecast", async () => {
  for (const amount of [0, 8000]) {
    const { load, calls } = fixture({
      ...mealSources(1699.99),
      event_budget_plans: [{ amount }],
    });
    assert.deepEqual(
      await load(),
      calculateHealthScore({
        daysUntilWedding: 4,
        budget: amount ? { plannedAmount: amount, projectedAmount: 8500 } : null,
        payments: { dueCount: 1, overdueCount: 1 },
      }),
    );
    for (const source of ["expenses", "guest_settings", "expense_payments"]) {
      assert.equal(calls.filter((c) => c.source === source).length, 1);
    }
  }
});

test("a fixed deposit still scores without access to guest data or a budget target", async () => {
  const data = mealSources(1699.99);
  data.expenses[0] = { ...data.expenses[0], price: 8500, meal_price: null };
  const { load, calls } = fixture(data, {
    weddingDate: null,
    can: (cap) => cap === "expenses_view" || cap === "payments_view",
  });
  assert.deepEqual(
    await load(),
    calculateHealthScore({ payments: { dueCount: 1, overdueCount: 1 } }),
  );
  assert.deepEqual(
    calls.map((c) => c.source),
    ["expenses", "expense_payments"],
  );
});

test("unavailable or unauthorized meal data cannot become a payment score", async () => {
  for (const denied of ["budget_view", "guests_view", "expenses_view", "payments_view", "trial"]) {
    const { load, calls } = fixture(mealSources(1700), {
      weddingDate: null,
      can: (cap) => cap !== denied,
      canViewPayments: denied !== "trial",
    });
    assert.equal((await load()).areas.payments, null);
    assert.ok(
      !calls.some((c) =>
        ["guest_settings", "list_workspace_guests", "expense_payments"].includes(c.source),
      ),
    );
  }
  for (const source of [
    "event_budget_plans",
    "guest_settings",
    "list_workspace_guests",
    "expense_payments",
  ]) {
    const { load } = fixture({ ...mealSources(1700), [source]: undefined }, { weddingDate: null });
    assert.equal((await load()).areas.payments, null);
  }
});
