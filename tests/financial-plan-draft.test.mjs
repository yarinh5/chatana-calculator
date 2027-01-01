import assert from "node:assert/strict";
import { test } from "node:test";
import { editPlanDraft, planDraftChanged } from "../src/lib/financial-plan-draft.ts";

const target = (amount, version = 1, updatedAt = "2026-12-01T01:00:00Z") => ({
  amount,
  version,
  updatedAt,
});

test("an absent target stays absent in the edit baseline after another client creates it", () => {
  const first = editPlanDraft(null, null, "100");
  const afterRefresh = editPlanDraft(first, target(90), "120");
  assert.equal(afterRefresh.base, null);
  assert.equal(afterRefresh.text, "120");
});

test("clearing a previously absent draft after another client creates a target remains a conflict", () => {
  const draft = editPlanDraft(null, null, "0");
  const cleared = editPlanDraft(draft, target(120), "");
  assert.equal(cleared.base, null);
  assert.equal(planDraftChanged(cleared, target(120)), true);
});

test("an existing target retains its original version through a background refresh", () => {
  const first = editPlanDraft(null, target(100, 2), "110");
  const afterRefresh = editPlanDraft(first, target(105, 3), "120");
  assert.deepEqual(afterRefresh.base, target(100, 2));
});

test("editing after recreation keeps the first timestamp even for identical values and versions", () => {
  const first = editPlanDraft(null, target(100), "110");
  const replacement = target(100, 1, "2026-12-01T02:00:00Z");
  assert.deepEqual(editPlanDraft(first, replacement, "120").base, target(100));
  assert.deepEqual(editPlanDraft(null, replacement, "").base, replacement);
});

test("blank, explicit zero and invalid targets remain distinct", () => {
  assert.equal(planDraftChanged(editPlanDraft(null, null, ""), null), false);
  assert.equal(planDraftChanged(editPlanDraft(null, null, "0"), null), true);
  assert.equal(planDraftChanged(editPlanDraft(null, target(0), ""), target(0)), true);
  assert.equal(planDraftChanged(editPlanDraft(null, null, "0.001"), null), false);
});
