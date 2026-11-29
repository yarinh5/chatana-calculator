import assert from "node:assert/strict";
import test from "node:test";
import { loadCompleteGuestRows } from "./guest-pagination.ts";

const rows = Array.from({ length: 1201 }, (_, index) => ({
  id: String(index + 1).padStart(5, "0"),
  group_size: index % 2 ? 2 : 1,
}));

test("loads every guest across multiple exact-count pages in deterministic id order", async () => {
  const ranges = [];
  const result = await loadCompleteGuestRows(async (from, to) => {
    ranges.push([from, to]);
    return { data: rows.slice(from, to + 1), count: rows.length, error: null };
  });
  assert.deepEqual(ranges, [
    [0, 499],
    [500, 999],
    [1000, 1499],
  ]);
  assert.deepEqual(result, rows);
  assert.equal(
    result.reduce((sum, row) => sum + row.group_size, 0),
    1801,
  );
});

test("does not return a partial list when the count changes during pagination", async () => {
  await assert.rejects(
    loadCompleteGuestRows(async (from, to) => ({
      data: rows.slice(from, to + 1),
      count: from === 0 ? 1201 : 1202,
      error: null,
    })),
    /changed/,
  );
});

test("rejects overlap and duplicates despite an unchanged total count", async () => {
  await assert.rejects(
    loadCompleteGuestRows(async (from, to) => ({
      data: from === 500 ? rows.slice(499, 999) : rows.slice(from, to + 1),
      count: rows.length,
      error: null,
    })),
    /stable unique id order/,
  );
});
