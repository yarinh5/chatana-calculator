import type { SeatingPlan } from "./seating-domain.ts";
import { snapshotSeatingLayout, type SavedSeatingLayout } from "./seating-persistence.ts";
import { newSecureUuid } from "./secure-uuid.ts";

export type SeatingHistory = { past: SeatingPlan[]; present: SeatingPlan; future: SeatingPlan[] };
export type LayoutDraft = {
  id: string;
  name: string;
  version: number | null;
  savedSnapshot: string | null;
  history: SeatingHistory;
};
export type LayoutState = { drafts: LayoutDraft[]; selectedId: string; activeId: string | null };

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
    draft.savedSnapshot === null ||
    draft.savedSnapshot !== snapshotSeatingLayout(draft.name, draft.history.present)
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
  const drafts = current.drafts.flatMap((draft) => {
    if (draft.version === null)
      return draft.savedSnapshot !== null && !layoutIsDirty(draft) && rows.length ? [] : [draft];
    const row = remote.get(draft.id);
    if (!row) return layoutIsDirty(draft) ? [draft] : [];
    remote.delete(draft.id);
    if (layoutIsDirty(draft)) return [draft];
    const serverSnapshot = snapshotSeatingLayout(row.name, row.plan);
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
