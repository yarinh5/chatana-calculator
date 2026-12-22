import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeActiveSeating } from "../src/lib/seating-overview.ts";

const table = (number, capacity = 4) => ({
  id: `table-${number}`,
  number,
  capacity,
  name: "",
  shape: "round",
  x: 220 * number,
  y: 200,
  rotation: 0,
  locked: false,
});
const group = (id, group_size) => ({ id, group_size });
const response = ({ id, group_size }, status, confirmed_count) => ({
  guest_id: id,
  group_size,
  status,
  confirmed_count,
});
const assign = (id, guestId, count, tableNumber = 1, memberId = null, seatNumber = null) => ({
  id,
  tableId: `table-${tableNumber}`,
  guestId,
  count,
  memberId,
  seatNumber,
});
const layout = (assignments = [], tables = [table(1), table(2)]) => ({
  id: "layout",
  eventId: "event",
  version: 1,
  isActive: true,
  name: "Hall",
  plan: { tables, objects: [], assignments },
});

test("split groups count per person, with confirmed deficits independent of declines and pending replies", () => {
  const groups = [group("family", 5), group("couple", 2), group("pending", 2), group("single", 1)];
  const answers = [
    response(groups[2], "awaiting_response", null),
    response(groups[3], "confirmed", 1),
    response(groups[0], "partially_confirmed", 4),
    response(groups[1], "declined", 0),
  ];
  const saved = layout([
    assign("a", "family", 2),
    assign("b", "family", 1, 2, "person", 1),
    assign("c", "couple", 2),
    assign("d", "pending", 1, 2),
  ]);
  const before = structuredClone(saved);
  const s = summarizeActiveSeating(saved, groups, answers);
  assert.deepEqual(s, {
    tableCount: 2,
    capacity: 8,
    invited: 10,
    seated: 6,
    unseated: 4,
    confirmed: 5,
    confirmedUnseated: 2,
    conflictingGroups: 1,
    shortage: 0,
    overCapacityTables: 0,
    assignmentProblems: 0,
    layoutProblems: 0,
    conflictsKey: s.conflictsKey,
    unseatedKey: s.unseatedKey,
  });
  assert.ok(s.unseatedKey && s.conflictsKey);
  assert.deepEqual(saved, before);
});

test("a reduced group does not cover missing assignments for a different group", () => {
  const saved = layout([assign("a", "small", 3)], [table(1, 2)]);
  const groups = [group("small", 1), group("large", 4)];
  const s = summarizeActiveSeating(
    saved,
    groups,
    groups.map((g) => response(g, "confirmed", g.group_size)),
  );
  assert.equal(s.seated, 1);
  assert.equal(s.unseated, 4);
  assert.equal(s.confirmedUnseated, 4);
  assert.equal(s.overCapacityTables, 1);
  assert.equal(s.assignmentProblems, 1);
  assert.equal(s.conflictingGroups, 1);
  assert.equal(s.shortage, 3);
  assert.ok(s.conflictsKey);
});

test("no RSVP access reports invitation coverage without inventing RSVP counts", () => {
  const groups = [group("new", 3)];
  const s = summarizeActiveSeating(layout([], [table(1, 1)]), groups, null);
  assert.equal(s.invited, 3);
  assert.equal(s.unseated, 3);
  assert.ok(s.unseatedKey);
  assert.equal(s.confirmed, null);
  assert.equal(s.confirmedUnseated, null);
  assert.equal(s.shortage, 0);
  assert.equal(s.conflictingGroups, 0);
  assert.equal(s.conflictsKey, null);
  const pending = summarizeActiveSeating(layout([], []), groups, [
    response(groups[0], "sent", null),
  ]);
  assert.equal(pending.confirmed, 0);
  assert.equal(pending.confirmedUnseated, 0);
  assert.equal(pending.unseatedKey, null);
  const empty = summarizeActiveSeating(layout([], []), [], []);
  assert.equal(empty.invited, 0);
  assert.equal(empty.confirmed, 0);
  assert.equal(empty.unseatedKey, null);
  assert.equal(empty.conflictsKey, null);
});

test("warnings cover duplicate seats and members, invalid seats and overlapping tables", () => {
  const saved = layout(
    [
      assign("one", "A", 1, 1, "M", 1),
      assign("two", "A", 1, 1, "M", 1),
      assign("three", "A", 1, 2, null, 5),
    ],
    [table(1), { ...table(2), x: 220 }],
  );
  const s = summarizeActiveSeating(saved, [group("A", 3)], null);
  assert.equal(s.assignmentProblems, 3);
  assert.equal(s.layoutProblems, 1);
  assert.ok(s.conflictsKey);
  const reversed = layout([...saved.plan.assignments].reverse(), [...saved.plan.tables].reverse());
  assert.equal(
    summarizeActiveSeating(reversed, [group("A", 3)], null).conflictsKey,
    s.conflictsKey,
  );
});

test("same-sized sets of unseated or conflicting groups get distinct keys without disclosing IDs", () => {
  const groups = [group("group-one", 2), group("group-two", 2)];
  const answers = groups.map((g) => response(g, "partially_confirmed", 1));
  const summary = (id, rows = answers) =>
    summarizeActiveSeating(layout([assign("a", id, 2)]), groups, rows);
  const one = summary("group-one");
  const two = summary("group-two");
  assert.equal(one.confirmedUnseated, two.confirmedUnseated);
  assert.notEqual(one.unseatedKey, two.unseatedKey);
  assert.notEqual(one.conflictsKey, two.conflictsKey);
  assert.notEqual(summary("group-one", null).unseatedKey, summary("group-two", null).unseatedKey);
  assert.doesNotMatch(one.unseatedKey + one.conflictsKey, /group-one|group-two/);
  assert.deepEqual(one, summary("group-one", [...answers].reverse()));
  const renamed = layout([assign("a", "group-one", 2)]);
  renamed.name = "New name";
  renamed.version++;
  renamed.plan.tables[1].name = "New name";
  assert.deepEqual(one, summarizeActiveSeating(renamed, groups, answers));
});

test("empty, partial, mismatched and duplicate response sets do not masquerade as complete", () => {
  const g = group("G", 3);
  const valid = response(g, "confirmed", 3);
  const project = (rows) => summarizeActiveSeating(layout(), [g], rows);
  for (const rows of [
    [],
    [valid, valid],
    [{ ...valid, guest_id: "other" }],
    [{ ...valid, group_size: 4 }],
    [response(g, "not_sent", 0)],
    [response(g, "declined", null)],
    [response(g, "confirmed", null)],
    [response(g, "confirmed", 2)],
    [response(g, "unexpected", null)],
    ...[0, 3, 1.5, null].map((count) => [response(g, "partially_confirmed", count)]),
  ]) {
    assert.throws(() => project(rows));
  }
  assert.throws(() => summarizeActiveSeating(layout(), [g, group("H", 3)], [valid, valid]));
});

test("unusable layouts, group snapshots and orphaned assignments fail before counting", () => {
  const groups = [group("A", 2)];
  const a = assign("a", "A", 1);
  for (const saved of [
    { ...layout(), isActive: false },
    layout([a, a]),
    layout([a], []),
    layout([assign("a", "deleted", 1)]),
    layout([], [table(1), table(1)]),
    layout([], [table(1), { ...table(2), number: 1 }]),
    layout([], [table(1, 0)]),
    layout([assign("a", "A", 0)]),
    layout([assign("a", "A", 2, 1, "member")]),
  ]) {
    assert.throws(() => summarizeActiveSeating(saved, groups, null));
  }
  for (const invalid of [
    [...groups, ...groups],
    [group("A", -1)],
    [group("A", 1.5)],
    [group("", 1)],
  ]) {
    assert.throws(() => summarizeActiveSeating(layout(), invalid, null));
  }
});
