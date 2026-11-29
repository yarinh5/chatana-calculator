import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCompleteRsvpRows } from "../src/lib/rsvp-pagination.ts";

const row = (index) => ({ guest_id: `guest-${String(index).padStart(4, "0")}` });

test("loads all 1201 RSVP guest rows with exact 500-row pages", async () => {
  const source = Array.from({ length: 1201 }, (_, index) => row(index));
  const ranges = [];
  const rows = await loadCompleteRsvpRows(async (from, to) => {
    ranges.push([from, to]);
    return { data: source.slice(from, to + 1), count: source.length, error: null };
  });
  assert.deepEqual(ranges, [
    [0, 499],
    [500, 999],
    [1000, 1499],
  ]);
  assert.equal(rows.length, 1201);
  assert.equal(rows.at(-1).guest_id, "guest-1200");
});

test("rejects RSVP count drift instead of returning a partial snapshot", async () => {
  const source = Array.from({ length: 1201 }, (_, index) => row(index));
  await assert.rejects(
    loadCompleteRsvpRows(async (from, to) => ({
      data: source.slice(from, to + 1),
      count: from === 0 ? 1201 : 1202,
      error: null,
    })),
    /changed during pagination/,
  );
});

test("rejects duplicate or out-of-order RSVP guest pages", async () => {
  const source = Array.from({ length: 501 }, (_, index) => row(index));
  await assert.rejects(
    loadCompleteRsvpRows(async (from, to) => ({
      data: from === 0 ? source.slice(0, 500) : [source[499]],
      count: source.length,
      error: null,
    })),
    /stable unique guest order/,
  );
  await assert.rejects(
    loadCompleteRsvpRows(async () => ({ data: [row(2), row(1)], count: 2, error: null })),
    /stable unique guest order/,
  );
});

test("rejects unavailable count, empty partial page and server errors", async () => {
  await assert.rejects(
    loadCompleteRsvpRows(async () => ({ data: [], count: null, error: null })),
    /source unavailable/,
  );
  await assert.rejects(
    loadCompleteRsvpRows(async () => ({ data: [], count: 1, error: null })),
    /changed during pagination/,
  );
  await assert.rejects(
    loadCompleteRsvpRows(async () => ({ data: null, count: 1, error: { message: "denied" } })),
    /denied/,
  );
});
