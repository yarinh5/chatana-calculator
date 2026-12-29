import assert from "node:assert/strict";
import test from "node:test";
import {
  expenseAttempt,
  expenseInputPrice,
  expenseReceipt,
  sameExpenseSelection,
} from "../src/lib/expense-entry.ts";

const fixed = { name: "צילום", category: "photo", price: 10.01, meal_price: null };
const variable = { name: "מנה", category: "venue", price: 0, meal_price: 0.29 };

test("expense edits must preserve explicit zero and exact representable agorot", () => {
  for (const bad of ["", "-1", "1.001", "45.0001", "1e3", "NaN", "Infinity", "90071992547409.91"]) {
    assert.equal(expenseInputPrice(bad), null, bad);
  }
  assert.equal(expenseInputPrice("0"), 0);
  assert.equal(expenseInputPrice(".07"), 0.07);
  assert.equal(expenseInputPrice("10000000.03"), 10000000.03);
  assert.equal(expenseInputPrice("1.01", 0), 1.01);
  assert.equal(expenseInputPrice("1000000000", 1000000), null);
});
test("a selection preserves its order, price basis and multiplicity, including zero", () => {
  const batch = expenseAttempt("A", [fixed, variable, fixed], 4);
  assert.deepEqual(
    batch.map((row) => row.position),
    [4, 5, 6],
  );
  assert.equal(new Set(batch.map((row) => row.id)).size, 3);
  assert.ok(sameExpenseSelection(batch, [{ ...fixed }, { ...variable }, fixed]));
  assert.equal(sameExpenseSelection(batch, [variable, fixed, fixed]), false);
  assert.equal(sameExpenseSelection(batch, [fixed, variable]), false);
  assert.equal(sameExpenseSelection(batch, [fixed, { ...variable, meal_price: 0 }, fixed]), false);
  assert.equal(
    sameExpenseSelection(expenseAttempt("A", [{ ...fixed, price: 0 }], 0), [
      { ...fixed, price: 0, meal_price: 0 },
    ]),
    false,
  );
});
test("only exact saved IDs and fields in the original event confirm a lost insert", () => {
  const batch = expenseAttempt("A", [fixed, variable], 0);
  const [a, b] = batch;
  const other = expenseAttempt("A", [fixed], 2)[0];
  assert.equal(expenseReceipt(batch, [other]).state, "absent");
  const stored = { ...b, price: "0.00", meal_price: "0.290" };
  assert.deepEqual(expenseReceipt(batch, [other, stored, a]), {
    state: "saved",
    rows: [a, stored],
  });
  for (const changes of [
    { event_id: "B" },
    { price: 12 },
    { meal_price: null },
    { meal_price: 0 },
    { meal_price: "" },
    { price: null },
    { name: "אחר" },
    { category: "misc" },
  ]) {
    assert.equal(expenseReceipt(batch, [a, { ...b, ...changes }]).state, "changed");
  }
  assert.equal(expenseReceipt(batch, [a, other]).state, "changed");
  assert.equal(expenseReceipt(batch, [a, a, b]).state, "changed");
});
