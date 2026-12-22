import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateCommittedExpenses, getEffectivePrice } from "./expense-pricing.ts";

const settings = { total_invited: 10, attendance_rate: 80, reserve: 2 };

test("meal costs use whole agorot before multiplying by the guest count", () => {
  assert.equal(getEffectivePrice({ price: 0, mealPrice: 0.29 }, 3), 0.87);
});

test("shared committed cost treats a saved zero meal price as zero", () => {
  assert.equal(getEffectivePrice({ price: 500, mealPrice: 0 }, 10), 0);
  assert.equal(getEffectivePrice({ price: 500, mealPrice: null }, 10), 500);
  assert.equal(
    estimateCommittedExpenses(
      [
        { id: "meal", price: 900, meal_price: 0 },
        { id: "fixed", price: "120.55", meal_price: null },
        { id: "per-person", price: null, meal_price: "10.25" },
      ],
      settings,
    ),
    223.05,
  );
});

test("committed cost requires saved settings and complete valid expense prices", () => {
  assert.throws(() => estimateCommittedExpenses([], null), /תחזית האורחים/);
  assert.throws(
    () => estimateCommittedExpenses([{ id: "missing", price: null, meal_price: null }], settings),
    /סכום הוצאה חסר/,
  );
  assert.throws(
    () => estimateCommittedExpenses([{ id: "fraction", price: 3.001, meal_price: null }], settings),
    /אינו תקין/,
  );
  assert.throws(
    () =>
      estimateCommittedExpenses(
        [
          { id: "same", price: 1, meal_price: null },
          { id: "same", price: 2, meal_price: null },
        ],
        settings,
      ),
    /אינה שלמה/,
  );
});
