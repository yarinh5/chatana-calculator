import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileSeatingRsvp } from "../src/lib/seating-rsvp.ts";

const guests = [
  { id: "confirmed", groupSize: 3 },
  { id: "declined", groupSize: 2 },
  { id: "partial", groupSize: 4 },
  { id: "missing", groupSize: 2 },
];
const assignments = [
  { guestId: "confirmed", count: 2 },
  { guestId: "declined", count: 2 },
  { guestId: "partial", count: 2 },
];
const responses = [
  { guest_id: "confirmed", status: "confirmed", confirmed_count: 3 },
  { guest_id: "declined", status: "declined", confirmed_count: 0 },
  { guest_id: "partial", status: "partially_confirmed", confirmed_count: 1 },
];

test("loaded RSVP reports confirmed guests still unseated and seated response conflicts", () => {
  const result = reconcileSeatingRsvp(guests, assignments, responses);
  assert.equal(result.confirmedUnseated, 1);
  assert.equal(result.groupsWithoutRsvp, 1);
  assert.equal(result.groupsWithUnknownCount, 0);
  assert.deepEqual(result.conflicts, [
    { guestId: "declined", status: "declined", seated: 2, confirmed: 0, excess: 2 },
    { guestId: "partial", status: "partially_confirmed", seated: 2, confirmed: 1, excess: 1 },
  ]);
});

test("unavailable or failed RSVP source is unknown, not zero", () => {
  assert.equal(reconcileSeatingRsvp(guests, assignments, null), null);
  assert.deepEqual(reconcileSeatingRsvp(guests, assignments, []), {
    confirmedUnseated: 0,
    conflicts: [],
    groupsWithoutRsvp: guests.length,
    groupsWithUnknownCount: 0,
  });
});

test("partial RSVP without a valid confirmed count is excluded and disclosed", () => {
  for (const confirmed_count of [null, 0, 1.5, 4, Number.NaN]) {
    const result = reconcileSeatingRsvp(
      [{ id: "partial", groupSize: 4 }],
      [{ guestId: "partial", count: 2 }],
      [{ guest_id: "partial", status: "partially_confirmed", confirmed_count }],
    );
    assert.deepEqual(result, {
      confirmedUnseated: 0,
      conflicts: [],
      groupsWithoutRsvp: 0,
      groupsWithUnknownCount: 1,
    });
  }
});

test("reconciliation does not mutate the layout or source rows", () => {
  const before = structuredClone(assignments);
  const result = reconcileSeatingRsvp(guests, assignments, responses);
  assert.equal(result.conflicts.length, 2);
  assert.deepEqual(assignments, before);
  assert.equal(responses[2].confirmed_count, 1);
});
