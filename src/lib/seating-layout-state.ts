import type { SeatingPlan } from "./seating-domain.ts";
import { snapshotSeatingLayout, type SavedSeatingLayout } from "./seating-persistence.ts";
import { newSecureUuid } from "./secure-uuid.ts";

export type SeatingHistory = { past: SeatingPlan[]; present: SeatingPlan; future: SeatingPlan[] };
export type LayoutDraft = {
  id: string;
  name: string;
  version: number | null;
  savedSnapshot: string | null;
  conflict?: boolean;
  history: SeatingHistory;
};
export type LayoutState = {
  drafts: LayoutDraft[];
  selectedId: string;
  activeId: string | null;
  // Editing stays locked until a successful refresh resolves the interrupted save.
  pendingSave?: { eventId: string; layoutId: string; activate: boolean };
};

export function firstSeatingLayout(emptyPlan: SeatingPlan): LayoutState {
  const id = newSecureUuid();
  return {
    drafts: [
      {
        id,
        name: "סקיצה ראשית",
        version: null,
        savedSnapshot: snapshotSeatingLayout("סקיצה ראשית", emptyPlan),
        history: { past: [], present: emptyPlan, future: [] },
      },
    ],
    selectedId: id,
    activeId: null,
  };
}

export function layoutIsDirty(draft: LayoutDraft): boolean {
  return (
    !!draft.conflict ||
    draft.savedSnapshot === null ||
    draft.savedSnapshot !== snapshotSeatingLayout(draft.name, draft.history.present)
  );
}

/** Content and revision must both match, even when the RPC response was lost. */
export function matchesLayoutWrite(
  row: SavedSeatingLayout,
  eventId: string,
  draft: LayoutDraft,
  activate: boolean,
): boolean {
  return (
    row.eventId === eventId &&
    row.id === draft.id &&
    row.version === (draft.version ?? 0) + 1 &&
    (!activate || row.isActive) &&
    snapshotSeatingLayout(row.name, row.plan) ===
      snapshotSeatingLayout(draft.name.trim(), draft.history.present)
  );
}

function savedDraft(row: SavedSeatingLayout): LayoutDraft {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    savedSnapshot: snapshotSeatingLayout(row.name, row.plan),
    history: { past: [], present: row.plan, future: [] },
  };
}

export function loadedSeatingLayouts(
  rows: readonly SavedSeatingLayout[],
  emptyPlan: SeatingPlan,
): LayoutState {
  if (!rows.length) return firstSeatingLayout(emptyPlan);
  const activeId = rows.find((row) => row.isActive)?.id ?? null;
  return { drafts: rows.map(savedDraft), selectedId: activeId ?? rows[0].id, activeId };
}

/** Refresh server metadata without replacing unsaved local edits. */
export function mergeSeatingLayouts(
  current: LayoutState,
  rows: readonly SavedSeatingLayout[],
  emptyPlan: SeatingPlan,
): LayoutState {
  const remote = new Map(rows.map((row) => [row.id, row]));
  const pending = current.pendingSave;
  const drafts = current.drafts.flatMap((draft) => {
    const row = remote.get(draft.id);
    if (
      row &&
      pending?.layoutId === draft.id &&
      matchesLayoutWrite(row, pending.eventId, draft, pending.activate)
    ) {
      remote.delete(row.id);
      return [{ ...savedDraft(row), history: draft.history }];
    }
    if (draft.version === null) {
      if (row) {
        // An unconfirmed insert and the remote layout must not share two UI entries.
        remote.delete(draft.id);
        return [{ ...draft, conflict: true }];
      }
      return !layoutIsDirty(draft) && rows.length ? [] : [draft];
    }
    if (!row) return layoutIsDirty(draft) ? [{ ...draft, conflict: true }] : [];
    remote.delete(draft.id);
    const serverSnapshot = snapshotSeatingLayout(row.name, row.plan);
    if (layoutIsDirty(draft)) {
      // Activating an alternative advances the formerly active plan's version.
      // Keep edits and undo, and advance only if the saved base is unchanged.
      if (draft.savedSnapshot !== serverSnapshot) return [{ ...draft, conflict: true }];
      return row.version > draft.version && !draft.conflict
        ? [{ ...draft, version: row.version }]
        : [draft];
    }
    return [
      draft.savedSnapshot === serverSnapshot
        ? { ...draft, name: row.name, version: row.version, savedSnapshot: serverSnapshot }
        : savedDraft(row),
    ];
  });
  drafts.push(...[...remote.values()].map(savedDraft));
  if (!drafts.length) return firstSeatingLayout(emptyPlan);
  const activeId = rows.find((row) => row.isActive)?.id ?? null;
  return {
    drafts,
    activeId,
    selectedId: drafts.some((draft) => draft.id === current.selectedId)
      ? current.selectedId
      : (activeId ?? drafts[0].id),
  };
}
