import { calculateHealthScore, type HealthArea, type HealthScoreInput } from "./health-score.ts";
import { wholeAgorot } from "./agorot.ts";
import { derivePaymentDueItems, type ExpensePaymentNoticeSource } from "./payment-notices.ts";
import type { Payment } from "./payments.ts";
import type { SavedSeatingLayout } from "./seating-persistence.ts";
import type { DocumentRequirementSummary } from "./document-requirements.ts";
import { estimateCommittedExpenses, type CommittedExpenseRow } from "./expense-pricing.ts";

export type Evidence<T> = { status: "ready"; data: T } | { status: "unavailable"; reason: string };
type RsvpCounts = { groups: number; respondedGroups: number };
type VendorCounts = { total: number; booked: number; cancelled: number };
type PaymentRows = { expenses: ExpensePaymentNoticeSource[]; payments: Payment[] };
type TaskRows = readonly { id: string; status: string; due_date: string | null }[];
type GuestCounts = { groups: number; invited: number };
type BudgetRows = {
  planAmount: number | null;
  expenses: readonly CommittedExpenseRow[];
  settings: { attendance_rate: number; reserve: number } | null;
};

export type HealthAreaEvidence = {
  summary: string;
  missingReason: string | null;
  informational?: boolean;
};

const unavailable = (reason: string): HealthAreaEvidence => ({
  summary: "",
  missingReason: reason,
});
const available = (summary: string): HealthAreaEvidence => ({ summary, missingReason: null });
const informational = (message: string): HealthAreaEvidence => ({
  summary: "",
  missingReason: message,
  informational: true,
});
const validDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
const formatMoney = (value: number) =>
  new Intl.NumberFormat("he-IL", {
    maximumFractionDigits: 2,
  }).format(value);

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

function budgetSignal(source: Evidence<BudgetRows>, guestCounts?: Evidence<GuestCounts>) {
  if (source.status === "unavailable") return { value: null, detail: unavailable(source.reason) };
  const { planAmount, expenses, settings } = source.data;
  if (planAmount === null) {
    return { value: null, detail: unavailable("אין מסגרת תקציב כוללת שמורה") };
  }
  if (wholeAgorot(planAmount) === null) {
    return { value: null, detail: unavailable("מסגרת התקציב השמורה אינה תקינה") };
  }
  if (planAmount === 0) {
    return { value: null, detail: unavailable("מסגרת תקציב של ₪0 אינה ניתנת לשקלול") };
  }
  if (expenses.length === 0) {
    return { value: null, detail: unavailable("אין הוצאות שמורות להשוואה למסגרת התקציב") };
  }
  const hasMealExpense = expenses.some((expense) => expense.meal_price !== null);
  let totalInvited = 0;
  if (hasMealExpense) {
    if (!guestCounts || guestCounts.status === "unavailable") {
      return {
        value: null,
        detail: unavailable(
          guestCounts?.status === "unavailable"
            ? `חסרה רשימת מוזמנים מלאה לחישוב הוצאה לפי אורח: ${guestCounts.reason}`
            : "חסרה רשימת מוזמנים מלאה לחישוב הוצאה לפי אורח",
        ),
      };
    }
    if (
      !Number.isSafeInteger(guestCounts.data.groups) ||
      guestCounts.data.groups < 1 ||
      !Number.isSafeInteger(guestCounts.data.invited) ||
      guestCounts.data.invited < 1
    ) {
      return { value: null, detail: unavailable("אין קבוצות הזמנה תקינות לחישוב הוצאה לפי אורח") };
    }
    totalInvited = guestCounts.data.invited;
    if (
      !settings ||
      !Number.isFinite(settings.attendance_rate) ||
      settings.attendance_rate < 0 ||
      settings.attendance_rate > 100 ||
      !Number.isSafeInteger(settings.reserve) ||
      settings.reserve < 0
    ) {
      return {
        value: null,
        detail: unavailable("שיעור ההגעה או הרזרבה השמורים חסרים או אינם תקינים"),
      };
    }
  }
  try {
    const projectedAmount = estimateCommittedExpenses(expenses, {
      total_invited: totalInvited,
      attendance_rate: hasMealExpense ? settings!.attendance_rate : 0,
      reserve: hasMealExpense ? settings!.reserve : 0,
    });
    if (projectedAmount <= 0) {
      return { value: null, detail: unavailable("אין התחייבות כספית חיובית שמורה להשוואה") };
    }
    return {
      value: { plannedAmount: planAmount, projectedAmount },
      detail: available(
        `מסגרת ₪${formatMoney(planAmount)} · התחייבות צפויה ₪${formatMoney(projectedAmount)}`,
      ),
    };
  } catch {
    return { value: null, detail: unavailable("מחירי ההוצאות השמורות חסרים או אינם עקביים") };
  }
}

function taskSignal(source: Evidence<TaskRows>, today: string) {
  if (source.status === "unavailable") return { value: null, detail: unavailable(source.reason) };
  if (!validDate(today)) return { value: null, detail: unavailable("תאריך היום אינו תקין") };
  if (source.data.length === 0) {
    return { value: null, detail: unavailable("אין משימות שמורות למדידת התקדמות") };
  }
  let previousId = "";
  let openCount = 0;
  let overdueCount = 0;
  for (const task of source.data) {
    if (
      typeof task.id !== "string" ||
      !task.id ||
      task.id <= previousId ||
      !["todo", "in_progress", "done"].includes(task.status) ||
      (task.due_date !== null && !validDate(task.due_date))
    ) {
      return { value: null, detail: unavailable("נתוני המשימות השמורות אינם עקביים") };
    }
    previousId = task.id;
    if (task.status === "done") continue;
    if (task.due_date === null) {
      return { value: null, detail: unavailable("יש משימות פתוחות ללא תאריך יעד") };
    }
    openCount += 1;
    if (task.due_date < today) overdueCount += 1;
  }
  if (!Number.isSafeInteger(openCount) || !Number.isSafeInteger(overdueCount)) {
    return { value: null, detail: unavailable("כמות המשימות אינה תקינה") };
  }
  return {
    value: { openCount, overdueCount },
    detail: available(`משימות פתוחות: ${openCount} · באיחור: ${overdueCount}`),
  };
}

function seatingDetail(source: Evidence<SavedSeatingLayout | null>): HealthAreaEvidence {
  if (source.status === "unavailable") return unavailable(source.reason);
  if (!source.data) return unavailable("אין סקיצת הושבה פעילה שמורה");
  const tables = source.data.plan.tables.length;
  const assignedPlaces = source.data.plan.assignments.reduce(
    (total, assignment) => total + assignment.count,
    0,
  );
  if (!Number.isSafeInteger(assignedPlaces) || assignedPlaces < 0) {
    return unavailable("נתוני השיבוץ השמור אינם תקינים");
  }
  return informational(
    `${tables} שולחנות בסקיצה הפעילה · ${assignedPlaces} מקומות משובצים. ציון הושבה ממתין להגדרת בסיס המוזמנים.`,
  );
}

/** Builds a score only from sources wired into the health metric. */
export function buildHealthScoreEvidence(input: {
  daysUntilWedding: number | null;
  today: string;
  rsvp: Evidence<RsvpCounts>;
  vendors: Evidence<VendorCounts>;
  payments: Evidence<PaymentRows>;
  tasks?: Evidence<TaskRows>;
  documents?: Evidence<DocumentRequirementSummary>;
  seating?: Evidence<SavedSeatingLayout | null>;
  budget?: Evidence<BudgetRows>;
  guestCounts?: Evidence<GuestCounts>;
}) {
  const details: Record<HealthArea, HealthAreaEvidence> = {
    budget: unavailable("אין מסגרת תקציב כוללת שמורה שאפשר להשוות לה עלויות"),
    payments: unavailable("נתוני תשלומים אינם זמינים"),
    rsvp: unavailable("נתוני אישורי הגעה אינם זמינים"),
    vendors: unavailable("נתוני ספקים אינם זמינים"),
    tasks: unavailable("משימות נשמרות, אך טרם חוברו לחישוב המדד"),
    seating: unavailable("סקיצות הושבה נשמרות, אך טרם חוברו לחישוב המדד"),
    documents: unavailable("נתוני חוזי הספקים אינם זמינים"),
  };
  const scoreInput: HealthScoreInput = { daysUntilWedding: input.daysUntilWedding };

  if (input.budget) {
    const budget = budgetSignal(input.budget, input.guestCounts);
    if (budget.value) scoreInput.budget = budget.value;
    details.budget = budget.detail;
  }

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

  if (input.tasks) {
    const task = taskSignal(input.tasks, input.today);
    if (task.value) scoreInput.tasks = task.value;
    details.tasks = task.detail;
  }
  if (input.seating) details.seating = seatingDetail(input.seating);
  if (input.documents?.status === "unavailable") {
    details.documents = unavailable(input.documents.reason);
  } else if (input.documents) {
    const { requiredCount, completeCount, missingCount } = input.documents.data;
    if (
      !Number.isSafeInteger(requiredCount) ||
      !Number.isSafeInteger(completeCount) ||
      completeCount < 0 ||
      completeCount > requiredCount ||
      missingCount !== requiredCount - completeCount
    ) {
      details.documents = unavailable("נתוני חוזי הספקים אינם תקינים");
    } else if (requiredCount === 0) {
      details.documents = unavailable("אין ספקים שנסגרו לבדיקת חוזים");
    } else {
      scoreInput.documents = { requiredCount, completeCount };
      details.documents = available(
        `ספקים שנסגרו עם חוזה מקושר · ${completeCount} מתוך ${requiredCount}`,
      );
    }
  }

  const result = calculateHealthScore(scoreInput);
  if (input.daysUntilWedding === null) {
    for (const area of ["rsvp", "vendors", "documents"] as const) {
      if (details[area].missingReason === null) {
        details[area] = unavailable("אין תאריך חתונה תקין לשקלול הדחיפות");
      }
    }
  }
  return { result, details };
}
