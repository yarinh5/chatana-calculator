import { useState } from "react";
import { Link } from "react-router-dom";
import { Bell, CheckCheck } from "lucide-react";
import { AppTopBar } from "@/components/AppTopBar";
import { WorkspaceLoadError } from "@/components/WorkspaceLoadError";
import { useAuth } from "@/hooks/use-auth";
import { useSubscription } from "@/hooks/useSubscription";
import { useWorkspace } from "@/hooks/useWorkspace";
import { useIsraelToday } from "@/hooks/useIsraelToday";
import { useEventNotices } from "@/hooks/useEventNotices";
import {
  noticeLinkState,
  projectNoticesForDisplay,
  type NoticeCategory,
} from "@/lib/notifications";

const CATEGORY_LABELS: Record<NoticeCategory, string> = {
  payment: "תשלומים",
  rsvp: "אישורי הגעה",
  task: "משימות",
  document: "מסמכים",
  budget: "תקציב",
  seating: "הושבה",
  wedding: "יום החתונה",
  subscription: "מנוי",
};
const destinationLabels: Partial<Record<NoticeCategory, string>> = {
  payment: "לתקציב ולתשלומים",
  task: "למשימה",
  rsvp: "לקבוצות שטרם השיבו",
  subscription: "לפרטי המנוי",
  wedding: "לסקירת האירוע",
  document: "למסמכים ולחוזים",
  budget: "לבדיקת התקציב",
  seating: "לסקיצת האולם",
};

export default function Notifications() {
  const { session } = useAuth();
  const workspace = useWorkspace();
  const eventId = workspace.activeEventId;
  const subscription = useSubscription(eventId, { includeExpenseCount: false });

  if (workspace.loading) return <State title="טוענים סביבת עבודה" />;
  if (workspace.error) return <WorkspaceLoadError />;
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
}: {
  eventId: string;
  userId: string | null;
  weddingDate: string | null;
  subscription: ReturnType<typeof useSubscription>;
}) {
  const { can } = useWorkspace();
  const today = useIsraelToday();
  const {
    notificationState,
    notices,
    availableCategories,
    loadingSources,
    partial,
    canViewContracts,
    documents,
    canViewPaymentNotices,
    paymentProjection,
    budgetIncomplete,
    budgetError,
    budgetSource,
    audience: { seating },
  } = useEventNotices({ userId, eventId, weddingDate, today, can, subscription });
  const [actionError, setActionError] = useState<string | null>(null);
  const [filter, setFilter] = useState<NoticeCategory | "all">("all");
  const [showRead, setShowRead] = useState(true);
  const heading = (
    <h1 className="flex items-center gap-2 font-display text-3xl">
      <Bell size={27} aria-hidden /> מרכז התראות
    </h1>
  );
  if (!notificationState.hasSnapshot) {
    return (
      <main className="mx-auto max-w-5xl space-y-5 px-4 py-8 md:px-6">
        {heading}
        {notificationState.error && !notificationState.refreshing ? (
          <div role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
            לא הצלחנו לטעון את העדפות ההתראות ואת מצב הקריאה.
            <button
              type="button"
              onClick={() => void notificationState.refresh()}
              className="mr-3 min-h-11 underline"
            >
              נסו שוב
            </button>
          </div>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">
            טוענים את העדפות ההתראות ואת מצב הקריאה…
          </p>
        )}
      </main>
    );
  }
  const activeFilter = filter !== "all" && availableCategories.includes(filter) ? filter : "all";
  const { enabled, visible, unreadCount } = projectNoticesForDisplay(
    notices,
    notificationState.enabledCategories,
    notificationState.readIds,
    activeFilter,
    showRead,
  );

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 md:px-6">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          {heading}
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
          disabled={loadingSources || !unreadCount || !notificationState.canWrite}
          className="inline-flex items-center gap-2 rounded-full border border-border px-4 py-2 text-sm disabled:opacity-40"
        >
          <CheckCheck size={16} /> סמן הכל כנקרא
        </button>
      </div>
      <p role="status" className="mb-5 rounded-xl border border-gold/40 bg-gold/10 p-4 text-sm">
        ההתראות מבוססות על מידע שמור בהתאם להרשאות הצפייה. ב־Premium מוצגות תזכורות לתשלומים עם מועד
        ויתרה פתוחה. בהוצאה לפי מנה הסכום הוא תחזית לפי רשימת המוזמנים, שיעור ההגעה והרזרבה השמורים.
        סימון כנקרא והעדפות נשמרים לאירוע ולחשבון. הסינון זמני. לא נשלחות הודעות Push, דוא״ל או
        WhatsApp.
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
          {notificationState.error
            ? "לא הצלחנו לרענן את ההתראות. מוצגים מצב הקריאה וההעדפות מהטעינה האחרונה, לצפייה בלבד."
            : actionError}
          <button
            type="button"
            disabled={notificationState.refreshing || notificationState.saving}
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
      {partial && (
        <p role="alert" className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
          חלק ממקורות הנתונים אינם זמינים כרגע. מוצגות רק התראות שניתן לאמת.
        </p>
      )}
      {seating.error && (
        <div
          role="alert"
          className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
        >
          {seating.error.message}
          <button type="button" className="mr-3 underline" onClick={() => void seating.refresh()}>
            בדקו שוב את ההושבה
          </button>
        </div>
      )}
      {budgetIncomplete && !loadingSources && (
        <div
          role="alert"
          className="mb-4 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
        >
          {budgetError ?? "לא ניתן לבדוק חריגה מהתקציב השמור."}
          {budgetSource.error && (
            <button
              type="button"
              className="mr-3 underline"
              onClick={() => void budgetSource.refetch()}
            >
              טענו שוב את התקציב
            </button>
          )}
        </div>
      )}
      {canViewPaymentNotices && !loadingSources && paymentProjection.excludedVariableCount > 0 && (
        <p role="status" className="mb-4 rounded-xl bg-secondary p-3 text-sm">
          חסרה תחזית מאומתת עבור {paymentProjection.excludedVariableCount} הוצאות לפי מנה. תזכורות
          התשלום שלהן יופיעו כשיהיו רשימת מוזמנים והגדרות הגעה זמינות.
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
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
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
                <div className="min-w-0 [overflow-wrap:anywhere]">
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
                  state={noticeLinkState(notice, eventId)}
                  className="inline-flex min-h-11 items-center font-medium underline underline-offset-4"
                >
                  {destinationLabels[notice.category] ?? "מעבר למסך"}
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
