import assert from "node:assert/strict";
import { test } from "node:test";
import { validatePriceCatalog } from "../src/lib/market-catalog.ts";
import { marketImportRows, prepareMarketImport } from "../src/lib/market-import.ts";
import { estimateCommittedExpenses } from "../src/lib/expense-pricing.ts";
import { buildPaymentTimeline } from "../src/lib/payment-timeline.ts";
import { computeFinance } from "../src/lib/payments.ts";
import { buildHealthScoreEvidence } from "../src/lib/health-score-evidence.ts";

const catalog = validatePriceCatalog({
  format: "range-v2",
  version: "fixture",
  source: "בדיקה",
  effectiveDate: "2026-01-01",
  currency: "ILS",
  items: ["event", "guest", "meal", "table", "hour", "package"].map((pricingModel) => ({
    id: pricingModel,
    name: pricingModel,
    category: "music",
    pricingModel,
    region: "מרכז",
    source: "בדיקה",
    updatedAt: "2026-01-01",
    min: 0.1,
    typical: 0.29,
    max: 0.3,
  })),
});
const source = () => marketImportRows(catalog, 25, 30);
const choose = (row, changes = {}) => ({ ...row, ...changes, selected: true });

test("imported exact agorot survive the saved budget, timeline and payment health check", () => {
  const reviewed = prepareMarketImport([choose(source()[0], { price: "10000000.03" })], 1);
  assert.equal(reviewed.total, 10000000.03);
  const saved = {
    id: "price",
    ...reviewed.expenses[0],
    requires_deposit: false,
    deposit_percent: 30,
    deposit_date: null,
    balance_date: "2026-11-28",
  };
  const settings = { total_invited: 1, attendance_rate: 100, reserve: 0 };
  assert.equal(estimateCommittedExpenses([saved], settings), reviewed.total);
  assert.throws(() => estimateCommittedExpenses([{ ...saved, price: 0.0000000001 }], settings));
  const terms = {
    requiresDeposit: false,
    depositPercent: 30,
    depositDate: null,
    balanceDate: saved.balance_date,
  };
  const finance = computeFinance(saved.price, [], terms, "2026-11-29");
  const timeline = buildPaymentTimeline([{ id: saved.id, finance, ...terms }], []);
  assert.equal(timeline.totalScheduled, reviewed.total);
  const unavailable = { status: "unavailable", reason: "QA" };
  const health = buildHealthScoreEvidence({
    today: "2026-11-29",
    daysUntilWedding: 5,
    rsvp: unavailable,
    vendors: unavailable,
    payments: { status: "ready", data: { expenses: [saved], payments: [] } },
  });
  assert.match(health.details.payments.summary, /1 באיחור/);
});

test("published catalog starts unselected and imports all six units using reviewed prices", () => {
  const rows = source();
  assert.equal(prepareMarketImport(rows, 28).expenses.length, 0);
  const selected = rows.map((row) => choose(row));
  selected[4].quantity = "2";
  selected[5].quantity = "3";
  selected[5].price = "0.11";

  const result = prepareMarketImport(selected, 28);
  assert.equal(result.error, null);
  assert.deepEqual(result.subtotals, [0.29, 8.12, 8.12, 0.87, 0.58, 0.33]);
  assert.deepEqual(
    result.expenses.map((item) => item.price),
    [0.29, 0, 0, 0.87, 0.58, 0.33],
  );
  assert.deepEqual(
    result.expenses.map((item) => item.meal_price),
    [null, 0.29, 0.29, null, null, null],
  );
  assert.equal(result.total, 18.31);
  assert.equal(catalog.items[5].typical, 0.29);
  const saved = result.expenses.map((row, index) => ({ ...row, id: String(index) }));
  assert.equal(
    estimateCommittedExpenses(saved, { total_invited: 50, attendance_rate: 50, reserve: 3 }),
    result.total,
  );
  assert.equal(
    estimateCommittedExpenses(saved, { total_invited: 50, attendance_rate: 50, reserve: 4 }),
    18.89,
  );
});

test("a single invalid selected input or unsafe cents total prevents partial import", () => {
  const [event, , , table] = source();
  for (const changes of [
    { price: "" },
    { price: "-1" },
    { price: "0.011" },
    { quantity: "0" },
    { quantity: "1.5" },
    { price: "1000000000", quantity: "1000000" },
  ]) {
    const preview = prepareMarketImport([choose(event), choose(table, changes)], 28);
    assert.ok(preview.error);
    assert.deepEqual(preview.expenses, []);
    assert.equal(preview.total, null);
  }
  const huge = choose(table, { price: "1000000000", quantity: "50000" });
  assert.ok(prepareMarketImport([huge, huge], 28).error);
  // The largest safe integer number of agorot becomes a different decimal amount in JSON.
  assert.ok(prepareMarketImport([choose(event, { price: "90071992547409.91" })], 28).error);
  assert.equal(prepareMarketImport([choose(event), { ...table, price: "" }], 28).total, 0.29);
});

test("legacy examples respect the guest count including reserve and invited quantities", () => {
  const examples = marketImportRows(null, 25, 30);
  const guest = choose(
    examples.find((row) => row.unit === "guest"),
    { price: "1.01" },
  );
  const invited = choose(
    examples.find((row) => row.unit === "invited"),
    { price: "0.05" },
  );
  assert.deepEqual(prepareMarketImport([guest, invited], 28).subtotals, [28.28, 1.5]);
  assert.deepEqual(prepareMarketImport([guest, invited], 0).subtotals, [0, 1.5]);
  assert.ok(prepareMarketImport([guest], 1.5).error);
});
