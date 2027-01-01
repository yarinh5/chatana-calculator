import { parseOptionalPlanTarget } from "./financial-plan-preview.ts";

export type SavedPlanTarget = { amount: number; version: number; updatedAt: string };
type SavedPlanValue = SavedPlanTarget | null;
export type PlanDraft = { text: string; base: SavedPlanValue };

export function samePlanRevision(left: SavedPlanValue, right: SavedPlanValue): boolean {
  return left?.version === right?.version && left?.updatedAt === right?.updatedAt;
}

// Verify the resulting value, not who wrote it. Absence alone cannot prove a deletion.
export function verifiedPlanChange(
  base: SavedPlanValue,
  requested: number | null,
  latest: SavedPlanValue,
): boolean {
  return (
    latest !== null &&
    latest.amount === requested &&
    latest.version === (base?.version ?? 0) + 1 &&
    latest.updatedAt !== base?.updatedAt
  );
}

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
