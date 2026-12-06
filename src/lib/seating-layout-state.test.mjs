import assert from "node:assert/strict";
import test from "node:test";
import {
  firstSeatingLayout,
  layoutIsDirty,
  loadedSeatingLayouts,
  mergeSeatingLayouts,
} from "./seating-layout-state.ts";

const empty = {
  hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
  tables: [],
  objects: [],
  assignments: [],
};
const one = {
  id: "11111111-1111-4111-8111-111111111111",
  eventId: "event",
  name: "סקיצה",
  isActive: true,
  version: 1,
  plan: empty,
  updatedAt: "now",
};

test("no saved layout starts as an unpersisted blank draft", () => {
  const state = firstSeatingLayout(empty);
  assert.equal(state.activeId, null);
  assert.equal(layoutIsDirty(state.drafts[0]), false);
  assert.equal(state.drafts[0].version, null);
});

test("server refresh updates clean drafts and preserves dirty ones", () => {
  const state = loadedSeatingLayouts([one], empty);
  const newer = { ...one, version: 2, name: "שרת" };
  const refreshed = mergeSeatingLayouts(state, [newer], empty);
  assert.equal(refreshed.drafts[0].version, 2);
  assert.equal(refreshed.drafts[0].name, "שרת");

  const dirty = { ...state, drafts: [{ ...state.drafts[0], name: "עריכה מקומית" }] };
  const merged = mergeSeatingLayouts(dirty, [newer], empty);
  assert.equal(merged.drafts[0].name, "עריכה מקומית");
  assert.equal(merged.drafts[0].version, 1);
  assert.equal(merged.activeId, one.id);
});

test("remote deletion does not discard an unsaved local edit", () => {
  const state = loadedSeatingLayouts([one], empty);
  const edited = { ...state, drafts: [{ ...state.drafts[0], name: "עריכה מקומית" }] };
  const merged = mergeSeatingLayouts(edited, [], empty);
  assert.equal(merged.drafts[0].name, "עריכה מקומית");
  assert.equal(merged.activeId, null);
});

test("same-content refresh preserves undo history and updates active metadata", () => {
  const other = { ...one, id: "22222222-2222-4222-8222-222222222222", isActive: false };
  const state = loadedSeatingLayouts([one, other], empty);
  const history = { past: [empty], present: empty, future: [empty] };
  state.drafts[0].history = history;
  const refreshed = mergeSeatingLayouts(
    state,
    [
      { ...one, isActive: false, version: 2 },
      { ...other, isActive: true, version: 2 },
    ],
    empty,
  );
  assert.equal(refreshed.activeId, other.id);
  assert.equal(refreshed.drafts[0].version, 2);
  assert.equal(refreshed.drafts[0].history, history);
});

test("jsonb key ordering after a save does not clear undo history", () => {
  const tableId = "33333333-3333-4333-8333-333333333333";
  const local = {
    ...empty,
    tables: [
      {
        id: tableId,
        number: 1,
        name: "",
        shape: "round",
        capacity: 10,
        x: 500,
        y: 325,
        rotation: 0,
        locked: false,
      },
    ],
  };
  const server = {
    tables: [
      {
        x: 500,
        y: 325,
        id: tableId,
        name: "",
        shape: "round",
        locked: false,
        number: 1,
        capacity: 10,
        rotation: 0,
      },
    ],
    hall: { unit: "m", shape: "rectangle", widthMeters: 20, lengthMeters: 13 },
    objects: [],
    assignments: [],
  };
  const state = loadedSeatingLayouts([{ ...one, plan: local }], empty);
  const history = { past: [empty], present: local, future: [] };
  state.drafts[0].history = history;
  const refreshed = mergeSeatingLayouts(state, [{ ...one, version: 2, plan: server }], empty);
  assert.equal(refreshed.drafts[0].history, history);
  assert.equal(refreshed.drafts[0].version, 2);
});
