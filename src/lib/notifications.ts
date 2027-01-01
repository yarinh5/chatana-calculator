import { israelToday } from "./dashboard-overview.ts";
import { seatingIssueLabels, type SeatingOverview } from "./seating-overview.ts";
import type { BudgetComparison } from "./budget-comparison.ts";
import { stableNoticeKey } from "./notice-key.ts";

export type NoticeCategory =
  "payment" | "rsvp" | "task" | "document" | "wedding" | "subscription" | "budget" | "seating";

export const DEFAULT_ENABLED_NOTICE_CATEGORIES: readonly NoticeCategory[] = [
  "subscription",
  "payment",
  "rsvp",
  "task",
  "document",
  "budget",
  "seating",
  "wedding",
];

export type SeatingNoticeFocus = "confirmed" | "unassigned" | "conflicts";

export type Notice = {
  id: string;
  category: NoticeCategory;
  severity: "urgent" | "soon" | "info";
  title: string;
  detail: string;
  path: string;
  expenseId?: string;
  taskId?: string;
  seatingFocus?: SeatingNoticeFocus;
};

/** Applies the user's display preferences without mutating source notices. */
export function projectNoticesForDisplay(
  notices: readonly Notice[],
  enabledCategories: ReadonlySet<NoticeCategory>,
  readIds: ReadonlySet<string>,
  filter: NoticeCategory | "all",
  showRead: boolean,
) {
  const enabled = notices.filter((notice) => enabledCategories.has(notice.category));
  return {
    enabled,
    visible: enabled.filter(
      (notice) =>
        (filter === "all" || notice.category === filter) && (showRead || !readIds.has(notice.id)),
    ),
    unreadCount: enabled.filter((notice) => !readIds.has(notice.id)).length,
  };
}

/** Pass only identifiers in history. Destinations still need access and matching workspace data. */
export function noticeLinkState(notice: Notice, eventId: string) {
  if (notice.category === "task" && notice.taskId)
    return { taskNotice: { eventId, taskId: notice.taskId } };
  if (notice.category === "payment" && notice.expenseId)
    return { paymentNotice: { eventId, expenseId: notice.expenseId } };
  if (notice.category === "rsvp") return { rsvpNotice: { eventId, filter: "unanswered" as const } };
  if (notice.category === "seating" && notice.seatingFocus)
    return { seatingNotice: { eventId, focus: notice.seatingFocus } };
  return undefined;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function noticeTarget(
  state: unknown,
  key: "paymentNotice" | "taskNotice" | "rsvpNotice" | "seatingNotice",
  eventId: string | null,
) {
  if (!state || typeof state !== "object" || !(key in state)) return undefined;
  const target = (state as Record<string, unknown>)[key];
  if (
    !eventId ||
    !uuid.test(eventId) ||
    !target ||
    typeof target !== "object" ||
    !("eventId" in target) ||
    target.eventId !== eventId
  )
    return null;
  return target;
}

export function resolveSeatingNoticeTarget(
  state: unknown,
  eventId: string | null,
  canViewGuests: boolean,
  canViewRsvp: boolean,
): SeatingNoticeFocus | null {
  const target = noticeTarget(state, "seatingNotice", eventId);
  if (!canViewGuests || !target || !("focus" in target)) return null;
  const focus = target.focus;
  if (focus === "confirmed" && canViewRsvp) return focus;
  return focus === "conflicts" || focus === "unassigned" ? focus : null;
}

export function resolvePaymentNoticeTarget(
  state: unknown,
  activeEventId: string | null,
  canViewExpensePayments: boolean,
): { requested: boolean; expenseId: string | null } {
  const target = noticeTarget(state, "paymentNotice", activeEventId);
  const id = target && "expenseId" in target ? target.expenseId : null;
  return {
    requested: target !== undefined,
    expenseId: canViewExpensePayments && typeof id === "string" && uuid.test(id) ? id : null,
  };
}

export function resolveTaskNoticeTarget(
  state: unknown,
  eventId: string,
  tasks: readonly { id: string }[],
) {
  const target = noticeTarget(state, "taskNotice", eventId);
  const id = target && "taskId" in target ? target.taskId : null;
  return {
    requested: target !== undefined,
    taskId:
      typeof id === "string" && uuid.test(id) && tasks.some((task) => task.id === id) ? id : null,
  };
}

export function isUnansweredNotice(state: unknown, eventId: string | null) {
  const target = noticeTarget(state, "rsvpNotice", eventId);
  return !!target && "filter" in target && target.filter === "unanswered";
}

export type NoticeInput = {
  today: string;
  weddingDate?: string | null;
  subscription?: {
    status: "trial_active" | "premium_active" | "trial_expired" | "premium_expired";
    expiresAt: string | null;
  } | null;
  rsvp?: { totalGroups: number; unansweredGroups: number } | null;
  payments?:
    | readonly {
        id: string;
        name: string;
        part?: "deposit" | "balance";
        dueDate: string;
        dueAmount: number;
        forecastCount?: number;
      }[]
    | null;
  tasks?: readonly { id: string; title: string; dueDate: string; done: boolean }[] | null;
  missingDocuments?: number | null;
  documentNoticeKey?: string | null;
  seating?: SeatingOverview | null;
  budget?: BudgetComparison | null;
};

const DAY_MS = 86_400_000;

function expiryDayInIsrael(expiresAt: string): string | null {
  const timestamp = Date.parse(expiresAt);
  return Number.isFinite(timestamp) ? israelToday(new Date(timestamp)) : null;
}

function dayOffset(today: string, date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(today) || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    return null;
  }
  const first = Date.parse(`${today}T00:00:00Z`);
  const second = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(first) || !Number.isFinite(second)) return null;
  if (new Date(first).toISOString().slice(0, 10) !== today) return null;
  if (new Date(second).toISOString().slice(0, 10) !== date) return null;
  return Math.round((second - first) / DAY_MS);
}

/** A deterministic, in-app projection. It never claims that a message was sent. */
export function createNotices(input: NoticeInput): Notice[] {
  if (dayOffset(input.today, input.today) === null) throw new Error("תאריך היום אינו תקין");
  const notices: Notice[] = [];
  const weddingDays = input.weddingDate ? dayOffset(input.today, input.weddingDate) : null;

  if (input.subscription) {
    const expiryDay = input.subscription.expiresAt
      ? expiryDayInIsrael(input.subscription.expiresAt)
      : null;
    const days = expiryDay ? dayOffset(input.today, expiryDay) : null;
    if (
      input.subscription.status === "trial_expired" ||
      input.subscription.status === "premium_expired"
    ) {
      notices.push({
        id: `subscription:${input.subscription.status}`,
        category: "subscription",
        severity: "urgent",
        title: "תוקף המנוי הסתיים",
        detail: "המידע שלכם שמור. אפשר לצפות בו ולהמשיך אחרי חידוש הגישה.",
        path: "/pricing",
      });
    } else if (days !== null && days >= 0 && days <= 7 && expiryDay) {
      notices.push({
        id: `subscription:${input.subscription.status}:${expiryDay}`,
        category: "subscription",
        severity: days <= 2 ? "urgent" : "soon",
        title: "המנוי עומד להסתיים",
        detail:
          days === 0
            ? "הגישה הפעילה מסתיימת היום."
            : days === 1
              ? "נותר יום אחד לגישה הפעילה."
              : days === 2
                ? "נותרו יומיים לגישה הפעילה."
                : `נותרו ${days} ימים לגישה הפעילה.`,
        path: "/pricing",
      });
    }
  }

  const budget = input.budget;
  if (
    budget?.kind === "ready" &&
    Number.isSafeInteger(budget.overrunAgorot) &&
    budget.overrunAgorot > 0
  ) {
    const digits = String(budget.overrunAgorot).padStart(3, "0");
    const amount = Number(digits.slice(0, -2)).toLocaleString("he-IL") + "." + digits.slice(-2);
    const key = stableNoticeKey([
      `plan:${budget.plannedAgorot}`,
      `costs:${budget.committedAgorot}`,
    ]);
    notices.push({
      id: `budget:overrun:${key}`,
      category: "budget",
      severity: "urgent",
      title: "חריגה ממסגרת התקציב",
      detail:
        `סכום ההתחייבויות הצפוי גבוה ממסגרת התקציב השמורה ב־₪${amount}.` +
        (budget.invitedFromList === null
          ? ""
          : ` החישוב לפי רשימת המוזמנים (${budget.invitedFromList.toLocaleString("he-IL")}).`),
      path: "/dashboard",
    });
  }

  const seating = input.seating;
  if (seating) {
    const unseated = seating.confirmedUnseated ?? seating.unseated;
    if (seating.unseatedKey && Number.isSafeInteger(unseated) && unseated > 0) {
      notices.push({
        id: `seating:unseated:${seating.unseatedKey}`,
        category: "seating",
        seatingFocus: seating.confirmedUnseated === null ? "unassigned" : "confirmed",
        severity: "soon",
        title:
          seating.confirmedUnseated === null
            ? "מוזמנים ללא שולחן"
            : "אורחים שאישרו ועדיין אין להם שולחן",
        detail: `נותרו לשיבוץ בסקיצה הפעילה · ${unseated}`,
        path: "/seating",
      });
    }
    const issues = seatingIssueLabels(seating);
    if (seating.conflictsKey && issues.length) {
      notices.push({
        id: `seating:conflicts:${seating.conflictsKey}`,
        category: "seating",
        seatingFocus: "conflicts",
        severity: "urgent",
        title: "חריגות בסידורי ההושבה",
        detail: issues.join(" • "),
        path: "/seating",
      });
    }
  }

  for (const payment of input.payments ?? []) {
    const days = dayOffset(input.today, payment.dueDate);
    if (days === null || !Number.isFinite(payment.dueAmount) || payment.dueAmount <= 0 || days > 7)
      continue;
    notices.push({
      id: `payment:${payment.id}:${payment.part ?? "expense"}:${payment.dueDate}`,
      category: "payment",
      severity: days < 0 ? "urgent" : "soon",
      title: days < 0 ? "תשלום באיחור" : "תשלום קרוב",
      detail:
        `${payment.name}${payment.part ? ` · ${payment.part === "deposit" ? "מקדמה" : "יתרה"}` : ""} · ${payment.dueDate}` +
        (payment.forecastCount === undefined
          ? ""
          : ` · ₪${payment.dueAmount.toLocaleString("he-IL", { maximumFractionDigits: 2 })} לפי תחזית של ${payment.forecastCount.toLocaleString("he-IL")} מנות`),
      path: "/dashboard",
      expenseId: payment.id,
    });
  }

  if (
    input.rsvp &&
    Number.isInteger(input.rsvp.totalGroups) &&
    Number.isInteger(input.rsvp.unansweredGroups) &&
    input.rsvp.totalGroups >= input.rsvp.unansweredGroups &&
    input.rsvp.unansweredGroups > 0 &&
    weddingDays !== null &&
    weddingDays >= 0 &&
    weddingDays <= 60
  ) {
    notices.push({
      id: `rsvp:unanswered:${input.weddingDate}`,
      category: "rsvp",
      severity: weddingDays <= 14 ? "urgent" : "soon",
      title: "ממתינים לאישורי הגעה",
      detail:
        input.rsvp.unansweredGroups === 1
          ? "קבוצה אחת עדיין לא השיבה."
          : `${input.rsvp.unansweredGroups} קבוצות עדיין לא השיבו.`,
      path: "/rsvp",
    });
  }

  for (const task of input.tasks ?? []) {
    const days = dayOffset(input.today, task.dueDate);
    if (task.done || days === null || days >= 0) continue;
    notices.push({
      id: `task:${task.id}:${task.dueDate}`,
      category: "task",
      severity: "urgent",
      title: "משימה באיחור",
      detail: task.title,
      path: "/tasks",
      taskId: task.id,
    });
  }

  if (Number.isSafeInteger(input.missingDocuments) && Number(input.missingDocuments) > 0) {
    notices.push({
      id: input.documentNoticeKey
        ? `document:missing:${input.documentNoticeKey}`
        : "document:missing",
      category: "document",
      severity: "info",
      title: "חוזי ספקים חסרים",
      detail:
        input.missingDocuments === 1
          ? "ספק אחד נסגר ללא חוזה מקושר."
          : `ל־${input.missingDocuments} ספקים שנסגרו אין חוזה מקושר.`,
      path: "/documents",
    });
  }

  if (weddingDays !== null && [30, 7, 1, 0].includes(weddingDays)) {
    notices.push({
      id: `wedding:${input.weddingDate}:${weddingDays}`,
      category: "wedding",
      severity: weddingDays <= 1 ? "urgent" : "info",
      title: weddingDays === 0 ? "יום החתונה הגיע" : "החתונה מתקרבת",
      detail: weddingDays === 0 ? "מאחלים לכם יום שמח!" : `נותרו ${weddingDays} ימים לחתונה.`,
      path: "/dashboard",
    });
  }

  const unique = new Map<string, Notice>();
  for (const notice of notices) unique.set(notice.id, notice);
  const rank = { urgent: 0, soon: 1, info: 2 };
  return [...unique.values()].sort(
    (a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id),
  );
}
