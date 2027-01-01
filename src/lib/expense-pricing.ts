import { wholeAgorot } from "./agorot.ts";
import { attendanceRatio, forecastAttendees } from "./attendance-forecast.ts";

export type PricedExpense = { price: number; mealPrice?: number | null };

/** The calculator's committed cost rule: a saved meal price, including zero, is per guest. */
export function getEffectivePrice(expense: PricedExpense, guestCount: number) {
  if (expense.mealPrice == null) return Number(expense.price || 0);
  const meal = wholeAgorot(expense.mealPrice);
  return meal !== null && Number.isSafeInteger(meal * guestCount)
    ? (meal * guestCount) / 100
    : expense.mealPrice * guestCount;
}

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
  const amount = wholeAgorot(Number(value));
  if (amount === null) throw new Error("סכום הוצאה אינו תקין");
  return amount;
}

/** Fail closed when the complete saved cost basis cannot be established. */
export function savedMealCount(settings: GuestCostSettings | null): number {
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
    forecastAttendees(settings.total_invited, attendanceRatio(settings.attendance_rate)) +
    settings.reserve;
  if (!Number.isSafeInteger(expected)) throw new Error("תחזית האורחים גדולה מדי");
  return expected;
}

export function committedLineAgorot(row: CommittedExpenseRow, expected: number): number {
  const amount = row.meal_price === null ? cents(row.price) : cents(row.meal_price) * expected;
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("סכום הוצאה אינו תקין");
  return amount;
}

export function estimateCommittedAgorot(
  rows: readonly CommittedExpenseRow[],
  settings: GuestCostSettings | null,
): number {
  const expected = savedMealCount(settings);
  const seen = new Set<string>();
  let totalCents = 0;
  for (const row of rows) {
    if (!row.id || seen.has(row.id)) throw new Error("רשימת ההוצאות אינה שלמה");
    seen.add(row.id);
    const lineCents = committedLineAgorot(row, expected);
    if (!Number.isSafeInteger(totalCents + lineCents)) throw new Error("סכום ההוצאות גדול מדי");
    totalCents += lineCents;
  }
  return totalCents;
}

export function estimateCommittedExpenses(
  rows: readonly CommittedExpenseRow[],
  settings: GuestCostSettings | null,
): number {
  return estimateCommittedAgorot(rows, settings) / 100;
}
