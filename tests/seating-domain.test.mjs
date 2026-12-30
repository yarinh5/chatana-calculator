import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addSeatingAssignment,
  setSeatingAssignmentMember,
  setSeatingAssignmentNumber,
  splitSeatingAssignment,
  alignSeatingItems,
  assessSeating,
  backgroundPlacement,
  changeHallSettings,
  changeTableCapacity,
  changeTableDimensions,
  changeTableMetadata,
  changeSeatingTableNumber,
  clampTablePosition,
  DEFAULT_HALL,
  findVacantTablePosition,
  hallCanvasSize,
  hallDisplayLength,
  hallMetersFromDisplay,
  isTableInsideHall,
  nextSeatingTableNumber,
  pinchSeatingViewport,
  seatDiagramPosition,
  seatSideRanges,
  seatingOccupancyState,
  seatingPrintBounds,
  seatingTableLabel,
  SEATING_GRID_STEP,
  snapHallPoint,
  snapTablePosition,
  tableDimensions,
  translateSeatingItems,
} from "../src/lib/seating-domain.ts";

test("a custom rectangle numbers clockwise before rotation, skipping empty sides", () => {
  const sides = { top: 4, right: 0, bottom: 3, left: 1 };
  assert.deepEqual(
    seatSideRanges(sides).map((r) => [r.side, r.first, r.last]),
    [
      ["top", 1, 4],
      ["bottom", 5, 7],
      ["left", 8, 8],
    ],
  );
  const positions = Array.from({ length: 8 }, (_, i) =>
    seatDiagramPosition("rectangle", i + 1, 8, sides),
  );
  assert.deepEqual(positions[0], { x: -57, y: -65 });
  assert.deepEqual(positions[3], { x: 57, y: -65 });
  assert.ok(positions[4].x > 0 && positions[6].x < 0 && positions[4].y === 65);
  assert.ok(positions[7].x === -105 && positions[7].y === 0);
  const rightOnly = { top: 0, right: 22, bottom: 0, left: 0 };
  const short = Array.from({ length: 22 }, (_, i) =>
    seatDiagramPosition("rectangle", i + 1, 22, rightOnly),
  );
  assert.equal(new Set(short.map((p) => p.y)).size, 22);
  assert.ok(short.every((p, i) => p.x === 105 && (!i || p.y > short[i - 1].y)));
  assert.throws(() => seatDiagramPosition("square", 1, 8, sides));
  assert.throws(() => seatDiagramPosition("rectangle", 1, 9, sides));
});

test("capacity and custom sides change together without discarding assignments", () => {
  const sides = { top: 4, right: 0, bottom: 4, left: 0 };
  const table = { id: "t", shape: "rectangle", capacity: 8, seatsBySide: sides };
  const plan = {
    tables: [table],
    assignments: [{ tableId: "t", count: 1, seatNumber: 8 }],
    objects: [],
  };
  assert.throws(() => changeTableCapacity(plan, "t", 7));
  assert.throws(() =>
    changeTableCapacity({ ...plan, tables: [{ ...table, locked: true }] }, "t", 8, null),
  );
  const resized = changeTableCapacity(plan, "t", 7, { ...sides, top: 3 });
  assert.deepEqual(resized.assignments, plan.assignments);
  assert.equal(resized.tables[0].seatsBySide.top, 3);
  assert.equal(resized.tables[0].capacity, 7);
  const reset = changeTableCapacity(resized, "t", 7, null);
  assert.ok(!("seatsBySide" in reset.tables[0]));
  assert.deepEqual(reset.assignments, plan.assignments);
  assert.equal(table.seatsBySide.top, 4);
});

test("distinguishes empty, partly occupied, full and over-capacity tables", () => {
  assert.equal(seatingOccupancyState(0, 10), "empty");
  assert.equal(seatingOccupancyState(5, 10), "partial");
  assert.equal(seatingOccupancyState(10, 10), "full");
  assert.equal(seatingOccupancyState(10, 8), "over");
});

test("print bounds keep a resized hall, rotated tables and objects in the same drawing", () => {
  const table = { id: "t", shape: "rectangle", rotation: 90, x: 925, y: 550, zone: "חברים" };
  const object = { kind: "zone", x: -80, y: -25, width: 120, height: 40, rotation: 90 };
  const plan = { tables: [table], objects: [object], assignments: [] };
  const smaller = changeHallSettings(plan, { ...DEFAULT_HALL, widthMeters: 8, lengthMeters: 5 });
  assert.equal(isTableInsideHall(table, smaller.hall), false);
  const bounds = seatingPrintBounds(smaller);
  // Former fixed 70-unit padding ended at x=470, y=320 and clipped this table.
  assert.ok(bounds.x <= -40 && bounds.y <= -65);
  assert.ok(bounds.x + bounds.width >= 925 + 42);
  assert.ok(bounds.y + bounds.height >= 550 + 65);
  assert.deepEqual(smaller.tables, [table]);
  const empty = seatingPrintBounds({ tables: [], objects: [], assignments: [] });
  const hall = hallCanvasSize(DEFAULT_HALL);
  assert.ok(empty.x < 0 && empty.y < 0);
  assert.ok(empty.width + empty.x > hall.width && empty.height + empty.y > hall.height);
});

test("new table placement avoids earlier tables for every shape", () => {
  const shapes = ["round", "square", "rectangle"];
  let plan = { tables: [], objects: [], assignments: [], hall: DEFAULT_HALL };
  for (const [index, shape] of shapes.entries()) {
    const table = {
      id: `new-${shape}`,
      number: index + 1,
      name: "",
      shape,
      capacity: 10,
      x: 500,
      y: 325,
      rotation: 0,
      locked: false,
      widthMeters: shape === "rectangle" ? 2.6 : 1.92,
      depthMeters: shape === "rectangle" ? 1.68 : 1.92,
    };
    const position = findVacantTablePosition(plan, table, { x: 500, y: 325 }, false);
    plan = { ...plan, tables: [...plan.tables, { ...table, ...position }] };
    assert.equal(
      assessSeating(plan, []).some((warning) => warning.kind === "tables_overlap"),
      false,
    );
  }
  assert.deepEqual(
    plan.tables.map((table) => table.number),
    [1, 2, 3],
  );
  assert.deepEqual(plan.tables[0].x, 500);
});

test("duplicate placement finds a free nearby location without moving source", () => {
  const source = {
    id: "source",
    number: 1,
    name: "",
    shape: "round",
    capacity: 10,
    x: 500,
    y: 325,
    rotation: 0,
    locked: true,
    widthMeters: 1.92,
    depthMeters: 1.92,
  };
  const plan = { tables: [source], objects: [], assignments: [], hall: DEFAULT_HALL };
  const duplicate = { ...source, id: "copy", number: 2, locked: false };
  const location = findVacantTablePosition(plan, duplicate, { x: 530, y: 355 }, true);
  assert.equal(location.x % SEATING_GRID_STEP, 0);
  assert.equal(location.y % SEATING_GRID_STEP, 0);
  assert.deepEqual(plan.tables, [source]);
  assert.equal(
    assessSeating({ ...plan, tables: [source, { ...duplicate, ...location }] }, []).some(
      (warning) => warning.kind === "tables_overlap",
    ),
    false,
  );
});

test("placement respects snapping and keeps a precise preferred point when snap is off", () => {
  const table = {
    id: "t",
    number: 1,
    name: "",
    shape: "square",
    capacity: 8,
    x: 533,
    y: 327,
    rotation: 0,
    locked: false,
    widthMeters: 1.92,
    depthMeters: 1.92,
  };
  const plan = { tables: [], objects: [], assignments: [], hall: DEFAULT_HALL };
  assert.deepEqual(findVacantTablePosition(plan, table, { x: 533, y: 327 }, false), {
    x: 533,
    y: 327,
  });
  assert.deepEqual(findVacantTablePosition(plan, table, { x: 533, y: 327 }, true), {
    x: 525,
    y: 325,
  });
});

test("placement avoids physical objects but permits decorative zones", () => {
  const table = {
    id: "new",
    number: 1,
    name: "",
    shape: "round",
    capacity: 8,
    x: 500,
    y: 325,
    rotation: 0,
    locked: false,
    widthMeters: 1.92,
  };
  const object = {
    id: "stage",
    kind: "stage",
    label: "במה",
    x: 450,
    y: 275,
    width: 100,
    height: 100,
    rotation: 0,
    locked: true,
  };
  const plan = { tables: [], objects: [object], assignments: [], hall: DEFAULT_HALL };
  const location = findVacantTablePosition(plan, table, { x: 500, y: 325 }, false);
  assert.equal(
    assessSeating({ ...plan, tables: [{ ...table, ...location }] }, []).some(
      (warning) => warning.kind === "table_object_overlap",
    ),
    false,
  );
  const zone = { ...object, kind: "zone" };
  assert.deepEqual(
    findVacantTablePosition({ ...plan, objects: [zone] }, table, { x: 500, y: 325 }, false),
    { x: 500, y: 325 },
  );
});

test("no available table location throws without mutating a full or too-small hall", () => {
  const table = {
    id: "first",
    number: 1,
    name: "",
    shape: "round",
    capacity: 8,
    x: 50,
    y: 50,
    rotation: 0,
    locked: false,
    widthMeters: 1.92,
  };
  const full = {
    tables: [table],
    objects: [],
    assignments: [],
    hall: { ...DEFAULT_HALL, widthMeters: 2, lengthMeters: 2 },
  };
  const before = JSON.stringify(full);
  assert.throws(
    () =>
      findVacantTablePosition(full, { ...table, id: "second", number: 2 }, { x: 50, y: 50 }, false),
    /אין מקום פנוי/,
  );
  assert.equal(JSON.stringify(full), before);
  assert.throws(
    () =>
      findVacantTablePosition(
        { ...full, tables: [], hall: { ...DEFAULT_HALL, widthMeters: 1, lengthMeters: 1 } },
        table,
        { x: 25, y: 25 },
        false,
      ),
    /אינו נכנס/,
  );
});

test("table numbers stay stable through deletion, replacement and custom labels", () => {
  const table = (id, number, name = "") => ({
    id,
    number,
    name,
    shape: "round",
    capacity: 8,
    x: 100,
    y: 100,
    rotation: 0,
    locked: false,
  });
  const first = table("first", 1);
  const second = table("second", 2, "משפחה");
  const afterDelete = { tables: [second], objects: [], assignments: [] };
  assert.equal(nextSeatingTableNumber([first, second]), 3);
  assert.equal(nextSeatingTableNumber(afterDelete.tables), 3);
  assert.equal(seatingTableLabel(second), "שולחן 2 · משפחה");

  const renumbered = changeSeatingTableNumber(afterDelete, second.id, 5);
  assert.equal(renumbered.tables[0].number, 5);
  assert.equal(renumbered.tables[0].name, "משפחה");
  assert.equal(seatingTableLabel(renumbered.tables[0]), "שולחן 5 · משפחה");
  assert.equal(nextSeatingTableNumber(renumbered.tables), 6);
  assert.equal(second.number, 2);
  assert.throws(
    () => changeSeatingTableNumber({ ...afterDelete, tables: [first, second] }, "second", 1),
    /כבר בשימוש/,
  );
  assert.throws(() => changeSeatingTableNumber(afterDelete, "second", 0), /חיובי ושלם/);
  assert.throws(() => nextSeatingTableNumber([second, table("other", 2)]), /ייחודיים/);
});

test("legacy generated names follow a number edit without duplicating the displayed label", () => {
  const table = {
    id: "legacy",
    number: 1,
    name: "שולחן 1",
    shape: "round",
    capacity: 8,
    x: 100,
    y: 100,
    rotation: 0,
    locked: false,
  };
  const plan = { tables: [table], objects: [], assignments: [] };
  const changed = changeSeatingTableNumber(plan, "legacy", 4);
  assert.equal(changed.tables[0].name, "שולחן 4");
  assert.equal(seatingTableLabel(changed.tables[0]), "שולחן 4");
  assert.equal(seatingTableLabel({ ...table, name: "" }), "שולחן 1");
  assert.throws(
    () => changeSeatingTableNumber({ ...plan, tables: [{ ...table, locked: true }] }, "legacy", 4),
    /נעול/,
  );
});

test("optional table zone and notes preserve geometry and assignments", () => {
  const table = {
    id: "t",
    name: "שולחן 1",
    shape: "round",
    capacity: 8,
    x: 160,
    y: 120,
    rotation: 30,
    locked: false,
  };
  const assignment = {
    id: "a",
    tableId: "t",
    guestId: "g",
    memberId: null,
    count: 2,
    seatNumber: null,
  };
  const plan = { tables: [table], objects: [], assignments: [assignment] };
  const updated = changeTableMetadata(plan, "t", {
    zone: "  משפחת הכלה  ",
    notes: "  ליד הכניסה  ",
  });
  assert.equal(updated.tables[0].zone, "משפחת הכלה");
  assert.equal(updated.tables[0].notes, "ליד הכניסה");
  assert.equal(updated.tables[0].x, table.x);
  assert.equal(updated.tables[0].rotation, table.rotation);
  assert.equal(updated.assignments, plan.assignments);
  assert.equal(plan.tables[0].zone, undefined);
  assert.equal(
    changeTableMetadata(updated, "t", { zone: "משפחת הכלה", notes: "ליד הכניסה" }),
    updated,
  );
  const cleared = changeTableMetadata(updated, "t", { zone: " ", notes: "" });
  assert.equal(cleared.tables[0].zone, undefined);
  assert.equal(cleared.tables[0].notes, undefined);
});

test("locked or missing table cannot change local metadata", () => {
  const table = {
    id: "t",
    name: "נעול",
    shape: "round",
    capacity: 8,
    x: 100,
    y: 100,
    rotation: 0,
    locked: true,
  };
  const plan = { tables: [table], objects: [], assignments: [] };
  assert.throws(() => changeTableMetadata(plan, "t", { zone: "א", notes: "ב" }), /נעול/);
  assert.throws(() => changeTableMetadata(plan, "missing", { zone: "א", notes: "ב" }), /לא נמצא/);
  assert.equal(plan.tables[0].zone, undefined);
});

test("legacy table dimensions and drawing bounds remain unchanged", () => {
  const base = { id: "t", name: "ישן", capacity: 8, x: 100, y: 100, rotation: 0, locked: false };
  assert.deepEqual(tableDimensions({ ...base, shape: "round" }), { width: 96, height: 96 });
  assert.deepEqual(tableDimensions({ ...base, shape: "square" }), { width: 96, height: 84 });
  assert.deepEqual(tableDimensions({ ...base, shape: "rectangle" }), { width: 130, height: 84 });
  assert.deepEqual(tableDimensions({ ...base, shape: "square", widthMeters: 2, depthMeters: 3 }), {
    width: 100,
    height: 100,
  });
  assert.deepEqual(tableDimensions({ ...base, shape: "round", widthMeters: 2, depthMeters: 3 }), {
    width: 100,
    height: 100,
  });
});

test("feet display rounds identically before unchanged blur comparison", () => {
  const table = {
    id: "t",
    name: "עגול",
    shape: "round",
    capacity: 8,
    x: 100,
    y: 100,
    rotation: 0,
    locked: false,
  };
  const storedDisplay = hallDisplayLength(tableDimensions(table).width / 50, "ft");
  const initialDraft = String(storedDisplay);
  assert.equal(storedDisplay, 6.3);
  assert.equal(Number(initialDraft), storedDisplay);
  assert.notEqual(hallMetersFromDisplay(Number(initialDraft), "ft"), 1.92);
});

test("editing dimensions respects shape, preserves assignments, and validates inputs", () => {
  const base = { id: "t", name: "שולחן", capacity: 8, x: 150, y: 150, rotation: 0, locked: false };
  const assignment = {
    id: "a",
    tableId: "t",
    guestId: "g",
    memberId: null,
    count: 2,
    seatNumber: null,
  };
  for (const shape of ["round", "square", "rectangle"]) {
    const plan = { tables: [{ ...base, shape }], objects: [], assignments: [assignment] };
    const resized = changeTableDimensions(plan, "t", 2.4, 1.2);
    assert.deepEqual(tableDimensions(resized.tables[0]), {
      width: 120,
      height: shape === "rectangle" ? 60 : 120,
    });
    assert.equal(resized.tables[0].x, 150);
    assert.equal(resized.assignments, plan.assignments);
    assert.equal(plan.tables[0].widthMeters, undefined);
  }
  const plan = { tables: [{ ...base, shape: "round" }], objects: [], assignments: [] };
  assert.throws(() => changeTableDimensions(plan, "t", 0), /חיוביים/);
  assert.throws(() => changeTableDimensions(plan, "t", Infinity), /חיוביים/);
  assert.throws(() => changeTableDimensions(plan, "missing", 2), /לא נמצא/);
  assert.throws(
    () => changeTableDimensions({ ...plan, tables: [{ ...plan.tables[0], locked: true }] }, "t", 2),
    /נעול/,
  );
});

test("resized table bounds account for size and rotation without moving assignments", () => {
  const hall = { widthMeters: 6, lengthMeters: 6, unit: "m", shape: "rectangle" };
  const table = {
    id: "t",
    name: "ארוך",
    shape: "rectangle",
    capacity: 10,
    x: 150,
    y: 250,
    rotation: 0,
    locked: false,
  };
  const plan = { tables: [table], objects: [], assignments: [], hall };
  const resized = changeTableDimensions(plan, "t", 2.5, 0.5);
  assert.equal(isTableInsideHall(resized.tables[0], hall), true);
  const rotated = { ...resized.tables[0], rotation: 45 };
  assert.equal(isTableInsideHall(rotated, hall), false);
  assert.ok(
    assessSeating({ ...resized, tables: [rotated] }, []).some(
      (warning) => warning.kind === "table_out_of_bounds",
    ),
  );
  const oversized = changeTableDimensions(plan, "t", 8, 2);
  assert.equal(isTableInsideHall(oversized.tables[0], hall), false);
  assert.equal(plan.tables[0].widthMeters, undefined);
});

test("alignment uses visible bounds across tables and objects while keeping locks fixed", () => {
  const table = (id, x, y, locked = false) => ({
    id,
    name: id,
    shape: "round",
    capacity: 8,
    x,
    y,
    rotation: 0,
    locked,
  });
  const object = {
    id: "stage",
    kind: "stage",
    label: "במה",
    x: 400,
    y: 100,
    width: 100,
    height: 80,
    rotation: 0,
    locked: false,
  };
  const plan = {
    tables: [table("first", 100, 100), table("locked", 300, 100, true)],
    objects: [object],
    assignments: [],
  };
  const aligned = alignSeatingItems(plan, ["table:first", "table:locked", "object:stage"], "left");
  assert.equal(aligned.tables[0].x, 100);
  assert.equal(aligned.tables[1].x, 300);
  assert.equal(aligned.objects[0].x, 52); // visible edge includes the object's 2-unit stroke
  assert.equal(plan.objects[0].x, 400);
  assert.equal(aligned.assignments, plan.assignments);
});

test("alignment rejects an oval-boundary failure atomically and requires two movable items", () => {
  const table = (id, x, y, locked = false) => ({
    id,
    name: id,
    shape: "round",
    capacity: 8,
    x,
    y,
    rotation: 0,
    locked,
  });
  const plan = {
    tables: [table("a", 80, 250), table("b", 300, 400), table("lock", 250, 250, true)],
    objects: [],
    assignments: [],
    hall: { widthMeters: 10, lengthMeters: 10, unit: "m", shape: "oval" },
  };
  assert.throws(() => alignSeatingItems(plan, ["table:a", "table:b"], "left"), /לא השתנו/);
  assert.deepEqual(
    plan.tables.map(({ x, y }) => [x, y]),
    [
      [80, 250],
      [300, 400],
      [250, 250],
    ],
  );
  assert.throws(() => alignSeatingItems(plan, ["table:a", "table:lock"], "top"), /לפחות שני/);
});

test("optional grid snaps the common alignment line rather than separating differently sized items", () => {
  const round = {
    id: "r",
    name: "עגול",
    shape: "round",
    capacity: 8,
    x: 243,
    y: 100,
    rotation: 0,
    locked: false,
  };
  const square = { ...round, id: "s", name: "מרובע", shape: "square", x: 400 };
  const plan = { tables: [round, square], objects: [], assignments: [] };
  const aligned = alignSeatingItems(plan, ["table:r", "table:s"], "left", true);
  assert.equal(aligned.tables[0].x, 250);
  assert.equal(aligned.tables[1].x, 250);
  assert.equal(aligned.tables[0].y, 100);
});

test("group translation preserves relative spacing and locks in one immutable plan", () => {
  const table = (id, x, locked = false) => ({
    id,
    name: id,
    shape: "round",
    capacity: 8,
    x,
    y: 150,
    rotation: 0,
    locked,
  });
  const object = {
    id: "bar",
    kind: "bar",
    label: "בר",
    x: 300,
    y: 160,
    width: 100,
    height: 60,
    rotation: 0,
    locked: false,
  };
  const plan = {
    tables: [table("a", 100), table("locked", 200, true)],
    objects: [object],
    assignments: [
      { id: "one", tableId: "a", guestId: "g", memberId: null, count: 1, seatNumber: null },
    ],
  };
  const moved = translateSeatingItems(plan, ["table:a", "table:locked", "object:bar"], 20, 15);
  assert.equal(moved.tables[0].x, 120);
  assert.equal(moved.tables[0].y, 165);
  assert.equal(moved.tables[1], plan.tables[1]);
  assert.equal(moved.objects[0].x, 320);
  assert.equal(moved.objects[0].y, 175);
  assert.equal(moved.assignments, plan.assignments);
  assert.equal(plan.tables[0].x, 100);
});

test("group translation rejects boundary failures without moving any item", () => {
  const table = (id, x) => ({
    id,
    name: id,
    shape: "round",
    capacity: 8,
    x,
    y: 100,
    rotation: 0,
    locked: false,
  });
  const plan = { tables: [table("a", 100), table("b", 930)], objects: [], assignments: [] };
  assert.throws(() => translateSeatingItems(plan, ["table:a", "table:b"], 30, 0), /לא השתנו/);
  assert.deepEqual(
    plan.tables.map((item) => item.x),
    [100, 930],
  );
  assert.throws(() => translateSeatingItems(plan, ["table:a"], Number.NaN, 0), /אינו תקין/);
});

test("group snap applies one delta to every item", () => {
  const table = (id, x) => ({
    id,
    name: id,
    shape: "round",
    capacity: 8,
    x,
    y: 100,
    rotation: 0,
    locked: false,
  });
  const plan = { tables: [table("a", 112), table("b", 209)], objects: [], assignments: [] };
  const moved = translateSeatingItems(plan, ["table:a", "table:b"], 11, 0, true);
  assert.deepEqual(
    moved.tables.map((item) => item.x),
    [125, 222],
  );
  assert.equal(moved.tables[1].x - moved.tables[0].x, 97);
  const vertical = translateSeatingItems(plan, ["table:a", "table:b"], 0, 10, true);
  assert.deepEqual(
    vertical.tables.map((item) => item.x),
    [112, 209],
  );
  assert.equal(translateSeatingItems(plan, ["table:a"], 0, 0, true), plan);
});

test("seat positions follow round, square and rectangular table edges", () => {
  const round = [1, 2, 3, 4].map((seat) => seatDiagramPosition("round", seat, 4));
  for (const [point, expected] of round.map((point, index) => [
    point,
    [
      [0, -96],
      [96, 0],
      [0, 96],
      [-96, 0],
    ][index],
  ])) {
    assert.ok(Math.abs(point.x - expected[0]) < 1e-10);
    assert.ok(Math.abs(point.y - expected[1]) < 1e-10);
  }
  assert.deepEqual(seatDiagramPosition("square", 1, 4), { x: 0, y: -85 });
  assert.deepEqual(seatDiagramPosition("square", 2, 4), { x: 85, y: 0 });
  assert.deepEqual(seatDiagramPosition("rectangle", 1, 4), { x: 0, y: -65 });
  assert.deepEqual(seatDiagramPosition("rectangle", 2, 4), { x: 105, y: 0 });
  assert.notDeepEqual(
    seatDiagramPosition("rectangle", 2, 8),
    seatDiagramPosition("rectangle", 3, 8),
  );
  assert.throws(() => seatDiagramPosition("round", 0, 8), /אינם תקינים/);
  assert.throws(() => seatDiagramPosition("square", 9, 8), /אינם תקינים/);
  assert.throws(() => seatDiagramPosition("rectangle", 1, 0), /אינם תקינים/);
});

test("large table retains exact numbered seats without enumerating capacity in the domain", () => {
  const largeTable = {
    id: "large-table",
    name: "אולם גדול",
    shape: "round",
    capacity: 100000,
    x: 100,
    y: 100,
    rotation: 0,
    locked: false,
  };
  const plan = { tables: [largeTable], objects: [], assignments: [] };
  const guests = [{ id: "group-large", groupSize: 1, memberIds: ["member-large"] }];
  const assigned = addSeatingAssignment(plan, guests, {
    id: "assignment-large",
    tableId: largeTable.id,
    guestId: "group-large",
    memberId: "member-large",
    count: 1,
    seatNumber: 99999,
  });
  assert.equal(assigned.assignments[0].seatNumber, 99999);
  assert.equal(
    assessSeating(assigned, guests).some((warning) => warning.kind === "invalid_seat"),
    false,
  );
  assert.throws(
    () =>
      addSeatingAssignment(plan, guests, {
        ...assigned.assignments[0],
        seatNumber: 100001,
      }),
    /מספר מושב לא תקין/,
  );
});

test("two-finger zoom keeps the hall point under the gesture center", () => {
  const view = { x: 0, y: 0, width: 1000, height: 650 };
  const rect = { left: 0, top: 0, width: 1000, height: 650 };
  const zoomed = pinchSeatingViewport(
    view,
    rect,
    [
      { x: 450, y: 325 },
      { x: 550, y: 325 },
    ],
    [
      { x: 400, y: 325 },
      { x: 600, y: 325 },
    ],
    DEFAULT_HALL,
  );
  assert.deepEqual(zoomed, { x: 250, y: 162.5, width: 500, height: 325 });
  assert.deepEqual(view, { x: 0, y: 0, width: 1000, height: 650 });
});

test("two-finger pan moves the viewport without changing zoom, with safe gesture bounds", () => {
  const view = { x: 0, y: 0, width: 1000, height: 650 };
  const rect = { left: 0, top: 0, width: 1000, height: 650 };
  const moved = pinchSeatingViewport(
    view,
    rect,
    [
      { x: 450, y: 325 },
      { x: 550, y: 325 },
    ],
    [
      { x: 500, y: 325 },
      { x: 600, y: 325 },
    ],
    DEFAULT_HALL,
  );
  assert.deepEqual(moved, { x: -50, y: 0, width: 1000, height: 650 });
  assert.equal(
    pinchSeatingViewport(
      view,
      rect,
      [
        { x: 0, y: 0 },
        { x: 0, y: 0 },
      ],
      [
        { x: 1, y: 0 },
        { x: 2, y: 0 },
      ],
      DEFAULT_HALL,
    ),
    view,
  );
  const extremeZoom = pinchSeatingViewport(
    view,
    rect,
    [
      { x: 450, y: 325 },
      { x: 550, y: 325 },
    ],
    [
      { x: -5000, y: 325 },
      { x: 6000, y: 325 },
    ],
    DEFAULT_HALL,
  );
  assert.equal(extremeZoom.width, 250);
  assert.equal(extremeZoom.height, 162.5);
  assert.equal(
    pinchSeatingViewport(
      view,
      rect,
      [
        { x: 450, y: 325 },
        { x: 550, y: 325 },
      ],
      [
        { x: Number.NaN, y: 325 },
        { x: 600, y: 325 },
      ],
      DEFAULT_HALL,
    ),
    view,
  );
});

test("snap uses hall coordinates independent of the current viewport", () => {
  assert.equal(SEATING_GRID_STEP, 25);
  assert.deepEqual(snapHallPoint(61, 89), { x: 50, y: 100 });
  assert.deepEqual(snapHallPoint(61, 89, 10), { x: 60, y: 90 });
  assert.throws(() => snapHallPoint(Number.NaN, 89), /אינו תקין/);
  assert.throws(() => snapHallPoint(61, 89, 0), /אינו תקין/);
});

test("new table snaps when it fits and never crosses rectangular or oval hall bounds", () => {
  const desired = {
    id: "snap-table",
    name: "שולחן",
    shape: "round",
    capacity: 8,
    x: 73,
    y: 111,
    rotation: 0,
    locked: false,
  };
  const snapped = snapTablePosition(desired, desired.x, desired.y);
  assert.deepEqual(snapped, { x: 75, y: 100 });
  assert.equal(isTableInsideHall({ ...desired, ...snapped }), true);

  const rectangleEdge = snapTablePosition(desired, 999, 650);
  assert.deepEqual(rectangleEdge, { x: 950, y: 600 });
  assert.equal(isTableInsideHall({ ...desired, ...rectangleEdge }), true);

  const oval = { ...DEFAULT_HALL, shape: "oval" };
  const ovalEdge = snapTablePosition(desired, 999, 325, oval);
  assert.equal(isTableInsideHall({ ...desired, ...ovalEdge }, oval), true);
  assert.ok(ovalEdge.x <= 950);
  assert.equal(
    isTableInsideHall({ ...desired, ...snapHallPoint(ovalEdge.x, ovalEdge.y) }, oval),
    false,
  );
  assert.throws(
    () => snapTablePosition(desired, 25, 25, { ...oval, widthMeters: 1, lengthMeters: 1 }),
    /אינו נכנס למידות האולם/,
  );
});

const table = {
  id: "t1",
  name: "משפחה",
  shape: "round",
  capacity: 3,
  x: 100,
  y: 100,
  rotation: 0,
  locked: false,
};
const guests = [
  { id: "g1", groupSize: 2, memberIds: ["m1"] },
  { id: "g2", groupSize: 2, memberIds: ["m2", "m3"] },
];
const empty = { tables: [table], objects: [], assignments: [] };
const slot = (id, guestId, count, memberId = null, seatNumber = null) => ({
  id,
  tableId: "t1",
  guestId,
  memberId,
  count,
  seatNumber,
});

test("assigns a group and a named member without exceeding group or table capacity", () => {
  const one = addSeatingAssignment(empty, guests, slot("a", "g1", 2));
  const two = addSeatingAssignment(one, guests, slot("b", "g2", 1, "m2", 3));
  assert.equal(two.assignments.length, 2);
  assert.deepEqual(assessSeating(two, guests), []);
  assert.throws(
    () => addSeatingAssignment(two, guests, slot("c", "g2", 1, "m3")),
    /אין מספיק מקומות/,
  );
  assert.equal(one.assignments.length, 1);
});

test("blocks duplicate named participant and group over-assignment", () => {
  const one = addSeatingAssignment(empty, guests, slot("a", "g1", 1, "m1", 1));
  assert.throws(() => addSeatingAssignment(one, guests, slot("b", "g1", 1, "m1", 2)), /כבר שובץ/);
  assert.throws(() => addSeatingAssignment(one, guests, slot("b", "g1", 2)), /חורגת/);
  assert.throws(
    () => addSeatingAssignment(one, guests, slot("b", "g2", 1, "m2", 1)),
    /המושב כבר תפוס/,
  );
});

test("capacity reduction preserves assignments and exposes a repair warning", () => {
  const occupied = addSeatingAssignment(empty, guests, slot("a", "g1", 2));
  const reduced = changeTableCapacity(occupied, "t1", 1);
  assert.equal(reduced.assignments.length, 1);
  assert.deepEqual(assessSeating(reduced, guests), [
    { kind: "over_capacity", tableId: "t1", excess: 1 },
  ]);
});

test("naming an existing place at full capacity keeps the other seats and the group's total", () => {
  const family = [{ id: "g1", groupSize: 3, memberIds: ["m1", "m2"] }];
  const original = slot("named", "g1", 1, "m1", 1);
  const block = slot("family", "g1", 2);
  const plan = { ...empty, assignments: [original, block] };
  const before = structuredClone(plan);
  const next = setSeatingAssignmentMember(plan, family, block.id, "m2", () => "new");
  assert.deepEqual(next.assignments, [
    original,
    { ...block, count: 1 },
    slot("new", "g1", 1, "m2"),
  ]);
  assert.deepEqual(plan, before);
  assert.deepEqual(assessSeating(next, family), []);
  assert.throws(
    () => setSeatingAssignmentMember(plan, family, block.id, "m2", () => "family"),
    /כפול/,
  );
});

test("an unnamed family can number one place at a time at a full table without adding a guest", () => {
  const family = [{ id: "g1", groupSize: 3 }];
  const plan = { ...empty, assignments: [slot("party", "g1", 3)] };
  const before = structuredClone(plan);
  const first = setSeatingAssignmentNumber(plan, family, "party", 2, () => "seat-a");
  const second = setSeatingAssignmentNumber(first, family, "party", 1, () => "seat-b");
  const change = (p, id, number) =>
    setSeatingAssignmentNumber(p, family, id, number, () => assert.fail("single place changed id"));
  const last = change(second, "party", 3);
  assert.deepEqual(last.assignments, [
    slot("seat-a", "g1", 1, null, 2),
    slot("seat-b", "g1", 1, null, 1),
    slot("party", "g1", 1, null, 3),
  ]);
  const cleared = change(last, "party", null);
  assert.equal(cleared.assignments.find((a) => a.id === "party").seatNumber, null);
  assert.deepEqual(change(cleared, "party", 3), last);
  assert.deepEqual(assessSeating(last, family), []);
  assert.deepEqual(plan, before);
});

test("seat numbering respects reserved numbers, valid capacity, table locks and member identity", () => {
  const group = slot("pair", "g1", 2);
  const named = slot("person", "g2", 1, "m2", 1);
  const plan = { ...empty, assignments: [group, named] };
  const before = structuredClone(plan);
  const choose = (seat, patch = {}) =>
    setSeatingAssignmentNumber({ ...plan, ...patch }, guests, group.id, seat, () => "chair");
  assert.throws(() => choose(1), /תפוס/);
  for (const invalid of [0, 1.5, 4, NaN]) assert.throws(() => choose(invalid), /לא תקין/);
  assert.throws(() => choose(2, { tables: [{ ...table, locked: true }] }), /נעול/);
  assert.throws(() => choose(2, { assignments: [] }));
  assert.equal(choose(null).assignments, plan.assignments);
  const next = setSeatingAssignmentNumber(plan, guests, named.id, 2, () => assert.fail());
  assert.deepEqual(
    next.assignments.find((a) => a.id === named.id),
    { ...named, seatNumber: 2 },
  );
  assert.deepEqual(plan, before);
});

test("a single place keeps its seat and id when naming, clearing and reassigning it", () => {
  const fixed = slot("chair", "g2", 1, null, 3);
  const plan = { ...empty, assignments: [fixed] };
  const change = (current, member) =>
    setSeatingAssignmentMember(current, guests, fixed.id, member, () =>
      assert.fail("unexpected new row"),
    );
  const named = change(plan, "m2");
  assert.deepEqual(named.assignments, [{ ...fixed, memberId: "m2" }]);
  assert.throws(() => change(named, "m3"));
  const cleared = change(named, null);
  assert.deepEqual(cleared, plan);
  assert.deepEqual(change(cleared, "m3").assignments, [{ ...fixed, memberId: "m3" }]);
  assert.throws(() => change(cleared, null));
});

test("an existing place cannot bypass member identity, capacity, or lock checks", () => {
  const plan = { ...empty, assignments: [slot("group", "g2", 1), slot("named", "g2", 1, "m2")] };
  const before = structuredClone(plan);
  const change = (patch, member = "m3", groups = guests) =>
    setSeatingAssignmentMember({ ...plan, ...patch }, groups, "group", member, () => "new");
  assert.throws(() => change({}, "m1"), /אינו שייך/);
  assert.throws(() => change({}, "m2"), /כבר שובץ/);
  assert.throws(() => change({}, ""));
  assert.throws(() => change({}, "m3", [{ id: "g2", groupSize: 2 }]), /אינו שייך/);
  assert.throws(() => change({ tables: [{ ...table, locked: true }] }), /נעול/);
  assert.throws(() => change({ tables: [{ ...table, capacity: 1 }] }), /אין מספיק/);
  assert.throws(() => change({}, "m3", [{ ...guests[1], groupSize: 1 }]), /חורגת/);
  assert.throws(() => change({ assignments: [] }));
  assert.deepEqual(plan, before);
});

test("a partial release keeps the original group id, named seat, and other tables unchanged", () => {
  const plan = {
    ...empty,
    tables: [
      { ...table, capacity: 3 },
      { ...table, id: "other" },
    ],
    assignments: [
      slot("member", "g1", 1, "m1", 1),
      slot("family", "g1", 4),
      { ...slot("other-seat", "g2", 1), tableId: "other" },
    ],
  };
  const before = structuredClone(plan);
  const current = [{ ...guests[0], groupSize: 3 }, guests[1]];
  const next = splitSeatingAssignment(plan, current, "family", 2, null);
  assert.deepEqual(next.assignments, [
    plan.assignments[0],
    slot("family", "g1", 2),
    plan.assignments[2],
  ]);
  assert.deepEqual(
    assessSeating(next, current).filter(
      (w) => w.kind === "over_capacity" || w.kind === "group_over_assigned",
    ),
    [],
  );
  assert.deepEqual(plan, before);
});

test("split transfer checks the new table before applying either side of the move", () => {
  const plan = {
    ...empty,
    tables: [
      table,
      { ...table, id: "other", capacity: 1 },
      { ...table, id: "locked", locked: true },
    ],
    assignments: [slot("family", "g1", 3)],
  };
  const groups = [{ ...guests[0], groupSize: 3 }];
  const target = { tableId: "other", id: "split" };
  const change = (count, dest) => splitSeatingAssignment(plan, groups, "family", count, dest);
  const original = structuredClone(plan);
  assert.throws(() => change(2, target), /אין מספיק מקומות/);
  assert.throws(() => change(1, { ...target, tableId: "t1" }), /אחר/);
  assert.throws(() => change(1, { ...target, tableId: "locked" }), /נעול/);
  assert.throws(() => change(1, { ...target, tableId: "missing" }), /לא נמצא/);
  assert.throws(() => change(1, { ...target, id: "family" }), /כפול/);
  assert.throws(() => splitSeatingAssignment(plan, guests, "family", 1, target), /חורגת/);
  const next = change(1, target);
  assert.deepEqual(next.assignments, [
    slot("family", "g1", 2),
    { ...slot("split", "g1", 1), tableId: "other" },
  ]);
  assert.deepEqual(plan, original);
});

test("partial changes never release an entire row, a named or numbered place, or a locked table", () => {
  const change = (row, count, locked = false) =>
    splitSeatingAssignment(
      { ...empty, tables: [{ ...table, locked }], assignments: [row] },
      guests,
      "a",
      count,
      null,
    );
  const family = slot("a", "g1", 2);
  for (const count of [0, -1, 0.5, 2, 3, Number.NaN]) assert.throws(() => change(family, count));
  assert.throws(() => change({ ...family, memberId: "m1" }, 1));
  assert.throws(() => change({ ...family, seatNumber: 1 }, 1));
  assert.throws(() => change(family, 1, true), /נעול/);
  assert.throws(() => change({ ...family, id: "another" }, 1));
  assert.throws(() => change({ ...family, guestId: "unknown" }, 1));
});

test("a refreshed smaller invitation group warns without deleting seats and blocks more assignments", () => {
  const occupied = addSeatingAssignment(empty, guests, slot("a", "g1", 2));
  const refreshedGuests = [{ id: "g1", groupSize: 1, memberIds: ["m1"] }, guests[1]];
  assert.deepEqual(assessSeating(occupied, refreshedGuests), [
    { kind: "group_over_assigned", guestId: "g1", excess: 1 },
  ]);
  assert.equal(occupied.assignments[0].count, 2);
  assert.throws(() => addSeatingAssignment(occupied, refreshedGuests, slot("b", "g1", 1)), /חורגת/);
});

test("capacity reduction flags a seat number outside the new capacity even without overbooking", () => {
  const assigned = addSeatingAssignment(empty, guests, slot("a", "g1", 1, "m1", 3));
  const reduced = changeTableCapacity(assigned, "t1", 2);
  assert.equal(reduced.assignments[0].seatNumber, 3);
  assert.deepEqual(assessSeating(reduced, guests), [
    { kind: "invalid_seat", tableId: "t1", seatNumber: 3 },
  ]);
  const withoutInvalidSeat = {
    ...reduced,
    assignments: reduced.assignments.filter((item) => item.id !== "a"),
  };
  const fixed = addSeatingAssignment(withoutInvalidSeat, guests, slot("a", "g1", 1, "m1", 2));
  assert.deepEqual(assessSeating(fixed, guests), []);
});

test("rejects invalid count, locked table, and invalid seat number", () => {
  assert.throws(() => addSeatingAssignment(empty, guests, slot("a", "g1", 0)), /חיובי/);
  assert.throws(
    () =>
      addSeatingAssignment(
        { ...empty, tables: [{ ...table, locked: true }] },
        guests,
        slot("a", "g1", 1),
      ),
    /נעול/,
  );
  assert.throws(() => addSeatingAssignment(empty, guests, slot("a", "g1", 1, "m1", 4)), /לא תקין/);
});

test("requires a verified member of the selected invitation group", () => {
  assert.throws(() => addSeatingAssignment(empty, guests, slot("a", "g1", 1, "m2")), /אינו שייך/);
  assert.throws(
    () => addSeatingAssignment(empty, [{ id: "g1", groupSize: 2 }], slot("a", "g1", 1, "m1")),
    /אינו שייך/,
  );
});

test("group seating remains available when optional member details are unavailable", () => {
  const groupsOnly = [{ id: "g1", groupSize: 2 }, guests[1]];
  const groupPlan = addSeatingAssignment(empty, groupsOnly, slot("group", "g1", 1));
  assert.equal(groupPlan.assignments.length, 1);
  assert.throws(
    () => addSeatingAssignment(groupPlan, groupsOnly, slot("member", "g1", 1, "m1")),
    /הפירוט האישי אינו זמין/,
  );
});

test("retains and warns about a named participant removed from the source list", () => {
  const assigned = addSeatingAssignment(empty, guests, slot("a", "g1", 1, "m1", 1));
  const changed = [{ id: "g1", groupSize: 2, memberIds: [] }, guests[1]];
  assert.deepEqual(assessSeating(assigned, changed), [{ kind: "unknown_member", memberId: "m1" }]);
  assert.equal(assigned.assignments.length, 1);
});

test("warns when a hall object extends outside the hall without removing it", () => {
  const plan = {
    ...empty,
    objects: [
      {
        id: "stage",
        kind: "stage",
        label: "במה",
        x: 960,
        y: 100,
        width: 100,
        height: 60,
        rotation: 0,
        locked: false,
      },
    ],
  };
  assert.deepEqual(assessSeating(plan, guests), [
    { kind: "object_out_of_bounds", objectId: "stage" },
  ]);
  assert.equal(plan.objects.length, 1);
});

test("warns about overlapping physical objects without moving either object", () => {
  const stage = {
    id: "stage",
    kind: "stage",
    label: "במה",
    x: 100,
    y: 100,
    width: 100,
    height: 60,
    rotation: 0,
    locked: false,
  };
  const bar = { ...stage, id: "bar", kind: "bar", x: 145, y: 115, rotation: 45 };
  const plan = { ...empty, tables: [], objects: [stage, bar] };
  assert.deepEqual(assessSeating(plan, guests), [
    { kind: "objects_overlap", objectIds: ["stage", "bar"] },
  ]);
  assert.equal(plan.objects[0], stage);
  assert.equal(plan.objects[1], bar);
});

test("touching edges and decorative zones do not produce false overlap warnings", () => {
  const stage = {
    id: "stage",
    kind: "stage",
    label: "במה",
    x: 100,
    y: 100,
    width: 100,
    height: 60,
    rotation: 0,
    locked: false,
  };
  const touching = { ...stage, id: "bar", kind: "bar", x: 203 };
  const zone = { ...stage, id: "zone", kind: "zone" };
  assert.deepEqual(
    assessSeating({ ...empty, tables: [], objects: [stage, touching, zone] }, guests),
    [],
  );
  const wall = { ...stage, id: "wall", kind: "wall" };
  assert.deepEqual(assessSeating({ ...empty, tables: [], objects: [wall, stage] }, guests), [
    { kind: "objects_overlap", objectIds: ["wall", "stage"] },
  ]);
});

test("legacy round tables warn only when their visible footprints overlap", () => {
  const neighbor = { ...table, id: "t2", x: 190 };
  const plan = { ...empty, tables: [table, neighbor] };
  assert.deepEqual(assessSeating(plan, guests), [
    { kind: "tables_overlap", tableIds: ["t1", "t2"] },
  ]);
  assert.deepEqual(
    assessSeating({ ...plan, tables: [table, { ...neighbor, x: 199 }] }, guests),
    [],
  );
  assert.equal(plan.tables[0], table);
  assert.equal(plan.tables[1], neighbor);
});

test("round table overlap with a physical object respects edge contact and decorative zones", () => {
  const object = {
    id: "bar",
    kind: "bar",
    label: "בר",
    x: 140,
    y: 80,
    width: 40,
    height: 40,
    rotation: 0,
    locked: false,
  };
  assert.deepEqual(assessSeating({ ...empty, objects: [object] }, guests), [
    { kind: "table_object_overlap", tableId: "t1", objectId: "bar" },
  ]);
  assert.deepEqual(assessSeating({ ...empty, objects: [{ ...object, x: 151 }] }, guests), []);
  assert.deepEqual(assessSeating({ ...empty, objects: [{ ...object, x: 150.5 }] }, guests), [
    { kind: "table_object_overlap", tableId: "t1", objectId: "bar" },
  ]);
  assert.deepEqual(
    assessSeating(
      {
        ...empty,
        objects: [{ ...object, x: 145, y: 145, width: 30, height: 30, rotation: 45 }],
      },
      guests,
    ),
    [],
  );
  assert.deepEqual(
    assessSeating(
      {
        ...empty,
        objects: [{ ...object, x: 125, y: 125, width: 30, height: 30, rotation: 45 }],
      },
      guests,
    ),
    [{ kind: "table_object_overlap", tableId: "t1", objectId: "bar" }],
  );
  assert.deepEqual(assessSeating({ ...empty, objects: [{ ...object, kind: "zone" }] }, guests), []);
  assert.deepEqual(assessSeating({ ...empty, objects: [{ ...object, kind: "wall" }] }, guests), [
    { kind: "table_object_overlap", tableId: "t1", objectId: "bar" },
  ]);
});

test("rotated rectangular tables use shape intersection rather than overlapping bounding boxes", () => {
  const long = {
    ...table,
    shape: "rectangle",
    x: 200,
    y: 200,
    rotation: 45,
    widthMeters: 2,
    depthMeters: 0.4,
  };
  const parallel = { ...long, id: "t2", x: 260 };
  assert.deepEqual(assessSeating({ ...empty, tables: [long, parallel] }, guests), []);
  const touching = {
    ...parallel,
    x: long.x - 23 / Math.SQRT2,
    y: long.y + 23 / Math.SQRT2,
  };
  assert.deepEqual(assessSeating({ ...empty, tables: [long, touching] }, guests), []);
  const crossing = { ...parallel, x: 215, rotation: -45 };
  assert.deepEqual(assessSeating({ ...empty, tables: [long, crossing] }, guests), [
    { kind: "tables_overlap", tableIds: ["t1", "t2"] },
  ]);
});

test("rotated rectangle and round table use actual distance, preserving assignments", () => {
  const rotated = {
    ...table,
    shape: "rectangle",
    x: 200,
    y: 200,
    rotation: 45,
    widthMeters: 2,
    depthMeters: 0.4,
  };
  const circle = { ...table, id: "t2", x: 200, y: 200 };
  const assignment = slot("a", "g1", 1);
  const plan = { tables: [rotated, circle], objects: [], assignments: [assignment] };
  assert.deepEqual(assessSeating(plan, guests), [
    { kind: "tables_overlap", tableIds: ["t1", "t2"] },
  ]);
  assert.equal(plan.assignments[0], assignment);
});

test("rotated rectangular table warns about a physical hall object but ignores a zone", () => {
  const rectangular = {
    ...table,
    shape: "rectangle",
    x: 200,
    y: 200,
    rotation: 45,
    widthMeters: 2,
    depthMeters: 0.4,
  };
  const stage = {
    id: "stage",
    kind: "stage",
    label: "במה",
    x: 185,
    y: 185,
    width: 30,
    height: 30,
    rotation: -30,
    locked: false,
  };
  assert.deepEqual(
    assessSeating({ tables: [rectangular], objects: [stage], assignments: [] }, guests),
    [{ kind: "table_object_overlap", tableId: "t1", objectId: "stage" }],
  );
  assert.deepEqual(
    assessSeating(
      { tables: [rectangular], objects: [{ ...stage, kind: "zone" }], assignments: [] },
      guests,
    ),
    [],
  );
});

test("detects a table crossing hall bounds, including rotation", () => {
  assert.equal(isTableInsideHall({ ...table, x: 50, y: 50 }), true);
  assert.equal(isTableInsideHall({ ...table, x: 49, y: 50 }), false);
  const rotated = { ...table, shape: "rectangle", rotation: 45, x: 70, y: 70 };
  assert.equal(isTableInsideHall(rotated), false);
  assert.deepEqual(assessSeating({ ...empty, tables: [rotated] }, guests), [
    { kind: "table_out_of_bounds", tableId: "t1" },
  ]);
});

test("new table movement is clamped while an existing invalid draft stays unchanged", () => {
  const positioned = clampTablePosition({ ...table, shape: "rectangle", rotation: 45 }, -100, 999);
  const moved = { ...table, shape: "rectangle", rotation: 45, ...positioned };
  assert.equal(isTableInsideHall(moved), true);
  const old = { ...table, x: 0, y: 0 };
  const plan = { ...empty, tables: [old] };
  assert.deepEqual(assessSeating(plan, guests), [{ kind: "table_out_of_bounds", tableId: "t1" }]);
  assert.deepEqual(plan.tables[0], old);
});

test("hall resize keeps placements and assignments while reporting new boundary violations", () => {
  const assigned = addSeatingAssignment(
    { ...empty, tables: [{ ...table, x: 950, y: 325 }] },
    guests,
    slot("a", "g1", 1),
  );
  const narrower = changeHallSettings(assigned, { ...DEFAULT_HALL, widthMeters: 18 });
  assert.strictEqual(narrower.tables, assigned.tables);
  assert.strictEqual(narrower.assignments, assigned.assignments);
  assert.deepEqual(hallCanvasSize(narrower.hall), { width: 900, height: 650 });
  assert.deepEqual(assessSeating(narrower, guests), [
    { kind: "table_out_of_bounds", tableId: "t1" },
  ]);
});

test("oval hall checks placement and clamps new moves inside its boundary", () => {
  const oval = { ...DEFAULT_HALL, shape: "oval" };
  assert.equal(isTableInsideHall({ ...table, x: 100, y: 100 }, oval), false);
  const moved = clampTablePosition(table, -100, -100, oval);
  assert.equal(isTableInsideHall({ ...table, ...moved }, oval), true);
  const plan = changeHallSettings(empty, oval);
  assert.deepEqual(assessSeating(plan, guests), [{ kind: "table_out_of_bounds", tableId: "t1" }]);
});

test("unit changes affect display without moving the physical hall", () => {
  const feet = { ...DEFAULT_HALL, unit: "ft" };
  assert.strictEqual(changeHallSettings(empty, DEFAULT_HALL), empty);
  assert.deepEqual(hallCanvasSize(feet), hallCanvasSize(DEFAULT_HALL));
  assert.equal(hallDisplayLength(20, "m"), 20);
  assert.equal(hallDisplayLength(20, "ft"), 65.62);
  assert.ok(Math.abs(hallMetersFromDisplay(65.62, "ft") - 20) < 0.002);
  assert.throws(() => changeHallSettings(empty, { ...feet, widthMeters: 0 }), /בין 1/);
});

test("a table too large for a resized hall cannot be newly positioned", () => {
  const tiny = { ...DEFAULT_HALL, widthMeters: 1, lengthMeters: 1 };
  const existing = changeHallSettings(empty, tiny);
  assert.strictEqual(existing.tables, empty.tables);
  assert.deepEqual(assessSeating(existing, guests), [
    { kind: "table_out_of_bounds", tableId: "t1" },
  ]);
  for (const shape of ["round", "square", "rectangle"]) {
    assert.throws(
      () => clampTablePosition({ ...table, shape }, 25, 25, tiny),
      /אינו נכנס למידות האולם/,
    );
  }
  assert.deepEqual(existing.tables, empty.tables);
});

test("local image placement preserves aspect ratio and does not modify the plan", () => {
  const before = { ...empty, hall: DEFAULT_HALL };
  assert.deepEqual(backgroundPlacement(2000, 1000, DEFAULT_HALL, "contain", 1), {
    x: 0,
    y: 75,
    width: 1000,
    height: 500,
  });
  assert.deepEqual(backgroundPlacement(2000, 1000, DEFAULT_HALL, "cover", 1), {
    x: -150,
    y: 0,
    width: 1300,
    height: 650,
  });
  assert.deepEqual(backgroundPlacement(2000, 1000, DEFAULT_HALL, "contain", 0.5), {
    x: 250,
    y: 200,
    width: 500,
    height: 250,
  });
  assert.deepEqual(before.tables, empty.tables);
  assert.deepEqual(before.assignments, empty.assignments);
  assert.throws(() => backgroundPlacement(0, 1000, DEFAULT_HALL, "cover", 1), /אינם תקינים/);
  assert.throws(() => backgroundPlacement(1000, 1000, DEFAULT_HALL, "contain", 5), /אינם תקינים/);
});
