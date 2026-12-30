import assert from "node:assert/strict";
import { test } from "node:test";
import { assessSeating } from "../src/lib/seating-domain.ts";
import { seatingWarningTarget } from "../src/lib/seating-warning-targets.ts";

const table = (id, number, name, x) => ({
  id,
  number,
  name,
  x,
  y: 200,
  shape: "round",
  capacity: 2,
  rotation: 0,
  locked: false,
});
const item = (id, label, x) => ({
  id,
  label,
  x,
  y: 180,
  width: 70,
  height: 50,
  rotation: 0,
  kind: "bar",
  locked: false,
});
const assign = (id, tableId, seatNumber, memberId) => ({
  id,
  tableId,
  seatNumber,
  memberId,
  guestId: "family",
  count: 1,
});
const first = { key: "table:first", label: "שולחן 1 · חברים" };
const second = { key: "table:second", label: "שולחן 2" };

test("group and member warnings name the group and jump once to each affected table", () => {
  const plan = {
    tables: [table("second", 2, "שולחן 2", 400), table("first", 1, "חברים", 200)],
    objects: [],
    assignments: [
      assign("a", "second", 1, "person"),
      assign("b", "first", 2, "person"),
      assign("c", "second", 1, null),
      assign("d", "second", 3, "missing-member"),
    ],
  };
  const before = structuredClone(plan);
  const warnings = assessSeating(plan, [{ id: "family", groupSize: 2, memberIds: ["person"] }]);
  const target = (kind) =>
    seatingWarningTarget(
      warnings.find((w) => w.kind === kind),
      plan,
      { family: "משפחת לוי" },
    );
  const group = target("group_over_assigned");
  assert.deepEqual(group.targets, [first, second]);
  assert.match(group.label, /משפחת לוי.*2 מקומות/);
  assert.deepEqual(target("duplicate_member").targets, [first, second]);
  assert.match(target("duplicate_member").label, /כפול.*משפחת לוי/);
  assert.deepEqual(target("unknown_member").targets, [second]);
  assert.match(target("unknown_member").label, /אינו תואם.*משפחת לוי/);
  for (const kind of ["over_capacity", "duplicate_seat", "invalid_seat"]) {
    assert.deepEqual(target(kind).targets, [second]);
  }
  assert.match(target("over_capacity").label, /מקום אחד מעבר לקיבולת/);
  assert.match(target("duplicate_seat").label, /מושב 1/);
  assert.match(target("invalid_seat").label, /מושב 3/);
  assert.deepEqual(plan, before);
});

test("bounds and overlap warnings select the exact table and object even with matching IDs", () => {
  const plan = {
    tables: [table("first", 1, "חברים", 1), table("second", 2, "", 75)],
    objects: [item("first", "בר", -5), item("other", "רחבה", 45)],
    assignments: [],
  };
  const bar = { key: "object:first", label: "בר" };
  const floor = { key: "object:other", label: "רחבה" };
  const warnings = assessSeating(plan, []);
  const targets = (kind) =>
    seatingWarningTarget(
      warnings.find((w) => w.kind === kind),
      plan,
      {},
    ).targets;
  assert.deepEqual(targets("table_out_of_bounds"), [first]);
  assert.deepEqual(targets("object_out_of_bounds"), [bar]);
  assert.deepEqual(targets("tables_overlap"), [first, second]);
  assert.deepEqual(targets("objects_overlap"), [bar, floor]);
  assert.deepEqual(targets("table_object_overlap"), [first, bar]);
});

test("missing names and removed entities never appear as raw identifiers or dangling links", () => {
  const plan = {
    tables: [],
    objects: [item("bar", " ", 20)],
    assignments: [assign("a", "removed-table", 1, "lost-member")],
  };
  for (const warning of [
    { kind: "unknown_member", memberId: "lost-member" },
    { kind: "group_over_assigned", guestId: "family", excess: 1 },
  ]) {
    const result = seatingWarningTarget(warning, plan, {});
    assert.deepEqual(result.targets, []);
    assert.doesNotMatch(result.label, /lost-member|family|removed-table|undefined/);
  }
  const overlap = { kind: "table_object_overlap", tableId: "removed-table", objectId: "bar" };
  assert.deepEqual(seatingWarningTarget(overlap, plan, {}).targets, [
    { key: "object:bar", label: "פריט באולם" },
  ]);
});
