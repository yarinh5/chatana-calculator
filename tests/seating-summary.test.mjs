import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeSeatingPlan } from "../src/lib/seating-summary.ts";

const table = (id, capacity) => ({ id, capacity });
const assignment = (id, tableId, guestId, count) => ({ id, tableId, guestId, count });

test("seating summary distinguishes vacant places from guests not yet seated", () => {
  const plan = {
    tables: [table("a", 3), table("b", 4)],
    assignments: [assignment("x", "a", "family", 2), assignment("y", "b", "friends", 1)],
  };
  const guests = [
    { id: "family", groupSize: 3 },
    { id: "friends", groupSize: 2 },
  ];
  assert.deepEqual(summarizeSeatingPlan(plan, guests), {
    tableCount: 2,
    seatCapacity: 7,
    occupiedPlaces: 3,
    vacantPlaces: 4,
    emptyTableIds: [],
    assignmentsWithoutTable: 0,
    guests: {
      invited: 5,
      unseated: 2,
      seatShortage: 0,
      splitGuestIds: [],
      assignmentsWithoutGuest: 0,
    },
  });
});

test("summary discloses shortage, empty tables and explicit group splits without editing the plan", () => {
  const plan = {
    tables: [table("a", 1), table("b", 1), table("empty", 1)],
    assignments: [assignment("x", "a", "family", 1), assignment("y", "b", "family", 1)],
  };
  const before = structuredClone(plan);
  const result = summarizeSeatingPlan(plan, [{ id: "family", groupSize: 4 }]);
  assert.equal(result.occupiedPlaces, 2);
  assert.equal(result.vacantPlaces, 1);
  assert.deepEqual(result.emptyTableIds, ["empty"]);
  assert.deepEqual(result.guests, {
    invited: 4,
    unseated: 2,
    seatShortage: 1,
    splitGuestIds: ["family"],
    assignmentsWithoutGuest: 0,
  });
  assert.deepEqual(plan, before);
});

test("missing guest source is unknown while table counts remain available", () => {
  const plan = {
    tables: [table("a", 2)],
    assignments: [assignment("x", "a", "family", 1)],
  };
  assert.deepEqual(summarizeSeatingPlan(plan, null), {
    tableCount: 1,
    seatCapacity: 2,
    occupiedPlaces: 1,
    vacantPlaces: 1,
    emptyTableIds: [],
    assignmentsWithoutTable: 0,
    guests: null,
  });
});

test("orphan assignments and overcapacity do not fabricate available places", () => {
  const plan = {
    tables: [table("a", 2)],
    assignments: [
      assignment("x", "a", "family", 3),
      assignment("y", "deleted-table", "family", 1),
      assignment("z", "a", "deleted-guest", 1),
    ],
  };
  const result = summarizeSeatingPlan(plan, [{ id: "family", groupSize: 3 }]);
  assert.equal(result.occupiedPlaces, 4);
  assert.equal(result.vacantPlaces, 0);
  assert.equal(result.assignmentsWithoutTable, 1);
  assert.equal(result.guests.unseated, 0);
  assert.equal(result.guests.assignmentsWithoutGuest, 1);
});
