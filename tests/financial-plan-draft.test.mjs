import assert from "node:assert/strict";
import { test } from "node:test";
import { editPlanDraft, planDraftChanged } from "../src/lib/financial-plan-draft.ts";

test("an absent target stays absent in the edit baseline after another client creates it", () => {
  const first = editPlanDraft(null, null, "100");
  const afterRefresh = editPlanDraft(first, { amount: 90, version: 1 }, "120");
  assert.equal(afterRefresh.baseVersion, null);
  assert.equal(afterRefresh.text, "120");
});

test("clearing a previously absent draft after another client creates a target remains a conflict", () => {
  const draft = editPlanDraft(null, null, "0");
  const cleared = editPlanDraft(draft, { amount: 120, version: 1 }, "");
  assert.equal(cleared.baseVersion, null);
  assert.equal(planDraftChanged(cleared, { amount: 120, version: 1 }), true);
});

test("an existing target retains its original version through a background refresh", () => {
  const first = editPlanDraft(null, { amount: 100, version: 2 }, "110");
  const afterRefresh = editPlanDraft(first, { amount: 105, version: 3 }, "120");
  assert.equal(afterRefresh.baseVersion, 2);
});

test("blank, explicit zero and invalid targets remain distinct", () => {
  assert.equal(planDraftChanged(editPlanDraft(null, null, ""), null), false);
  assert.equal(planDraftChanged(editPlanDraft(null, null, "0"), null), true);
  assert.equal(
    planDraftChanged(editPlanDraft(null, { amount: 0, version: 1 }, ""), { amount: 0, version: 1 }),
    true,
  );
  assert.equal(planDraftChanged(editPlanDraft(null, null, "0.001"), null), false);
});
