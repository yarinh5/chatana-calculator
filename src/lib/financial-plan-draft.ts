import { parseOptionalPlanTarget } from "./financial-plan-preview.ts";

export type SavedPlanTarget = { amount: number; version: number; updatedAt: string };
type SavedPlanValue = SavedPlanTarget | null;
export type PlanDraft = { text: string; base: SavedPlanValue };

/** A recreated target can reuse version 1. Keep the original server timestamp and absence too. */
export function editPlanDraft(
  draft: PlanDraft | null,
  saved: SavedPlanValue,
  text: string,
): PlanDraft {
  return { text, base: draft ? draft.base : saved };
}

export function planDraftChanged(draft: PlanDraft | null, saved: SavedPlanValue): boolean {
  if (!draft) return false;
  const value = parseOptionalPlanTarget(draft.text);
  return value !== undefined && value !== (saved?.amount ?? null);
}
