import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addSeatingCandidateGroups,
  assertSeatingCandidateCount,
  filterSeatingCandidates,
  indexSeatingRsvps,
  remainingSeatingCandidateCount,
} from "../src/lib/seating-guest-filter.ts";

const guests = [
  { id: "a", group_size: 4, group_category: "משפחה", side: "כלה" },
  { id: "b", group_size: 2, group_category: "חברים", side: "חתן" },
  { id: "c", group_size: 1, group_category: null, side: null },
  { id: "d", group_size: 3, group_category: " משפחה ", side: "משותף" },
];
const assignments = [
  { guestId: "a", count: 2 },
  { guestId: "b", count: 2 },
];
const rsvps = [
  { guest_id: "a", group_size: 4, status: "partially_confirmed", confirmed_count: 2 },
  { guest_id: "b", group_size: 2, status: "confirmed", confirmed_count: 2 },
  { guest_id: "c", group_size: 1, status: "not_sent", confirmed_count: null },
  // d intentionally has no RSVP row; it must not be inferred as awaiting.
];

const ids = (rows) => rows.map((row) => row.id);

test("default and local filters use guest fields without requiring RSVP access", () => {
  assert.deepEqual(ids(filterSeatingCandidates(guests, assignments, "all")), ["a", "b", "c", "d"]);
  assert.deepEqual(ids(filterSeatingCandidates(guests, assignments, "unassigned")), [
    "a",
    "c",
    "d",
  ]);
  assert.deepEqual(ids(filterSeatingCandidates(guests, assignments, "category", "משפחה")), [
    "a",
    "d",
  ]);
  assert.deepEqual(ids(filterSeatingCandidates(guests, assignments, "side", "חתן")), ["b"]);
});

test("seats two eligible groups with their remaining allotments in one plan", () => {
  const plan = {
    tables: [
      {
        id: "t",
        name: "שולחן",
        shape: "round",
        capacity: 5,
        x: 100,
        y: 100,
        rotation: 0,
        locked: false,
      },
    ],
    objects: [],
    assignments: [
      { id: "old", tableId: "other", guestId: "a", memberId: null, count: 1, seatNumber: null },
    ],
  };
  let serial = 0;
  const next = addSeatingCandidateGroups(
    plan,
    guests,
    ["a", "b"],
    "t",
    "all",
    "",
    undefined,
    () => `new-${++serial}`,
  );
  assert.deepEqual(
    next.assignments.slice(1).map(({ guestId, count }) => [guestId, count]),
    [
      ["a", 3],
      ["b", 2],
    ],
  );
  assert.equal(plan.assignments.length, 1);
  assert.equal(serial, 2);
});

test("combined overcapacity rejects the whole batch and preserves the draft", () => {
  const plan = {
    tables: [
      {
        id: "t",
        name: "שולחן",
        shape: "round",
        capacity: 5,
        x: 100,
        y: 100,
        rotation: 0,
        locked: false,
      },
    ],
    objects: [],
    assignments: [],
  };
  const before = structuredClone(plan);
  assert.throws(
    () =>
      addSeatingCandidateGroups(plan, guests, ["a", "b"], "t", "all", "", undefined, () =>
        crypto.randomUUID(),
      ),
    /מספיק מקומות/,
  );
  assert.deepEqual(plan, before);
});

test("confirmed batch respects partial RSVP and previously seated count", () => {
  const plan = {
    tables: [
      {
        id: "t",
        name: "שולחן",
        shape: "round",
        capacity: 3,
        x: 100,
        y: 100,
        rotation: 0,
        locked: false,
      },
    ],
    objects: [],
    assignments: [
      { id: "old", tableId: "other", guestId: "a", memberId: null, count: 1, seatNumber: null },
    ],
  };
  const next = addSeatingCandidateGroups(
    plan,
    guests,
    ["a", "b"],
    "t",
    "confirmed",
    "",
    rsvps,
    () => crypto.randomUUID(),
  );
  assert.deepEqual(
    next.assignments.slice(1).map(({ guestId, count }) => [guestId, count]),
    [
      ["a", 1],
      ["b", 2],
    ],
  );
});

test("stale or filter-ineligible group rejects the entire batch", () => {
  const plan = {
    tables: [
      {
        id: "t",
        name: "שולחן",
        shape: "round",
        capacity: 10,
        x: 100,
        y: 100,
        rotation: 0,
        locked: false,
      },
    ],
    objects: [],
    assignments: [],
  };
  const createId = () => crypto.randomUUID();
  assert.throws(
    () =>
      addSeatingCandidateGroups(
        plan,
        guests,
        ["a", "b"],
        "t",
        "category",
        "משפחה",
        undefined,
        createId,
      ),
    /אינה זמינה/,
  );
  assert.throws(
    () =>
      addSeatingCandidateGroups(
        plan,
        guests,
        ["a", "missing"],
        "t",
        "all",
        "",
        undefined,
        createId,
      ),
    /אינה זמינה/,
  );
  assert.throws(
    () => addSeatingCandidateGroups(plan, guests, ["a", "a"], "t", "all", "", undefined, createId),
    /יותר מפעם אחת/,
  );
  assert.equal(plan.assignments.length, 0);
});

test("RSVP filters require actual rows and never classify a missing guest row", () => {
  assert.throws(() => filterSeatingCandidates(guests, assignments, "awaiting"), /אינם זמינים/);
  assert.deepEqual(ids(filterSeatingCandidates(guests, assignments, "confirmed", "", rsvps)), [
    "a",
    "b",
  ]);
  assert.deepEqual(ids(filterSeatingCandidates(guests, assignments, "awaiting", "", rsvps)), ["c"]);
  assert.deepEqual(ids(filterSeatingCandidates(guests, assignments, "awaiting", "", [])), []);
});

test("candidate filtering does not mutate guests, assignments, or RSVP rows", () => {
  const filtered = filterSeatingCandidates(guests, assignments, "unassigned");
  assert.notEqual(filtered, guests);
  assert.equal(guests.length, 4);
  assert.equal(assignments.length, 2);
  assert.equal(rsvps.length, 3);
  assert.equal(guests[0].group_size, 4);
});

test("partial RSVP 2/4 with one already seated permits only one new place", () => {
  const guest = guests[0];
  const existingAssignments = [{ guestId: guest.id, count: 1 }];
  const assignedCount = existingAssignments.reduce((sum, item) => sum + item.count, 0);
  const partial = [rsvps[0]];
  assert.equal(remainingSeatingCandidateCount(guest, assignedCount, "all"), 3);
  assert.equal(remainingSeatingCandidateCount(guest, assignedCount, "confirmed", partial), 1);
  assert.doesNotThrow(() =>
    assertSeatingCandidateCount(guest, assignedCount, 1, "confirmed", partial),
  );
  assert.throws(
    () => assertSeatingCandidateCount(guest, assignedCount, 2, "confirmed", partial),
    /חורג/,
  );
  // A later RSVP reduction prevents new seating but leaves the existing assignment untouched.
  const reduced = [{ ...rsvps[0], confirmed_count: 1 }];
  assert.equal(remainingSeatingCandidateCount(guest, assignedCount, "confirmed", reduced), 0);
  assert.deepEqual(existingAssignments, [{ guestId: guest.id, count: 1 }]);
});

test("switching from all to confirmed cannot reuse the larger group-size quota", () => {
  const guest = guests[0];
  const partial = [rsvps[0]];
  assert.doesNotThrow(() => assertSeatingCandidateCount(guest, 1, 2, "all"));
  assert.throws(() => assertSeatingCandidateCount(guest, 1, 2, "confirmed", partial), /חורג/);
  assert.throws(() => assertSeatingCandidateCount(guest, 1, 1, "confirmed"), /אינם זמינים/);
});

test("mismatched snapshots exclude only the affected groups in RSVP filters", () => {
  const stale = [
    { ...rsvps[0], group_size: 2, status: "confirmed" },
    rsvps[1],
    { ...rsvps[2], group_size: 2 },
  ];
  assert.deepEqual(ids(filterSeatingCandidates(guests, [], "confirmed", "", stale)), ["b"]);
  assert.deepEqual(filterSeatingCandidates(guests, [], "awaiting", "", stale), []);
  assert.equal(remainingSeatingCandidateCount(guests[0], 0, "confirmed", stale), 0);
  assert.equal(remainingSeatingCandidateCount(guests[2], 0, "awaiting", stale), 0);
  assert.equal(remainingSeatingCandidateCount(guests[0], 0, "all", stale), 4);
  assert.equal(remainingSeatingCandidateCount(guests[2], 0, "awaiting", rsvps), 1);
});

for (const mode of ["confirmed", "awaiting"]) {
  test(`1,003 groups use linear RSVP reads for the ${mode} list and bulk assignment`, () => {
    const groups = Array.from({ length: 1003 }, (_, i) => ({
      ...guests[0],
      id: `group-${i}`,
    }));
    let reads = 0;
    const rows = groups.map(({ id }) => ({
      get guest_id() {
        reads++;
        return id;
      },
      group_size: 4,
      status: mode === "confirmed" ? "partially_confirmed" : "sent",
      confirmed_count: mode === "confirmed" ? 2 : null,
    }));
    const last = groups.at(-1);
    const plan = {
      tables: [{ id: "t", capacity: 50, locked: false }],
      objects: [],
      assignments: [{ id: "old", tableId: "other", guestId: last.id, count: 1 }],
    };
    const selected = groups.slice(-10).map((group) => group.id);
    const count = mode === "confirmed" ? 2 : 4;
    const answers = indexSeatingRsvps(rows);
    const available = groups.map((guest) =>
      remainingSeatingCandidateCount(guest, guest === last ? 1 : 0, mode, answers),
    );
    assert.equal(available.at(-1), count - 1);
    assert.equal(
      available.reduce((a, b) => a + b, 0),
      count * groups.length - 1,
    );
    assert.ok(reads <= 2 * rows.length, `interactive list read RSVP IDs ${reads} times`);
    reads = 0;
    let serial = 0;
    const next = addSeatingCandidateGroups(
      plan,
      groups,
      selected,
      "t",
      mode,
      "",
      rows,
      () => `assignment-${++serial}`,
    );
    assert.deepEqual(
      next.assignments.slice(1).map(({ guestId, count }) => [guestId, count]),
      selected.map((id) => [id, id === last.id ? count - 1 : count]),
    );
    assert.ok(reads <= 3 * rows.length, `bulk assignment read RSVP IDs ${reads} times`);
  });
}

test("indexed counts retain missing, inconsistent, partial and unanswered RSVP checks", () => {
  const answers = indexSeatingRsvps([rsvps[0], { ...rsvps[1], group_size: 3 }, rsvps[2]]);
  assert.equal(remainingSeatingCandidateCount(guests[0], 1, "confirmed", answers), 1);
  assert.equal(remainingSeatingCandidateCount(guests[1], 0, "confirmed", answers), 0);
  assert.equal(remainingSeatingCandidateCount(guests[2], 0, "awaiting", answers), 1);
  assert.equal(remainingSeatingCandidateCount(guests[3], 0, "awaiting", answers), 0);
  assert.throws(() => assertSeatingCandidateCount(guests[0], 1, 2, "confirmed", answers), /חורג/);
});
