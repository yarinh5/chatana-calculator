import assert from "node:assert/strict";
import test from "node:test";
import {
  guestTableLabel,
  guestTableNumbers,
  receptionMapFrame,
  receptionMapPlaces,
  receptionSeatDirections,
  receptionTables,
} from "./seating-wedding-day.ts";

const plan = {
  tables: [
    { id: "table-b", number: 8 },
    { id: "table-a", number: 2 },
  ],
  objects: [{ notes: "internal notes must not appear" }],
  assignments: [
    { id: "first", tableId: "table-b", guestId: "group", count: 1 },
    { id: "second", tableId: "table-a", guestId: "group", count: 2 },
    { id: "third", tableId: "table-b", guestId: "group", count: 1 },
  ],
};

test("reception shows unique sorted table numbers for split invitation groups", () => {
  const numbers = guestTableNumbers(plan, ["group", "unassigned"]);
  assert.deepEqual(numbers.group, [2, 8]);
  assert.equal(numbers.unassigned, undefined);
  assert.equal(guestTableLabel(numbers.group), "שולחנות 2, 8");
  assert.equal(guestTableLabel([8]), "שולחן 8");
  assert.equal(guestTableLabel([]), "טרם שובצו לשולחן");
  assert.equal(JSON.stringify(numbers).includes("internal notes"), false);
});

test("reception rejects a stale guest list or broken table references", () => {
  assert.throws(() => guestTableNumbers(plan, ["other"]));
  assert.throws(() => guestTableNumbers(plan, ["group", "group"]));
  assert.throws(() =>
    guestTableNumbers({ ...plan, assignments: [{ ...plan.assignments[0], tableId: "missing" }] }, [
      "group",
    ]),
  );
  assert.throws(() =>
    guestTableNumbers(
      {
        ...plan,
        tables: [
          { id: "table-a", number: 8 },
          { id: "table-b", number: 8 },
        ],
      },
      ["group"],
    ),
  );
});

const groups = [
  { id: "group", group_size: 5 },
  { id: "other", group_size: 2 },
  { id: "unassigned", group_size: 1 },
];
const members = [
  { id: "member-a", guest_id: "group", full_name: "יעל", dietary_notes: "private" },
  { id: "member-b", guest_id: "group", full_name: null },
];
const layout = {
  ...plan,
  tables: [
    { id: "table-b", number: 8, name: "חברים", capacity: 5, notes: "private" },
    { id: "table-a", number: 2, name: "משפחה", capacity: 3, zone: "private" },
  ],
  assignments: [
    { ...plan.assignments[0], memberId: "member-a", seatNumber: 4 },
    { ...plan.assignments[1], memberId: null, seatNumber: null },
    { ...plan.assignments[2], memberId: null, seatNumber: 1 },
    { ...plan.assignments[2], id: "fourth", memberId: "member-b", seatNumber: null },
    {
      ...plan.assignments[1],
      id: "fifth",
      guestId: "other",
      tableId: "table-b",
      memberId: null,
      seatNumber: null,
    },
  ],
};

const versions = new Map([
  ["member-a", "v1"],
  ["member-b", "v2"],
]);

test("the reception close-up keeps the selected table and its ring inside the frame at hall edges", () => {
  const hall = { widthMeters: 50, lengthMeters: 30, shape: "rectangle", unit: "m" };
  for (const [x, y] of [
    [50, 50],
    [2450, 1450],
    [2450, 50],
    [50, 1450],
    [1250, 750],
  ]) {
    const table = { x, y, rotation: 0, shape: "round" };
    const full = receptionMapFrame(hall, table, false);
    const close = receptionMapFrame(hall, table, true);
    assert.ok(full.canMagnify && close.canMagnify);
    assert.ok(
      full.x < 0 && full.y < 0 && full.x + full.width > 2500 && full.y + full.height > 1500,
    );
    assert.ok(close.width < full.width / 3 && close.height < full.height / 3);
    for (const { x: left, y: top, width, height, radius } of [full, close]) {
      assert.ok(radius > 48);
      assert.ok(left < x - radius && left + width > x + radius);
      assert.ok(top < y - radius && top + height > y + radius);
    }
  }
});

test("map bounds follow custom dimensions, rotation and the latest table position", () => {
  const hall = { widthMeters: 24, lengthMeters: 26, shape: "oval", unit: "m" };
  const table = {
    x: 600,
    y: 650,
    widthMeters: 2,
    depthMeters: 4,
    shape: "rectangle",
    rotation: 45,
  };
  const detail = receptionMapFrame(hall, table, true);
  assert.equal(detail.x + detail.width / 2, table.x);
  assert.equal(detail.y + detail.height / 2, table.y);
  assert.ok(detail.radius > Math.hypot(50, 100));
  assert.ok(detail.height > 2 * detail.radius && detail.width > 2 * detail.radius);
  const moved = receptionMapFrame(hall, { ...table, x: 680 }, true);
  assert.equal(moved.x, detail.x + 80);
  const small = { ...hall, widthMeters: 3, lengthMeters: 3 };
  const only = { x: 75, y: 75, shape: "square", rotation: 45 };
  assert.equal(receptionMapFrame(small, only, false).canMagnify, false);
  assert.deepEqual(receptionMapFrame(small, only, true), receptionMapFrame(small, only, false));
});

test("map verification tracks only assigned member revisions and never uses names", () => {
  const signature = (known) => receptionMapPlaces(layout, "group", "table-b", known);
  const current = signature(versions);
  assert.equal(typeof current, "string");
  assert.equal(signature(new Map([...versions, ["other", "v3"]])), current);
  assert.notEqual(signature(new Map([...versions, ["member-a", "v3"]])), current);
  assert.equal(signature(new Map([["member-a", "v1"]])), null);
  assert.equal(signature(null), null);
  assert.equal(typeof receptionMapPlaces(layout, "group", "table-a", null), "string");
});

test("the selected group's table stays current through unrelated changes but not a member or seat move", () => {
  const target = (assignments) =>
    receptionMapPlaces({ ...layout, assignments }, "group", "table-b", versions);
  const initial = target(layout.assignments);
  const [named, elsewhere, anonymous, sibling, unrelated] = layout.assignments;
  assert.doesNotMatch(initial, /private|יעל|חברים/);
  assert.equal(target([{ ...unrelated, count: 1 }, sibling, anonymous, named]), initial);
  assert.equal(target([anonymous, sibling, { ...named, id: "new" }]), initial);
  assert.notEqual(target([anonymous, sibling, { ...named, tableId: "table-a" }]), initial);
  assert.notEqual(target([anonymous, sibling, { ...named, seatNumber: 2 }]), initial);
  assert.notEqual(
    target([
      anonymous,
      { ...sibling, memberId: named.memberId },
      { ...named, memberId: sibling.memberId },
    ]),
    initial,
  );
  assert.notEqual(
    target([anonymous, sibling, named, { ...elsewhere, tableId: "table-b" }]),
    initial,
  );
  assert.notEqual(target([{ ...anonymous, count: 2 }, sibling, named]), initial);
});

test("rotated sides guide just the selected group and changed directions invalidate an open map", () => {
  const rotated = (rotation) => ({
    ...layout,
    tables: [
      {
        ...layout.tables[0],
        shape: "rectangle",
        rotation,
        seatsBySide: { top: 2, right: 0, bottom: 2, left: 1 },
      },
      layout.tables[1],
    ],
    assignments: layout.assignments.map((r) =>
      r.guestId === "other" ? { ...r, seatNumber: 5 } : r,
    ),
  });
  const directions = (angle) => receptionSeatDirections(rotated(angle), "group", "table-b");
  const places = (angle) => receptionMapPlaces(rotated(angle), "group", "table-b", versions);
  assert.deepEqual(directions(90), [
    { seat: 1, angle: 90, direction: "מימין" },
    { seat: 4, angle: 270, direction: "משמאל" },
  ]);
  assert.deepEqual(directions(-270), directions(90));
  assert.notEqual(places(90), places(0));
  assert.equal(places(90), places(-270));
  assert.deepEqual(receptionSeatDirections(layout, "group", "table-b"), []);
});

test("split groups see their own seats, counts and names with whole-table occupancy", () => {
  const result = receptionTables(layout, groups, members);
  assert.deepEqual(result.group, [
    {
      id: "table-a",
      number: 2,
      name: "משפחה",
      capacity: 3,
      occupied: 2,
      count: 2,
      overCapacity: false,
      invalidSeats: false,
      hasMembers: false,
      places: [{ count: 2, seatNumber: null, memberName: null }],
    },
    {
      id: "table-b",
      number: 8,
      name: "חברים",
      capacity: 5,
      occupied: 5,
      count: 3,
      overCapacity: false,
      invalidSeats: false,
      hasMembers: true,
      places: [
        { count: 1, seatNumber: 1, memberName: null },
        { count: 1, seatNumber: 4, memberName: "יעל" },
        { count: 1, seatNumber: null, memberName: null },
      ],
    },
  ]);
  assert.equal(result.unassigned, undefined);
  assert.deepEqual(result.other[0].places, [{ count: 2, seatNumber: null, memberName: null }]);
  assert.equal(result.other[0].occupied, 5);
  assert.doesNotMatch(JSON.stringify(result), /private|notes|member-a|member-b/);
  assert.doesNotMatch(JSON.stringify(result.other), /יעל/);
});

test("missing member access leaves seat numbers visible with no identities", () => {
  const result = receptionTables(layout, groups, null);
  assert.equal(result.group[0].hasMembers, false);
  assert.equal(result.group[1].hasMembers, true);
  assert.equal(result.other[0].hasMembers, false);
  assert.deepEqual(
    result.group[1].places.map((p) => p.seatNumber),
    [1, 4, null],
  );
  assert.ok(result.group[1].places.every((p) => p.memberName === null));
  assert.doesNotMatch(JSON.stringify(result), /private|member-a|יעל/);
  assert.throws(() => receptionTables(layout, groups, []));
  assert.throws(() =>
    receptionTables(layout, groups, [{ ...members[0], guest_id: "other" }, members[1]]),
  );
});

test("a smaller table preserves placements and flags overload and out-of-range seats independently", () => {
  const smaller = { ...layout, tables: [{ ...layout.tables[0], capacity: 3 }, layout.tables[1]] };
  const result = receptionTables(smaller, groups, members);
  assert.equal(result.group[1].overCapacity, true);
  assert.equal(result.other[0].invalidSeats, true);
  assert.equal(result.group[1].places[1].seatNumber, 4);
  const [single] = receptionTables(
    { ...smaller, assignments: [layout.assignments[0]] },
    groups,
    members,
  ).group;
  assert.equal(single.invalidSeats, true);
  assert.equal(single.overCapacity, false);
  const [full] = receptionTables(
    {
      ...smaller,
      assignments: [layout.assignments[1], { ...layout.assignments[4], tableId: "table-a" }],
    },
    groups,
    members,
  ).group;
  assert.equal(full.invalidSeats, false);
  assert.equal(full.overCapacity, true);
});

test("inconsistent assignment references, seats and group totals fail closed", () => {
  const [first, second] = layout.assignments;
  const check = (assignments) => receptionTables({ ...layout, assignments }, groups, null);
  for (const patch of [
    { guestId: "unknown" },
    { tableId: "missing" },
    { count: 0 },
    { count: 1.5 },
    { count: 2 },
    { seatNumber: 0 },
    { seatNumber: -1 },
    { seatNumber: 1.5 },
    { memberId: null, count: 2 },
    { seatNumber: null, count: 2 },
  ])
    assert.throws(() => check([{ ...first, ...patch }]));
  assert.throws(() => check([first, { ...first, id: "new", guestId: "other", memberId: null }]));
  assert.throws(() =>
    check([first, { ...first, id: "new", seatNumber: null, tableId: "table-a" }]),
  );
  assert.throws(() => check([second, { ...second, id: "new", tableId: "table-b", count: 4 }]));
  assert.throws(() => receptionTables(layout, groups, [...members, members[1]]));
  assert.throws(() => receptionTables(layout, [...groups, groups[1]], members));
  assert.throws(() =>
    receptionTables(
      { ...layout, tables: [...layout.tables, { ...layout.tables[0], id: "new" }] },
      groups,
      members,
    ),
  );
  assert.doesNotThrow(() =>
    check([first, { ...first, id: "new", memberId: null, tableId: "table-a" }]),
  );
});

test("large anonymous bookings remain a single allocation without placeholder seats", () => {
  const count = 1_000_000;
  const large = { ...layout, assignments: [{ ...layout.assignments[1], count }] };
  const [table] = receptionTables(large, [{ id: "group", group_size: count }], null).group;
  assert.equal(table.occupied, count);
  assert.deepEqual(table.places, [{ count, seatNumber: null, memberName: null }]);
});
