import { wholeAgorot } from "./agorot.ts";
import {
  estimateCommittedAgorot,
  type CommittedExpenseRow,
  type GuestCostSettings,
} from "./expense-pricing.ts";
import type { Evidence } from "./health-score-evidence.ts";

export type GuestCounts = { groups: number; invited: number };
export type BudgetRows = {
  planAmount: number | null;
  expenses: readonly CommittedExpenseRow[];
  settings: { attendance_rate: number; reserve: number } | null;
};
export type BudgetComparison =
  | {
      kind: "ready";
      plannedAgorot: number;
      committedAgorot: number;
      overrunAgorot: number;
      invitedFromList: number | null;
    }
  | { kind: "unavailable"; reason: string };

const unavailable = (reason: string): BudgetComparison => ({ kind: "unavailable", reason });

/** Shared costs always use complete invitation groups, never an editor's manual count. */
export function listPricing(
  settings: BudgetRows["settings"],
  guestCounts?: Evidence<GuestCounts>,
): Evidence<GuestCostSettings> {
  if (!guestCounts || guestCounts.status === "unavailable") {
    const suffix = guestCounts ? ` · ${guestCounts.reason}` : "";
    return {
      status: "unavailable",
      reason: `חסרה רשימת מוזמנים מלאה לחישוב הוצאה לפי אורח${suffix}`,
    };
  }
  const { groups, invited } = guestCounts.data;
  if (
    !Number.isSafeInteger(groups) ||
    groups < 1 ||
    !Number.isSafeInteger(invited) ||
    invited < groups
  ) {
    return { status: "unavailable", reason: "אין קבוצות הזמנה תקינות לחישוב הוצאה לפי אורח" };
  }
  if (
    !settings ||
    !Number.isFinite(settings.attendance_rate) ||
    settings.attendance_rate < 0 ||
    settings.attendance_rate > 100 ||
    !Number.isSafeInteger(settings.reserve) ||
    settings.reserve < 0
  ) {
    return { status: "unavailable", reason: "שיעור ההגעה או הרזרבה השמורים חסרים או אינם תקינים" };
  }
  return { status: "ready", data: { ...settings, total_invited: invited } };
}

/** Compare the full saved commitment with the event target, independent of payments. */
export function compareBudget(
  source: Evidence<BudgetRows>,
  guestCounts?: Evidence<GuestCounts>,
): BudgetComparison {
  if (source.status === "unavailable") return unavailable(source.reason);
  const { planAmount, expenses, settings } = source.data;
  if (planAmount === null) return unavailable("אין מסגרת תקציב כוללת שמורה");
  const plannedAgorot = wholeAgorot(planAmount);
  if (plannedAgorot === null) return unavailable("מסגרת התקציב השמורה אינה תקינה");
  if (expenses.length === 0) return unavailable("אין הוצאות שמורות להשוואה למסגרת התקציב");

  let pricing = { total_invited: 0, attendance_rate: 0, reserve: 0 };
  let invitedFromList: number | null = null;
  if (expenses.some((expense) => expense.meal_price !== null)) {
    const result = listPricing(settings, guestCounts);
    if (result.status === "unavailable") return unavailable(result.reason);
    pricing = result.data;
    invitedFromList = pricing.total_invited;
  }
  try {
    const committedAgorot = estimateCommittedAgorot(expenses, pricing);
    return {
      kind: "ready",
      invitedFromList,
      plannedAgorot,
      committedAgorot,
      overrunAgorot: Math.max(0, committedAgorot - plannedAgorot),
    };
  } catch {
    return unavailable("מחירי ההוצאות השמורות חסרים או אינם עקביים");
  }
}
