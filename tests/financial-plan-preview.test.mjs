import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildPlanPreviewSnapshot,
  parseOptionalPlanTarget,
} from "../src/lib/financial-plan-preview.ts";

test("plan targets distinguish absent, explicit zero, agorot and invalid input", () => {
  assert.equal(parseOptionalPlanTarget(" "), null);
  assert.equal(parseOptionalPlanTarget("0"), 0);
  assert.equal(parseOptionalPlanTarget("0.00"), 0);
  assert.equal(parseOptionalPlanTarget("120.45"), 120.45);
  for (const value of ["-1", "0.001", "1e3", "12,50", "01", "90071992547410"])
    assert.equal(parseOptionalPlanTarget(value), undefined, value);
});

test("preview uses saved meal cost and leaves partly defined group targets unknown", () => {
  const expenses = [
    { id: "meal", category: "venue", vendorId: "v1", price: 999, mealPrice: 120.25 },
    { id: "music", category: "venue", vendorId: "v1", price: 400 },
  ];
  const targets = new Map([["meal", 700]]);
  const payments = new Map([
    ["meal", [100]],
    ["music", []],
  ]);
  const snapshot = buildPlanPreviewSnapshot(expenses, 5, targets, 1200, payments, true);
  assert.equal(snapshot.expenses.get("meal")?.committed, 601.25);
  assert.equal(snapshot.expenses.get("meal")?.variance, 98.75);
  assert.equal(snapshot.expenses.get("music")?.planned, null);
  assert.equal(snapshot.categories.get("venue")?.planned, null);
  assert.equal(snapshot.vendors.get("v1")?.variance, null);
  assert.equal(snapshot.event.planned, 1200);
  assert.equal(snapshot.event.variance, 198.75);
  assert.equal(snapshot.event.paid, 100);
  assert.equal(snapshot.event.remaining, 901.25);
});

test("unknown payments and hidden vendor linkage stay unknown in the preview", () => {
  const snapshot = buildPlanPreviewSnapshot(
    [{ id: "x", category: "music", vendorId: "private", price: 25 }],
    1,
    new Map([["x", 0]]),
    null,
    null,
    false,
  );
  assert.equal(snapshot.event.planned, 0);
  assert.equal(snapshot.event.variance, -25);
  assert.equal(snapshot.event.paid, null);
  assert.equal(snapshot.event.remaining, null);
  assert.equal(snapshot.vendors.size, 0);
});
