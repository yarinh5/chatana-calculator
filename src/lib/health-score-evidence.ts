import { calculateHealthScore, type HealthArea, type HealthScoreInput } from "./health-score.ts";
import { derivePaymentDueItems, type ExpensePaymentNoticeSource } from "./payment-notices.ts";
import type { Payment } from "./payments.ts";

export type Evidence<T> = { status: "ready"; data: T } | { status: "unavailable"; reason: string };
type RsvpCounts = { groups: number; respondedGroups: number };
type VendorCounts = { total: number; booked: number; cancelled: number };
type PaymentRows = { expenses: ExpensePaymentNoticeSource[]; payments: Payment[] };

export type HealthAreaEvidence = { summary: string; missingReason: string | null };

const unavailable = (reason: string): HealthAreaEvidence => ({
  summary: "",
  missingReason: reason,
});
const available = (summary: string): HealthAreaEvidence => ({ summary, missingReason: null });
const validDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const wholeAgorot = (value: number): number | null => {
  if (!Number.isFinite(value) || value < 0) return null;
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  return Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) <= 1e-7 ? rounded : null;
};

function paymentSignal(source: Evidence<PaymentRows>, today: string) {
  if (source.status === "unavailable") return { value: null, detail: unavailable(source.reason) };
  if (!validDate(today)) return { value: null, detail: unavailable("תאריך היום אינו תקין") };
  const { expenses, payments } = source.data;
  if (expenses.length === 0) {
    return { value: null, detail: unavailable("אין הוצאות שמורות לבדיקת תשלומים") };
  }
  if (!expenses.some((expense) => Number(expense.price) > 0)) {
    return { value: null, detail: unavailable("אין התחייבויות תשלום שמורות") };
  }
  const ids = new Set(expenses.map((expense) => expense.id));
  if (ids.size !== expenses.length || payments.some((payment) => !ids.has(payment.expenseId))) {
    return { value: null, detail: unavailable("נתוני התשלומים אינם עקביים") };
  }
  try {
    if (payments.some((payment) => wholeAgorot(payment.amount) === null)) {
      return { value: null, detail: unavailable("סכומי תשלום לא תקינים") };
    }
    const projection = derivePaymentDueItems(expenses, payments, today);
    if (projection.excludedVariableCount || projection.invalidExpenseCount) {
      return {
        value: null,
        detail: unavailable("חלק מההוצאות משתנות לפי אורח או מכילות סכום לא תקין"),
      };
    }
    if (expenses.some((expense) => Number(expense.price) <= 0)) {
      return { value: null, detail: unavailable("יש הוצאה ללא התחייבות כספית מוגדרת") };
    }
    for (const expense of expenses) {
      const amount = wholeAgorot(Number(expense.price));
      const recorded = payments
        .filter((payment) => payment.expenseId === expense.id)
        .reduce<number | null>((sum, payment) => {
          const paymentAmount = wholeAgorot(payment.amount);
          if (sum === null || paymentAmount === null) return null;
          const total = sum + paymentAmount;
          return Number.isSafeInteger(total) ? total : null;
        }, 0);
      if (recorded === null || amount === null) {
        return { value: null, detail: unavailable("סכומי תשלום לא תקינים") };
      }
      if (recorded > amount) {
        return { value: null, detail: unavailable("קיימת הוצאה ששולמה ביתר") };
      }
      if (recorded < amount) {
        if (
          !expense.balance_date ||
          !validDate(expense.balance_date) ||
          (expense.requires_deposit && (!expense.deposit_date || !validDate(expense.deposit_date)))
        ) {
          return {
            value: null,
            detail: unavailable("יש הוצאה שטרם שולמה ואין לה מועדי תשלום מלאים"),
          };
        }
      }
    }
    if (projection.items.some((item) => !validDate(item.dueDate))) {
      return { value: null, detail: unavailable("מועד תשלום שמור אינו תקין") };
    }
    const dueCount = new Set(projection.items.map((item) => item.id)).size;
    const overdueCount = new Set(
      projection.items.filter((item) => item.dueDate < today).map((item) => item.id),
    ).size;
    return {
      value: { dueCount, overdueCount },
      detail: available(`${dueCount} הוצאות עם יתרה מתוזמנת · ${overdueCount} באיחור`),
    };
  } catch {
    return { value: null, detail: unavailable("לא ניתן לאמת את נתוני התשלומים") };
  }
}

/** Builds a score only from saved aggregate evidence. Draft tasks, seating and documents are absent. */
export function buildHealthScoreEvidence(input: {
  daysUntilWedding: number | null;
  today: string;
  rsvp: Evidence<RsvpCounts>;
  vendors: Evidence<VendorCounts>;
  payments: Evidence<PaymentRows>;
}) {
  const details: Record<HealthArea, HealthAreaEvidence> = {
    budget: unavailable("אין מסגרת תקציב כוללת שמורה שאפשר להשוות לה עלויות"),
    payments: unavailable("נתוני תשלומים אינם זמינים"),
    rsvp: unavailable("נתוני אישורי הגעה אינם זמינים"),
    vendors: unavailable("נתוני ספקים אינם זמינים"),
    tasks: unavailable("משימות קיימות כרגע כטיוטה מקומית בלבד"),
    seating: unavailable("הושבה קיימת כרגע כטיוטה מקומית בלבד"),
    documents: unavailable("מסמכים קיימים כרגע כטיוטה מקומית בלבד"),
  };
  const scoreInput: HealthScoreInput = { daysUntilWedding: input.daysUntilWedding };

  if (input.rsvp.status === "ready") {
    const { groups, respondedGroups } = input.rsvp.data;
    if (
      Number.isSafeInteger(groups) &&
      groups > 0 &&
      Number.isSafeInteger(respondedGroups) &&
      respondedGroups >= 0 &&
      respondedGroups <= groups
    ) {
      scoreInput.rsvp = { invitedCount: groups, respondedCount: respondedGroups };
      details.rsvp = available(`${respondedGroups} מתוך ${groups} קבוצות הזמנה השיבו`);
    } else {
      details.rsvp = unavailable("אין קבוצות הזמנה תקינות למדידת מענה");
    }
  } else {
    details.rsvp = unavailable(input.rsvp.reason);
  }

  if (input.vendors.status === "ready") {
    const { total, booked, cancelled } = input.vendors.data;
    if (
      Number.isSafeInteger(total) &&
      Number.isSafeInteger(booked) &&
      Number.isSafeInteger(cancelled) &&
      total >= 0 &&
      booked >= 0 &&
      cancelled >= 0 &&
      booked + cancelled <= total
    ) {
      details.vendors = unavailable(
        `${booked} מתוך ${total - cancelled} ספקים ברשימה סומנו כסגורים; אין סימון ספקים נדרשים לשקלול מוכנות`,
      );
    } else {
      details.vendors = unavailable("אין ספקים תקינים למדידת מוכנות");
    }
  } else {
    details.vendors = unavailable(input.vendors.reason);
  }

  const payment = paymentSignal(input.payments, input.today);
  if (payment.value) scoreInput.payments = payment.value;
  details.payments = payment.detail;

  const result = calculateHealthScore(scoreInput);
  if (input.daysUntilWedding === null) {
    for (const area of ["rsvp", "vendors"] as const) {
      if (details[area].missingReason === null) {
        details[area] = unavailable("אין תאריך חתונה תקין לשקלול הדחיפות");
      }
    }
  }
  return { result, details };
}
