export type PricedExpense = { price: number; mealPrice?: number | null };

/** The calculator's committed cost rule: a saved meal price, including zero, is per guest. */
export const getEffectivePrice = (expense: PricedExpense, guestCount: number) =>
  expense.mealPrice != null ? expense.mealPrice * guestCount : Number(expense.price || 0);

export type CommittedExpenseRow = {
  id: string;
  price: number | string | null;
  meal_price: number | string | null;
};

export type GuestCostSettings = {
  total_invited: number;
  attendance_rate: number;
  reserve: number;
};

function cents(value: number | string | null): number {
  if (value === null || (typeof value === "string" && value.trim() === ""))
    throw new Error("סכום הוצאה חסר");
  const amount = Number(value);
  const rounded = Math.round(amount * 100);
  if (
    !Number.isFinite(amount) ||
    amount < 0 ||
    !Number.isSafeInteger(rounded) ||
    Math.abs(amount * 100 - rounded) > 1e-7
  )
    throw new Error("סכום הוצאה אינו תקין");
  return rounded;
}

/** Fail closed when the complete saved cost basis cannot be established. */
export function estimateCommittedExpenses(
  rows: readonly CommittedExpenseRow[],
  settings: GuestCostSettings | null,
): number {
  if (
    !settings ||
    !Number.isSafeInteger(settings.total_invited) ||
    settings.total_invited < 0 ||
    !Number.isFinite(settings.attendance_rate) ||
    settings.attendance_rate < 0 ||
    settings.attendance_rate > 100 ||
    !Number.isSafeInteger(settings.reserve) ||
    settings.reserve < 0
  )
    throw new Error("נתוני תחזית האורחים חסרים או אינם תקינים");
  const expected =
    Math.round((settings.total_invited * settings.attendance_rate) / 100) + settings.reserve;
  if (!Number.isSafeInteger(expected)) throw new Error("תחזית האורחים גדולה מדי");
  const seen = new Set<string>();
  let totalCents = 0;
  for (const row of rows) {
    if (!row.id || seen.has(row.id)) throw new Error("רשימת ההוצאות אינה שלמה");
    seen.add(row.id);
    const mealCents = row.meal_price === null ? null : cents(row.meal_price);
    const fixedCents = mealCents === null ? cents(row.price) : 0;
    const lineCents = getEffectivePrice({ price: fixedCents, mealPrice: mealCents }, expected);
    if (!Number.isSafeInteger(lineCents) || !Number.isSafeInteger(totalCents + lineCents))
      throw new Error("סכום ההוצאות גדול מדי");
    totalCents += lineCents;
  }
  return totalCents / 100;
}
