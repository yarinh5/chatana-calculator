import { calculateHealthScore, type HealthArea, type HealthScoreInput } from "./health-score.ts";
import { wholeAgorot } from "./agorot.ts";
import { derivePaymentDueItems, type ExpensePaymentNoticeSource } from "./payment-notices.ts";
import { isFuturePayment, type PaymentMovement } from "./payments.ts";
import type { SeatingOverview } from "./seating-overview.ts";
import { summarizeTasks, type WeddingTask } from "./task-domain.ts";
import type { DocumentRequirementSummary } from "./document-requirements.ts";
import { compareBudget, type BudgetRows, type GuestCounts } from "./budget-comparison.ts";

export type Evidence<T> = { status: "ready"; data: T } | { status: "unavailable"; reason: string };
type RsvpCounts = { groups: number; respondedGroups: number };
type VendorCounts = {
  total: number;
  booked: number;
  cancelled: number;
  requiredCount?: number;
  confirmedCount?: number;
};
type PaymentRows = { expenses: ExpensePaymentNoticeSource[]; payments: PaymentMovement[] };
type TaskRows = readonly { id: string; status: WeddingTask["status"]; due_date: string | null }[];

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
        .filter(
          (payment) =>
            payment.expenseId === expense.id && !isFuturePayment(payment.paymentDate, today),
        )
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
  if (source.status === "ready" && source.data.planAmount === 0) {
    return { value: null, detail: unavailable("מסגרת תקציב של ₪0 אינה ניתנת לשקלול") };
  }
  const comparison = compareBudget(source, guestCounts);
  if (comparison.kind === "unavailable") {
    return { value: null, detail: unavailable(comparison.reason) };
  }
  if (comparison.committedAgorot === 0) {
    return { value: null, detail: unavailable("אין התחייבות כספית חיובית שמורה להשוואה") };
  }
  const plannedAmount = comparison.plannedAgorot / 100;
  const projectedAmount = comparison.committedAgorot / 100;
  return {
    value: { plannedAmount, projectedAmount },
    detail: available(
      `מסגרת ₪${formatMoney(plannedAmount)} · התחייבות צפויה ₪${formatMoney(projectedAmount)}` +
        (comparison.invitedFromList === null
          ? ""
          : ` · לפי רשימת המוזמנים (${comparison.invitedFromList.toLocaleString("he-IL")})`),
    ),
  };
}

function taskSignal(source: Evidence<TaskRows>, today: string) {
  if (source.status === "unavailable") return { value: null, detail: unavailable(source.reason) };
  if (!validDate(today)) return { value: null, detail: unavailable("תאריך היום אינו תקין") };
  if (source.data.length === 0) {
    return { value: null, detail: unavailable("אין משימות שמורות למדידת התקדמות") };
  }
  let previousId = "";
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
  }
  const { open: openCount, overdue: overdueCount } = summarizeTasks(
    source.data.map((task) => ({ status: task.status, dueDate: task.due_date })),
    today,
  );
  return {
    value: { openCount, overdueCount },
    detail: available(`משימות פתוחות: ${openCount} · באיחור: ${overdueCount}`),
  };
}

function seatingSignal(source: Evidence<SeatingOverview | null>): {
  value: HealthScoreInput["seating"];
  detail: HealthAreaEvidence;
} {
  if (source.status === "unavailable") return { value: null, detail: unavailable(source.reason) };
  if (!source.data) return { value: null, detail: unavailable("אין סקיצת הושבה פעילה שמורה") };
  const { confirmed, confirmedUnseated, conflictsKey } = source.data;
  if (conflictsKey) {
    return {
      value: null,
      detail: informational("יש חריגות בסקיצה הפעילה. בדקו את ההושבה לפני חישוב הציון."),
    };
  }
  if (confirmed === null || confirmedUnseated === null) {
    return {
      value: null,
      detail: unavailable("נדרשת הרשאת צפייה באישורי הגעה לחישוב ציון ההושבה"),
    };
  }
  if (
    !Number.isSafeInteger(confirmed) ||
    !Number.isSafeInteger(confirmedUnseated) ||
    confirmed < 0 ||
    confirmedUnseated < 0 ||
    confirmedUnseated > confirmed
  ) {
    return { value: null, detail: unavailable("נתוני ההושבה אינם עקביים") };
  }
  if (confirmed === 0)
    return { value: null, detail: informational("טרם התקבלו אישורי הגעה לשקלול ההושבה") };
  const seatedCount = confirmed - confirmedUnseated;
  return {
    value: { guestCount: confirmed, seatedCount },
    detail: available(`שובצו ${seatedCount} מתוך ${confirmed} אורחים שאישרו הגעה`),
  };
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
  seating?: Evidence<SeatingOverview | null>;
  budget?: Evidence<BudgetRows>;
  guestCounts?: Evidence<GuestCounts>;
}) {
  const details: Record<HealthArea, HealthAreaEvidence> = {
    budget: unavailable("אין מסגרת תקציב כוללת שמורה שאפשר להשוות לה עלויות"),
    payments: unavailable("נתוני תשלומים אינם זמינים"),
    rsvp: unavailable("נתוני אישורי הגעה אינם זמינים"),
    vendors: unavailable("נתוני ספקים אינם זמינים"),
    tasks: unavailable("משימות נשמרות, אך טרם חוברו לחישוב המדד"),
    seating: unavailable("נתוני הסקיצה הפעילה אינם זמינים"),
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
      const { requiredCount, confirmedCount } = input.vendors.data;
      if (
        (requiredCount === 0 && confirmedCount === 0) ||
        (requiredCount === undefined && confirmedCount === undefined)
      ) {
        details.vendors = informational(
          `${booked} מתוך ${total - cancelled} ספקים פעילים סגורים. אין סימון ספקים נדרשים. אפשר לסמן אותם בעריכת ספק.`,
        );
      } else if (
        requiredCount !== undefined &&
        confirmedCount !== undefined &&
        Number.isSafeInteger(requiredCount) &&
        Number.isSafeInteger(confirmedCount) &&
        requiredCount > 0 &&
        requiredCount <= total &&
        confirmedCount >= 0 &&
        confirmedCount <= Math.min(requiredCount, booked) &&
        requiredCount - confirmedCount <= total - booked
      ) {
        scoreInput.vendors = { requiredCount, confirmedCount };
        details.vendors = available(
          `ספקים נדרשים שנסגרו · ${confirmedCount} מתוך ${requiredCount}`,
        );
      } else {
        details.vendors = unavailable("נתוני הספקים הנדרשים אינם תקינים");
      }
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
  if (input.seating) {
    const seating = seatingSignal(input.seating);
    if (seating.value) scoreInput.seating = seating.value;
    details.seating = seating.detail;
  }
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
    for (const area of ["rsvp", "vendors", "documents", "seating"] as const) {
      if (details[area].missingReason === null) {
        details[area] = unavailable("אין תאריך חתונה תקין לשקלול הדחיפות");
      }
    }
  }
  return { result, details };
}
