import test from "node:test";
import assert from "node:assert/strict";
import {
  receptionTableChoices,
  addReceptionPlaces,
  matchesReceptionSave,
} from "../src/lib/reception-assignment.ts";

const tables = [
  { id: "large", number: 12, capacity: 4, locked: false },
  { id: "locked", number: 3, capacity: 5, locked: true },
  { id: "full", number: 7, capacity: 1, locked: false },
  { id: "occupied", number: 2, capacity: 3, locked: false },
];
const plan = {
  tables,
  objects: [{ id: "bar" }],
  background: { id: "file" },
  assignments: [
    { id: "one", guestId: "us", count: 1, tableId: "full", memberId: "named", seatNumber: 1 },
    { id: "two", guestId: "them", count: 2, tableId: "occupied", memberId: null, seatNumber: null },
  ],
};
const layout = { id: "layout", version: 3, isActive: true, eventId: "event", plan };
const request = {
  guestId: "us",
  groupSize: 4,
  layoutId: "layout",
  version: 3,
  tableId: "occupied",
  count: 1,
};

test("reception offers the actual free places at each table without counting named seats twice", () => {
  const choices = receptionTableChoices(plan);
  assert.deepEqual(
    choices.map((t) => [t.number, t.free, t.locked]),
    [
      [2, 1, false],
      [3, 5, true],
      [7, 0, false],
      [12, 4, false],
    ],
  );
  assert.equal(plan.tables[0].number, 12);
});

test("partial seating adds only anonymous places without moving a named seat or changing the plan", () => {
  const next = addReceptionPlaces(layout, request, "new");
  assert.equal(plan.assignments.length, 2);
  assert.deepEqual(next.assignments, [
    ...plan.assignments,
    { id: "new", guestId: "us", count: 1, tableId: "occupied", memberId: null, seatNumber: null },
  ]);
  for (const key of ["tables", "objects", "background"]) assert.equal(next[key], plan[key]);
});

test("no stale alternative, duplicate, group overflow, full table, locked table or fractional count", () => {
  for (const patch of [
    { layoutId: "other" },
    { version: 2 },
    { count: 2 },
    { count: 0 },
    { count: 1.5 },
    { tableId: "locked" },
    { tableId: "full" },
    { tableId: "large", count: 4 },
    { tableId: "removed" },
  ])
    assert.throws(() => addReceptionPlaces(layout, { ...request, ...patch }, "new"));
  assert.throws(() => addReceptionPlaces({ ...layout, isActive: false }, request, "new"));
  assert.throws(() => addReceptionPlaces(layout, request, "one"));
});

test("after a lost reply, only the matching allocation on a newer active version confirms the write", () => {
  const saved = { ...layout, version: 4, plan: addReceptionPlaces(layout, request, "new") };
  assert.ok(matchesReceptionSave(saved, request, "new"));
  for (const patch of [{ id: "other" }, { isActive: false }, { version: 3 }, { plan }])
    assert.equal(matchesReceptionSave({ ...saved, ...patch }, request, "new"), false);
  for (const patch of [{ count: 2 }, { tableId: "other" }, { guestId: "different" }])
    assert.equal(matchesReceptionSave(saved, { ...request, ...patch }, "new"), false);
  assert.equal(matchesReceptionSave(saved, request, "unknown"), false);
});
