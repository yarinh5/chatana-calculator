import { parseOptionalPlanTarget } from "./financial-plan-preview.ts";

export type PlanDraft = { text: string; baseVersion: number | null };
export type SavedPlanValue = { amount: number; version: number } | null;

/** Keep the version seen at edit start, including the absence of a row. */
export function editPlanDraft(
  draft: PlanDraft | null,
  saved: SavedPlanValue,
  text: string,
): PlanDraft {
  return { text, baseVersion: draft ? draft.baseVersion : (saved?.version ?? null) };
}

export function planDraftChanged(draft: PlanDraft | null, saved: SavedPlanValue): boolean {
  if (!draft) return false;
  const value = parseOptionalPlanTarget(draft.text);
  return value !== undefined && value !== (saved?.amount ?? null);
}
