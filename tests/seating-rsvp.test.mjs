import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileSeatingRsvp, seatingConflictTargets } from "../src/lib/seating-rsvp.ts";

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
  { guest_id: "confirmed", group_size: 3, status: "confirmed", confirmed_count: 3 },
  { guest_id: "declined", group_size: 2, status: "declined", confirmed_count: 0 },
  { guest_id: "partial", group_size: 4, status: "partially_confirmed", confirmed_count: 1 },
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
      [{ guest_id: "partial", group_size: 4, status: "partially_confirmed", confirmed_count }],
    );
    assert.deepEqual(result, {
      confirmedUnseated: 0,
      conflicts: [],
      groupsWithoutRsvp: 0,
      groupsWithUnknownCount: 1,
    });
  }
});

test("a stale full reply cannot confirm extra invites or manufacture a seating conflict", () => {
  const group = [{ id: "family", groupSize: 4 }];
  for (const count of [0, 3]) {
    const seats = [{ guestId: "family", count }];
    const current = { guest_id: "family", group_size: 4, status: "confirmed", confirmed_count: 4 };
    for (const reply of [
      { ...current, group_size: 2, confirmed_count: 2 },
      { ...current, confirmed_count: 2 },
      { ...current, confirmed_count: null },
      { ...current, group_size: 3, status: "partially_confirmed", confirmed_count: 1 },
    ]) {
      assert.deepEqual(reconcileSeatingRsvp(group, seats, [reply]), {
        confirmedUnseated: 0,
        conflicts: [],
        groupsWithoutRsvp: 0,
        groupsWithUnknownCount: 1,
      });
    }
    assert.equal(reconcileSeatingRsvp(group, seats, [current]).confirmedUnseated, 4 - count);
    assert.equal(seats[0].count, count);
  }
});

test("reconciliation does not mutate the layout or source rows", () => {
  const before = structuredClone(assignments);
  const result = reconcileSeatingRsvp(guests, assignments, responses);
  assert.equal(result.conflicts.length, 2);
  assert.deepEqual(assignments, before);
  assert.equal(responses[2].confirmed_count, 1);
});

test("a split family links once per affected table and prefers the editable allotment to a named seat", () => {
  const table = { id: "a", number: 9, name: "משפחה" };
  const earlier = { id: "b", number: 2, name: "" };
  const member = {
    id: "first",
    guestId: "family",
    tableId: "a",
    memberId: "member",
    seatNumber: 2,
    count: 1,
  };
  const block = { ...member, id: "allotment", memberId: null, seatNumber: null, count: 2 };
  const plan = {
    tables: [table, earlier],
    assignments: [
      member,
      block,
      { ...member, id: "other", memberId: "other-member", tableId: "b" },
      { ...block, id: "different", guestId: "different" },
    ],
  };
  const conflict = {
    guestId: "family",
    confirmed: 2,
    seated: 4,
    excess: 2,
    status: "partially_confirmed",
  };
  const targets = seatingConflictTargets(plan, [conflict]);
  assert.deepEqual(targets.get("family"), [
    { table: earlier, count: 1, assignmentId: "other" },
    { table, count: 3, assignmentId: "allotment" },
  ]);
  assert.equal(targets.has("different"), false);
  assert.equal(seatingConflictTargets(plan, []).size, 0);
});
