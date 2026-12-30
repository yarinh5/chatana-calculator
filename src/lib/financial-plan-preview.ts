import { canStoreAgorot, parseAgorot } from "./agorot.ts";
import { getEffectivePrice } from "./expense-pricing.ts";
import { buildFinancialSnapshot, type FinancialSnapshot } from "./financial-domain.ts";

export type PlanPreviewExpense = {
  id: string;
  category: string;
  vendorId: string | null;
  price: number;
  mealPrice?: number | null;
};

/** Blank means no target; undefined means invalid input. Zero is an explicit target. */
export function parseOptionalPlanTarget(raw: string): number | null | undefined {
  const value = raw.trim();
  if (!value) return null;
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value)) return undefined;
  const amount = parseAgorot(value);
  return canStoreAgorot(amount) ? amount / 100 : undefined;
}

/** Session-only projection. Saved commitments and payments remain the source of truth. */
export function buildPlanPreviewSnapshot(
  expenses: readonly PlanPreviewExpense[],
  guestCount: number,
  targets: ReadonlyMap<string, number | null>,
  eventTarget: number | null,
  paymentsByExpense: ReadonlyMap<string, readonly number[]> | null,
  canViewVendors: boolean,
): FinancialSnapshot {
  return buildFinancialSnapshot(
    expenses.map((expense) => ({
      id: expense.id,
      category: expense.category,
      vendorId: canViewVendors ? expense.vendorId : null,
      plannedCost: targets.get(expense.id) ?? null,
      committedCost: getEffectivePrice(expense, guestCount),
      payments: paymentsByExpense === null ? null : (paymentsByExpense.get(expense.id) ?? []),
    })),
    eventTarget,
  );
}
