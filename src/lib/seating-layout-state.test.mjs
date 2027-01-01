import assert from "node:assert/strict";
import test from "node:test";
import {
  firstSeatingLayout,
  layoutIsDirty,
  loadedSeatingLayouts,
  matchesLayoutWrite,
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

test("a metadata-only activation advances a dirty draft without clearing local edits or undo", () => {
  const current = loadedSeatingLayouts([one], empty);
  const edited = current.drafts[0];
  edited.name = "אולם חדש";
  edited.history.past = [empty];
  const other = { ...one, id: "22222222-2222-4222-8222-222222222222" };
  const merged = mergeSeatingLayouts(
    current,
    [{ ...one, version: 2, isActive: false }, other],
    empty,
  );
  assert.equal(merged.activeId, other.id);
  assert.equal(merged.selectedId, one.id);
  assert.equal(merged.drafts[0].name, edited.name);
  assert.equal(merged.drafts[0].history, edited.history);
  assert.equal(merged.drafts[0].version, 2);
  assert.ok(layoutIsDirty(merged.drafts[0]));
});

test("a remote row with an unconfirmed create ID cannot become a second entry or a write precondition", () => {
  const current = firstSeatingLayout(empty);
  const local = current.drafts[0];
  local.name = "גרסה מקומית";
  const remote = { ...one, id: local.id, version: 2 };
  const merged = mergeSeatingLayouts(current, [remote], empty);
  assert.equal(merged.drafts.length, 1);
  const [draft] = merged.drafts;
  assert.equal(draft.name, local.name);
  assert.equal(draft.history, local.history);
  assert.equal(draft.version, null);
  assert.equal(draft.savedSnapshot, local.savedSnapshot);
  assert.ok(draft.conflict);
  assert.ok(layoutIsDirty(draft));
});

test("a missing reply requires the same event, layout, content, expected revision and requested activation", () => {
  const local = loadedSeatingLayouts([one], empty).drafts[0];
  local.name = "  חלופה מקומית ";
  const row = { ...one, name: local.name.trim(), version: 2, isActive: false };
  assert.ok(matchesLayoutWrite(row, one.eventId, local, false));
  assert.ok(!matchesLayoutWrite(row, one.eventId, local, true));
  assert.ok(matchesLayoutWrite({ ...row, isActive: true }, one.eventId, local, true));
  for (const patch of [
    { name: "אחר" },
    { eventId: "elsewhere" },
    { id: "elsewhere" },
    { version: 1 },
    { version: 3 },
    { plan: { ...empty, hall: { ...empty.hall, widthMeters: 21 } } },
  ]) {
    assert.equal(matchesLayoutWrite({ ...row, ...patch }, one.eventId, local, false), false);
  }
  const created = { ...local, version: null };
  assert.ok(matchesLayoutWrite({ ...row, version: 1 }, one.eventId, created, false));
  assert.ok(!matchesLayoutWrite(row, one.eventId, created, false));
});

test("after two missing replies only the matching pending revision can clear a draft", () => {
  const current = firstSeatingLayout(empty);
  const local = current.drafts[0];
  local.name = "חלופת קבלה";
  local.history.past = [empty];
  current.pendingSave = { eventId: one.eventId, layoutId: local.id, activate: true };
  const row = { ...one, id: local.id, name: local.name };
  const saved = mergeSeatingLayouts(current, [row], empty);
  assert.equal(saved.drafts.length, 1);
  assert.equal(saved.drafts[0].version, 1);
  assert.equal(saved.drafts[0].history, local.history);
  assert.ok(!layoutIsDirty(saved.drafts[0]));
  assert.equal(saved.pendingSave, undefined);
  for (const patch of [{ isActive: false }, { name: "עריכת שותף" }, { version: 2 }]) {
    const [draft] = mergeSeatingLayouts(current, [{ ...row, ...patch }], empty).drafts;
    assert.ok(draft.conflict);
    assert.equal(draft.name, local.name);
    assert.equal(draft.version, null);
  }
  const absent = mergeSeatingLayouts(current, [], empty);
  assert.ok(layoutIsDirty(absent.drafts[0]));
  assert.equal(absent.pendingSave, undefined);
  assert.ok(mergeSeatingLayouts(absent, [row], empty).drafts[0].conflict);
});

test("server row order is immaterial, but background and assignment edits remain conflicts", () => {
  const tbl = (id, number) => ({
    id,
    number,
    name: "",
    x: 100,
    y: 200,
    capacity: 8,
    shape: "round",
    rotation: 0,
    locked: false,
  });
  const item = (id) => ({
    id,
    kind: "stage",
    label: "",
    x: 10,
    y: 20,
    width: 100,
    height: 100,
    rotation: 0,
    locked: false,
  });
  const place = (id, tableId, guestId) => ({
    id,
    tableId,
    guestId,
    memberId: null,
    seatNumber: null,
    count: 1,
  });
  const draftPlan = {
    ...empty,
    tables: [tbl("b", 2), tbl("a", 1)],
    objects: [item("f"), item("c")],
    assignments: [place("y", "a", "g2"), place("x", "b", "g1")],
    background: { id: "photo", scale: 1, fit: "cover", opacity: 0.5 },
  };
  const ordered = {
    ...draftPlan,
    tables: [...draftPlan.tables].reverse(),
    objects: [...draftPlan.objects].reverse(),
    assignments: [...draftPlan.assignments].reverse(),
  };
  const state = loadedSeatingLayouts([{ ...one, plan: draftPlan }], empty);
  const draft = state.drafts[0];
  draft.history.past = [empty];
  const saved = { ...one, version: 2, plan: ordered };
  assert.equal(matchesLayoutWrite(saved, one.eventId, draft, true), true);
  assert.deepEqual(
    draftPlan.tables.map((t) => t.id),
    ["b", "a"],
  );
  assert.equal(mergeSeatingLayouts(state, [saved], empty).drafts[0].history, draft.history);
  for (const change of [
    { background: { ...ordered.background, opacity: 0.9 } },
    { assignments: ordered.assignments.map((a) => ({ ...a, count: 2 })) },
    { objects: ordered.objects.map((o) => ({ ...o, x: 40 })) },
    { tables: ordered.tables.map((t) => ({ ...t, rotation: 90 })) },
  ]) {
    assert.equal(
      matchesLayoutWrite({ ...saved, plan: { ...ordered, ...change } }, one.eventId, draft, true),
      false,
    );
  }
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
  assert.equal(merged.drafts[0].conflict, true);
  assert.equal(merged.activeId, one.id);
});

test("remote deletion does not discard an unsaved local edit", () => {
  const state = loadedSeatingLayouts([one], empty);
  const edited = { ...state, drafts: [{ ...state.drafts[0], name: "עריכה מקומית" }] };
  const merged = mergeSeatingLayouts(edited, [], empty);
  assert.equal(merged.drafts[0].name, "עריכה מקומית");
  assert.equal(merged.drafts[0].conflict, true);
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
