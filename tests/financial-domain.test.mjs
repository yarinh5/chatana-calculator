import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFinancialSnapshot } from "../src/lib/financial-domain.ts";

test("separates plan, commitment, paid, remaining and variance at every level", () => {
  const snapshot = buildFinancialSnapshot([
    {
      id: "a",
      category: "venue",
      vendorId: "v1",
      plannedCost: 120,
      committedCost: 100,
      payments: [20.1, 30.2],
    },
    {
      id: "b",
      category: "venue",
      vendorId: "v1",
      plannedCost: 80,
      committedCost: 90,
      payments: [],
    },
  ]);
  assert.deepEqual(snapshot.event, {
    planned: 200,
    committed: 190,
    paid: 50.3,
    remaining: 139.7,
    overpaid: 0,
    variance: 10,
  });
  assert.deepEqual(snapshot.categories.get("venue"), snapshot.event);
  assert.deepEqual(snapshot.vendors.get("v1"), snapshot.event);
  assert.equal(snapshot.expenses.get("a").remaining, 49.7);
});

test("does not turn unavailable payments or plans into zero", () => {
  const snapshot = buildFinancialSnapshot(
    [
      {
        id: "a",
        category: "venue",
        vendorId: null,
        plannedCost: null,
        committedCost: 100,
        payments: null,
      },
    ],
    150,
  );
  assert.equal(snapshot.event.planned, 150);
  assert.equal(snapshot.event.paid, null);
  assert.equal(snapshot.event.remaining, null);
  assert.equal(snapshot.expenses.get("a").planned, null);
  assert.equal(snapshot.categories.get("venue").variance, null);
});

test("empty event has no implied plan, while overpayment is separate from remaining", () => {
  assert.deepEqual(buildFinancialSnapshot([]).event, {
    planned: null,
    committed: 0,
    paid: 0,
    remaining: 0,
    overpaid: 0,
    variance: null,
  });
  assert.equal(buildFinancialSnapshot([], 0).event.planned, 0, "explicit zero plan is distinct");
  const snapshot = buildFinancialSnapshot([
    {
      id: "a",
      category: "music",
      vendorId: null,
      plannedCost: 90,
      committedCost: 100,
      payments: [110],
    },
  ]);
  assert.equal(snapshot.event.remaining, 0);
  assert.equal(snapshot.event.overpaid, 10);
  assert.equal(snapshot.event.variance, -10);
});

test("aggregates outstanding and overpaid amounts without offsetting different expenses", () => {
  const lines = [
    {
      id: "overpaid",
      category: "venue",
      vendorId: "vendor-1",
      plannedCost: null,
      committedCost: 100,
      payments: [150],
    },
    {
      id: "unpaid",
      category: "venue",
      vendorId: "vendor-1",
      plannedCost: null,
      committedCost: 100,
      payments: [],
    },
  ];
  const snapshot = buildFinancialSnapshot(lines);
  const expected = {
    planned: null,
    committed: 200,
    paid: 150,
    remaining: 100,
    overpaid: 50,
    variance: null,
  };
  assert.deepEqual(snapshot.event, expected);
  assert.deepEqual(snapshot.categories.get("venue"), expected);
  assert.deepEqual(snapshot.vendors.get("vendor-1"), expected);
  assert.equal(snapshot.expenses.get("overpaid")?.remaining, 0);
  assert.equal(snapshot.expenses.get("unpaid")?.remaining, 100);
  const withExplicitPlan = buildFinancialSnapshot(lines, 250).event;
  assert.equal(withExplicitPlan.planned, 250);
  assert.equal(withExplicitPlan.variance, 50);
  assert.equal(withExplicitPlan.remaining, 100);
  assert.equal(withExplicitPlan.overpaid, 50);
});

test("exact payment has neither an open balance nor overpayment", () => {
  const snapshot = buildFinancialSnapshot([
    {
      id: "exact",
      category: "music",
      vendorId: "vendor-2",
      plannedCost: null,
      committedCost: 100,
      payments: [40, 60],
    },
  ]);
  for (const amounts of [
    snapshot.expenses.get("exact"),
    snapshot.categories.get("music"),
    snapshot.vendors.get("vendor-2"),
    snapshot.event,
  ]) {
    assert.equal(amounts?.paid, 100);
    assert.equal(amounts?.remaining, 0);
    assert.equal(amounts?.overpaid, 0);
    assert.equal(amounts?.planned, null);
  }
});

test("unavailable payment data does not become zero in a shared aggregate", () => {
  const snapshot = buildFinancialSnapshot([
    {
      id: "known",
      category: "venue",
      vendorId: "vendor-1",
      plannedCost: null,
      committedCost: 100,
      payments: [],
    },
    {
      id: "unknown",
      category: "venue",
      vendorId: "vendor-1",
      plannedCost: null,
      committedCost: 100,
      payments: null,
    },
  ]);
  assert.equal(snapshot.expenses.get("known")?.remaining, 100);
  assert.equal(snapshot.expenses.get("unknown")?.remaining, null);
  for (const amounts of [
    snapshot.event,
    snapshot.categories.get("venue"),
    snapshot.vendors.get("vendor-1"),
  ]) {
    assert.equal(amounts?.paid, null);
    assert.equal(amounts?.remaining, null);
    assert.equal(amounts?.overpaid, null);
    assert.equal(amounts?.planned, null);
  }
});

test("rejects duplicate IDs and invalid financial amounts", () => {
  const line = {
    id: "a",
    category: "music",
    vendorId: null,
    plannedCost: 10,
    committedCost: 10,
    payments: [],
  };
  assert.throws(() => buildFinancialSnapshot([line, line]), /duplicate/);
  assert.throws(() => buildFinancialSnapshot([{ ...line, committedCost: -1 }]), /nonnegative/);
  assert.throws(() => buildFinancialSnapshot([{ ...line, payments: [Number.NaN] }]), /nonnegative/);
});
