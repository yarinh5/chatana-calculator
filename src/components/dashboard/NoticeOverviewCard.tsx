import { Link } from "react-router-dom";
import type { useEventNotices } from "@/hooks/useEventNotices";
import { noticeLinkState, projectNoticesForDisplay } from "@/lib/notifications";

export function NoticeOverviewCard({
  feed,
  eventId,
}: {
  feed: ReturnType<typeof useEventNotices>;
  eventId: string;
}) {
  const {
    notificationState,
    notices,
    loadingSources,
    partial,
    documents,
    audience,
    budgetIncomplete,
    paymentProjection,
  } = feed;
  const failed =
    partial ||
    !!documents.error ||
    !!audience.seating.error ||
    !!budgetIncomplete ||
    paymentProjection.excludedVariableCount > 0 ||
    paymentProjection.invalidExpenseCount > 0;
  const { visible, unreadCount } = projectNoticesForDisplay(
    notices,
    notificationState.enabledCategories,
    notificationState.readIds,
    "all",
    false,
  );
  return (
    <section
      aria-label="התראות באירוע"
      className="rounded-xl border border-border bg-card p-4 text-xs"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">התראות שטרם נקראו</h3>
        <Link className="text-rose underline underline-offset-4" to="/notifications">
          למרכז ההתראות
        </Link>
      </div>
      {loadingSources || notificationState.refreshing ? (
        <p role="status">מעדכנים התראות…</p>
      ) : !notificationState.ready ? (
        <p role="alert">לא ניתן לטעון את מצב הקריאה.</p>
      ) : (
        <>
          {failed && (
            <p role="alert" className="mb-2 text-amber-800">
              חלק ממקורות ההתראות אינם זמינים.
            </p>
          )}
          {!failed && !unreadCount && (
            <p className="text-muted-foreground">אין התראות חדשות בקטגוריות שבחרתם.</p>
          )}
          {unreadCount > 0 && (
            <ul className="divide-y divide-border">
              {visible.slice(0, 3).map((notice) => (
                <li key={notice.id} className="flex items-start justify-between gap-2 py-2">
                  {notice.category === "budget" || notice.category === "wedding" ? (
                    <span className="min-w-0 break-words">{notice.title}</span>
                  ) : (
                    <Link
                      to={notice.path}
                      state={noticeLinkState(notice, eventId)}
                      className="min-w-0 rounded leading-5 underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring [overflow-wrap:anywhere]"
                    >
                      <span className="font-medium underline">{notice.title}</span>
                      <span className="block text-muted-foreground">{notice.detail}</span>
                    </Link>
                  )}
                  <span className="shrink-0 text-muted-foreground">
                    {notice.severity === "urgent"
                      ? "דחוף"
                      : notice.severity === "soon"
                        ? "בקרוב"
                        : "מידע"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {unreadCount > 3 && (
            <p className="mt-2 text-muted-foreground">מוצגות 3 מתוך {unreadCount} התראות</p>
          )}
        </>
      )}
    </section>
  );
}
