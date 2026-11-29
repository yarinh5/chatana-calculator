import assert from "node:assert/strict";
import { test } from "node:test";
import {
  loadCompleteFinanceRows,
  orderExpenseRows,
  orderPaymentRows,
} from "../src/lib/finance-pagination.ts";

const row = (index) => ({ id: `item-${String(index).padStart(4, "0")}` });

test("finance loads every row beyond the default API page without returning a partial total", async () => {
  const source = Array.from({ length: 1201 }, (_, index) => row(index));
  const ranges = [];
  const rows = await loadCompleteFinanceRows(async (from, to) => {
    ranges.push([from, to]);
    return { data: source.slice(from, to + 1), count: source.length, error: null };
  });
  assert.equal(rows.length, 1201);
  assert.equal(rows.at(-1).id, "item-1200");
  assert.deepEqual(ranges, [
    [0, 499],
    [500, 999],
    [1000, 1499],
  ]);
});

test("finance rejects count drift, missing pages and duplicate ids", async () => {
  const source = Array.from({ length: 501 }, (_, index) => row(index));
  await assert.rejects(
    loadCompleteFinanceRows(async (from, to) => ({
      data: source.slice(from, to + 1),
      count: from === 0 ? 501 : 502,
      error: null,
    })),
    /changed during pagination/,
  );
  await assert.rejects(
    loadCompleteFinanceRows(async (from, to) => ({
      data: from === 0 ? source.slice(0, 500) : [source[499]],
      count: source.length,
      error: null,
    })),
    /stable unique id order/,
  );
  await assert.rejects(
    loadCompleteFinanceRows(async () => ({ data: [], count: 1, error: null })),
    /changed during pagination/,
  );
});

test("finance keeps the original expense and payment display order after id pagination", () => {
  const expenses = [
    { id: "a", position: 2, created_at: "2026-01-01" },
    { id: "b", position: 1, created_at: "2026-02-01" },
    { id: "c", position: 1, created_at: "2026-01-01" },
  ];
  const payments = [
    { id: "a", payment_date: "2026-02-01" },
    { id: "b", payment_date: "2026-01-01" },
  ];
  assert.deepEqual(
    orderExpenseRows(expenses).map((item) => item.id),
    ["c", "b", "a"],
  );
  assert.deepEqual(
    orderPaymentRows(payments).map((item) => item.id),
    ["b", "a"],
  );
  assert.deepEqual(
    expenses.map((item) => item.id),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    payments.map((item) => item.id),
    ["a", "b"],
  );
});
