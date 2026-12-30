import assert from "node:assert/strict";
import test from "node:test";
import {
  parseSeatingLayouts,
  parseSeatingSave,
  snapshotSeatingLayout,
} from "./seating-persistence.ts";

const eventId = "11111111-1111-4111-8111-111111111111";
const tableId = "22222222-2222-4222-8222-222222222222";
const guestId = "33333333-3333-4333-8333-333333333333";

function layout() {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    event_id: eventId,
    name: "חלופה ראשית",
    is_active: true,
    version: 2,
    updated_at: "2026-12-06T12:00:00Z",
    plan: {
      hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
      tables: [
        {
          id: tableId,
          number: 7,
          name: "שולחן 7",
          shape: "round",
          capacity: 10,
          x: 100,
          y: 200,
          rotation: 0,
          locked: false,
          widthMeters: null,
          depthMeters: null,
          zone: null,
          notes: "ליד הכניסה",
        },
      ],
      objects: [],
      assignments: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          tableId,
          guestId,
          memberId: null,
          count: 2,
          seatNumber: null,
        },
      ],
    },
  };
}

test("layout background stores just the scoped image id and placement, never URLs or files", () => {
  const raw = layout();
  const placement = { id: tableId, fit: "cover", scale: 1.5, opacity: 0.55 };
  const read = (bg) =>
    parseSeatingLayouts([{ ...raw, plan: { ...raw.plan, background: bg } }], eventId)[0].plan;
  const saved = read({
    ...placement,
    url: "https://example.invalid/image",
    path: "another-event/file",
    name: "photo.jpg",
  });
  assert.deepEqual(saved.background, placement);
  assert.deepEqual(read(null), read(undefined));
  const snapshot = (bg) => snapshotSeatingLayout("אולם", read(bg));
  assert.notEqual(snapshot(placement), snapshot(null));
  assert.notEqual(snapshot(placement), snapshot({ ...placement, opacity: 1 }));
  for (const invalid of [
    { id: "not-an-id" },
    { scale: 0 },
    { scale: 2.51 },
    { fit: "stretch" },
    { opacity: 0 },
    { opacity: 1.1 },
    { opacity: "0.9" },
  ]) {
    assert.throws(() => read({ ...placement, ...invalid }));
  }
});

test("side counts round-trip on a rectangle, change the saved snapshot and reject invalid rows", () => {
  const read = (sides, shape = "rectangle") => {
    const raw = layout();
    Object.assign(raw.plan.tables[0], { shape, seatsBySide: sides });
    return parseSeatingLayouts([raw], eventId)[0].plan;
  };
  const sides = { top: 5, right: 0, bottom: 5, left: 0 };
  assert.deepEqual(read(sides).tables[0].seatsBySide, sides);
  assert.deepEqual(read(null), read(undefined));
  assert.notEqual(snapshotSeatingLayout("A", read(sides)), snapshotSeatingLayout("A", read(null)));
  assert.throws(() => read(sides, "square"));
  for (const invalid of [
    [5, 0, 5, 0],
    {},
    { ...sides, bottom: 4 },
    { ...sides, top: "5" },
    { ...sides, bottom: 4.5, left: 0.5 },
    { ...sides, left: -1, right: 1 },
    { ...sides, extra: 0 },
    { ...sides, top: null },
  ])
    assert.throws(() => read(invalid));
});

test("loads a saved layout with compatible SeatingPlan shape and nullable metadata", () => {
  const [saved] = parseSeatingLayouts([layout()], eventId);
  assert.equal(saved.version, 2);
  assert.equal(saved.plan.tables[0].number, 7);
  assert.equal(saved.plan.tables[0].notes, "ליד הכניסה");
  assert.equal(saved.plan.tables[0].widthMeters, undefined);
  assert.equal(saved.plan.assignments[0].count, 2);
  assert.equal(snapshotSeatingLayout(saved.name, saved.plan).includes("חלופה ראשית"), true);
});

test("rejects cross-event or structurally broken saved layouts", () => {
  assert.throws(() => parseSeatingLayouts([layout()], "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"));
  const broken = layout();
  broken.plan.assignments[0].tableId = "66666666-6666-4666-8666-666666666666";
  assert.throws(() => parseSeatingLayouts([broken], eventId));
});

test("rejects multiple active layouts", () => {
  const second = { ...layout(), id: "77777777-7777-4777-8777-777777777777" };
  assert.throws(() => parseSeatingLayouts([layout(), second], eventId));
});

test("save is acknowledged only with one valid id and version", () => {
  assert.deepEqual(parseSeatingSave([{ id: layout().id, version: 3 }]), {
    id: layout().id,
    version: 3,
  });
  assert.throws(() => parseSeatingSave([]));
  assert.throws(() => parseSeatingSave([{ id: layout().id, version: 0 }]));
});
