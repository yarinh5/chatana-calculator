import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Bell, CheckCheck } from "lucide-react";
import { AppTopBar } from "@/components/AppTopBar";
import { useAuth } from "@/hooks/use-auth";
import { useDocumentRequirements } from "@/hooks/useDocumentRequirements";
import { useNotificationState } from "@/hooks/useNotificationState";
import { usePaymentNoticeSource } from "@/hooks/usePaymentNoticeSource";
import { useRsvp } from "@/hooks/useRsvp";
import { useSubscription } from "@/hooks/useSubscription";
import { useTaskNoticeSource } from "@/hooks/useTaskNoticeSource";
import { useWorkspace } from "@/hooks/useWorkspace";
import { israelToday } from "@/lib/dashboard-overview";
import {
  createNotices,
  DEFAULT_ENABLED_NOTICE_CATEGORIES,
  projectNoticesForDisplay,
  type NoticeCategory,
} from "@/lib/notifications";
import { derivePaymentDueItems } from "@/lib/payment-notices";

const CATEGORY_LABELS: Record<NoticeCategory, string> = {
  payment: "תשלומים",
  rsvp: "אישורי הגעה",
  task: "משימות",
  document: "מסמכים",
  wedding: "יום החתונה",
  subscription: "מנוי",
};
const PREFERENCE_CATEGORIES = DEFAULT_ENABLED_NOTICE_CATEGORIES;

export default function Notifications() {
  const { session } = useAuth();
  const workspace = useWorkspace();
  const eventId = workspace.activeEventId;
  const canViewRsvp = !!workspace.activeWorkspace && workspace.can("rsvp_view");
  const canViewTasks = !!workspace.activeWorkspace && workspace.can("tasks_view");
  const rsvp = useRsvp(canViewRsvp ? eventId : null);
  const taskSource = useTaskNoticeSource(session?.user.id ?? null, eventId, canViewTasks);
  const subscription = useSubscription(eventId, { includeExpenseCount: false });
  const canViewPaymentNotices =
    !!workspace.activeWorkspace &&
    workspace.can("expenses_view") &&
    workspace.can("payments_view") &&
    subscription.plan === "premium" &&
    !subscription.loading &&
    !subscription.error;
  const paymentSource = usePaymentNoticeSource(
    eventId,
    session?.user.id ?? null,
    canViewPaymentNotices,
  );

  if (workspace.loading) return <State title="טוענים סביבת עבודה" />;
  if (workspace.error) return <State title="לא הצלחנו לטעון את סביבת העבודה" />;
  if (!workspace.activeWorkspace || !eventId) return <State title="אין סביבת עבודה פעילה" />;

  return (
    <div dir="rtl" className="min-h-screen bg-background text-foreground">
      <AppTopBar subscription={subscription} />
      <NotificationList
        key={`${session?.user.id ?? ""}:${eventId}`}
        eventId={eventId}
        userId={session?.user.id ?? null}
        weddingDate={workspace.activeWorkspace.wedding_date}
        subscription={subscription}
        rsvp={rsvp}
        canViewRsvp={canViewRsvp}
        taskSource={taskSource}
        canViewTasks={canViewTasks}
        canViewContracts={workspace.can("documents_view") && workspace.can("vendors_view")}
        paymentSource={paymentSource}
        canViewPaymentNotices={canViewPaymentNotices}
      />
    </div>
  );
}

function State({ title }: { title: string }) {
  return (
    <div
      dir="rtl"
      className="flex min-h-screen items-center justify-center bg-background p-4 text-center"
    >
      {title}
    </div>
  );
}

function NotificationList({
  eventId,
  userId,
  weddingDate,
  subscription,
  rsvp,
  canViewRsvp,
  taskSource,
  canViewTasks,
  canViewContracts,
  paymentSource,
  canViewPaymentNotices,
}: {
  eventId: string;
  userId: string | null;
  weddingDate: string | null;
  subscription: ReturnType<typeof useSubscription>;
  rsvp: ReturnType<typeof useRsvp>;
  canViewRsvp: boolean;
  taskSource: ReturnType<typeof useTaskNoticeSource>;
  canViewTasks: boolean;
  canViewContracts: boolean;
  paymentSource: ReturnType<typeof usePaymentNoticeSource>;
  canViewPaymentNotices: boolean;
}) {
  const notificationState = useNotificationState(userId, eventId, subscription.canEdit);
  const documents = useDocumentRequirements(userId, eventId, canViewContracts);
  const contractSummary = canViewContracts && !documents.refreshing ? documents.summary : undefined;
  const [actionError, setActionError] = useState<string | null>(null);
  const [filter, setFilter] = useState<NoticeCategory | "all">("all");
  const [showRead, setShowRead] = useState(true);
  const [today, setToday] = useState(israelToday);
  useEffect(() => {
    const timer = window.setInterval(() => setToday(israelToday()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const paymentProjection = useMemo(() => {
    if (!canViewPaymentNotices || paymentSource.error || !paymentSource.data)
      return { items: null, excludedVariableCount: 0, invalidExpenseCount: 0, error: false };
    try {
      return {
        ...derivePaymentDueItems(paymentSource.data.expenses, paymentSource.data.payments, today),
        error: false,
      };
    } catch {
      return { items: null, excludedVariableCount: 0, invalidExpenseCount: 0, error: true };
    }
  }, [canViewPaymentNotices, paymentSource.data, paymentSource.error, today]);
  const notices = useMemo(() => {
    const rsvpGroups = canViewRsvp && !rsvp.loading && !rsvp.error ? rsvp.rows : null;
    return createNotices({
      today,
      weddingDate,
      subscription: subscription.subscription
        ? { status: subscription.status, expiresAt: subscription.expiresAt }
        : null,
      rsvp: rsvpGroups
        ? {
            totalGroups: rsvpGroups.length,
            unansweredGroups: rsvpGroups.filter((row) =>
              ["not_sent", "sent", "awaiting_response"].includes(row.status),
            ).length,
          }
        : null,
      payments: paymentProjection.items,
      tasks: taskSource.tasks,
      missingDocuments: contractSummary?.missingCount,
      documentNoticeKey: contractSummary?.noticeKey,
    });
  }, [
    canViewRsvp,
    contractSummary,
    paymentProjection.items,
    rsvp.error,
    rsvp.loading,
    rsvp.rows,
    subscription,
    taskSource.tasks,
    today,
    weddingDate,
  ]);
  const availableCategories = PREFERENCE_CATEGORIES.filter(
    (category) =>
      (category !== "payment" || canViewPaymentNotices) &&
      (category !== "rsvp" || canViewRsvp) &&
      (category !== "task" || canViewTasks) &&
      (category !== "document" || canViewContracts),
  );
  const activeFilter = filter !== "all" && availableCategories.includes(filter) ? filter : "all";
  const { enabled, visible, unreadCount } = projectNoticesForDisplay(
    notices,
    notificationState.enabledCategories,
    notificationState.readIds,
    activeFilter,
    showRead,
  );
  const loadingSources =
    notificationState.loading ||
    (subscription.loading && !subscription.subscription) ||
    (canViewRsvp && rsvp.loading) ||
    (canViewTasks && taskSource.loading) ||
    (canViewContracts && (documents.loading || documents.refreshing)) ||
    (canViewPaymentNotices && paymentSource.isLoading);

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 md:px-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 font-display text-3xl">
            <Bell size={27} aria-hidden /> מרכז התראות
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {loadingSources
              ? "טוענים התראות ממקורות זמינים..."
              : notificationState.ready
                ? unreadCount === 1
                  ? "התראה אחת שלא נקראה"
                  : `${unreadCount} התראות שלא נקראו`
                : "מצב ההתראות השמורות אינו זמין"}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setActionError(null);
            void notificationState.markRead(enabled.map((notice) => notice.id)).then((ok) => {
              if (!ok) setActionError("לא הצלחנו לאמת את סימון ההתראות. רעננו ונסו שוב.");
            });
          }}
          disabled={!unreadCount || !notificationState.canWrite}
          className="inline-flex items-center gap-2 rounded-full border border-border px-4 py-2 text-sm disabled:opacity-40"
        >
          <CheckCheck size={16} /> סמן הכל כנקרא
        </button>
      </div>
      <p role="status" className="mb-5 rounded-xl border border-gold/40 bg-gold/10 p-4 text-sm">
        ההתראות מחושבות ממידע שמור ובהתאם להרשאות הצפייה. תזכורות תשלום מוצגות ל־Premium רק עבור
        הוצאות במחיר קבוע עם מועדי תשלום ויתרה פתוחה. סימון כנקרא והעדפות קטגוריות נשמרים לאירוע
        ולחשבון. הסינון והבחירה להציג נקראו זמניים למסך. לא נשלחות הודעות Push, דוא״ל או WhatsApp.
        {canViewContracts && " התראות על חוזים מתייחסות לספקים שנסגרו ללא חוזה מקושר."}
      </p>
      {subscription.isExpired && (
        <p className="mb-4 rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm">
          המנוי הסתיים. אפשר לצפות בהתראות; שינוי מצב נקרא והעדפות זמין אחרי חידוש הגישה.
        </p>
      )}
      {(notificationState.error || actionError) && (
        <div
          role="alert"
          className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
        >
          {actionError ??
            "לא הצלחנו לטעון את מצב ההתראות השמור. אפשר לצפות בהתראות הזמינות, אך שינוי העדפות וסימון נקרא חסומים עד לרענון מוצלח."}
          <button
            type="button"
            onClick={() => {
              setActionError(null);
              void notificationState.refresh();
            }}
            className="mr-3 underline"
          >
            נסו שוב
          </button>
        </div>
      )}
      {(subscription.error ||
        (canViewRsvp && rsvp.error) ||
        (canViewTasks && taskSource.error) ||
        (canViewPaymentNotices && (paymentSource.error || paymentProjection.error))) && (
        <p role="alert" className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
          חלק ממקורות הנתונים אינם זמינים כרגע; מוצגות רק התראות שניתן לאמת.
        </p>
      )}
      {canViewPaymentNotices && paymentProjection.excludedVariableCount > 0 && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm">
          {paymentProjection.excludedVariableCount} הוצאות במחיר לפי אורח אינן נכללות בהתראות
          התשלום, כי סכומן תלוי בחישוב מספר האורחים.
        </p>
      )}
      {canViewContracts && documents.error && (
        <div
          role="alert"
          className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
        >
          לא הצלחנו לבדוק אם חסרים חוזי ספקים. התראות על חוזים אינן זמינות כרגע.
          <button
            type="button"
            onClick={() => void documents.refresh()}
            disabled={documents.refreshing}
            className="mr-3 underline"
          >
            נסו שוב
          </button>
        </div>
      )}
      {canViewPaymentNotices && paymentProjection.invalidExpenseCount > 0 && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm">
          {paymentProjection.invalidExpenseCount} הוצאות עם נתוני מחיר או מקדמה לא תקינים לא נכללו
          בהתראות התשלום.
        </p>
      )}
      <fieldset className="mb-5 rounded-xl border border-border bg-card p-4">
        <legend className="px-2 text-sm font-semibold">העדפות התראות</legend>
        <p className="mb-3 text-xs text-muted-foreground">
          בחרו אילו התראות יופיעו כאן. הבחירה נשמרת לחשבון ולאירוע; היא אינה משנה הרשאות ואינה שולחת
          הודעות.
        </p>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
          {availableCategories.map((category) => (
            <label key={category} className="flex min-h-10 items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={notificationState.enabledCategories.has(category)}
                disabled={!notificationState.canWrite}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setActionError(null);
                  void notificationState.setCategoryEnabled(category, checked).then((ok) => {
                    if (!ok) setActionError("לא הצלחנו לאמת את שמירת ההעדפה. רעננו ונסו שוב.");
                  });
                }}
              />
              {CATEGORY_LABELS[category]}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <label className="text-sm">
          סוג התראה{" "}
          <select
            value={activeFilter}
            onChange={(event) => setFilter(event.target.value as NoticeCategory | "all")}
            className="mr-2 rounded-lg border border-border bg-card px-3 py-2"
          >
            <option value="all">הכול</option>
            {availableCategories.map((category) => (
              <option key={category} value={category}>
                {CATEGORY_LABELS[category]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={showRead}
            onChange={(event) => setShowRead(event.target.checked)}
          />
          הצג גם נקראו
        </label>
      </div>
      {!visible.length ? (
        <div className="rounded-2xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
          {loadingSources
            ? "טוענים התראות ממקורות זמינים..."
            : !enabled.length && notices.length
              ? "כל ההתראות הזמינות כבויות בהעדפות החשבון."
              : activeFilter !== "all" && !notificationState.enabledCategories.has(activeFilter)
                ? "סוג ההתראה הזה כבוי בהעדפות החשבון."
                : "אין התראות מאומתות לתצוגה הזו."}
        </div>
      ) : (
        <ul className="space-y-3">
          {visible.map((notice) => (
            <li key={notice.id} className="rounded-2xl border border-border bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-xs text-muted-foreground">
                    {CATEGORY_LABELS[notice.category]}
                  </p>
                  <h2 className="mt-1 font-semibold">{notice.title}</h2>
                  <p className="mt-1 text-sm text-muted-foreground">{notice.detail}</p>
                </div>
                <span className="rounded-full bg-secondary px-3 py-1 text-xs">
                  {notice.severity === "urgent"
                    ? "דחוף"
                    : notice.severity === "soon"
                      ? "בקרוב"
                      : "מידע"}
                </span>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
                <Link
                  to={notice.path}
                  state={
                    notice.category === "payment" && notice.expenseId
                      ? { paymentNotice: { eventId, expenseId: notice.expenseId } }
                      : undefined
                  }
                  className="font-medium underline"
                >
                  {notice.category === "payment"
                    ? "לתקציב ולתשלומים"
                    : notice.category === "document"
                      ? "למסמכים ולחוזים"
                      : "מעבר למסך"}
                </Link>
                <button
                  type="button"
                  disabled={!notificationState.canWrite}
                  onClick={() => {
                    setActionError(null);
                    const operation = notificationState.readIds.has(notice.id)
                      ? notificationState.markUnread(notice.id)
                      : notificationState.markRead([notice.id]);
                    void operation.then((ok) => {
                      if (!ok)
                        setActionError("לא הצלחנו לאמת את שינוי מצב ההתראה. רעננו ונסו שוב.");
                    });
                  }}
                  className="text-muted-foreground underline disabled:opacity-40"
                >
                  {notificationState.readIds.has(notice.id) ? "סמן כלא נקרא" : "סמן כנקרא"}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
