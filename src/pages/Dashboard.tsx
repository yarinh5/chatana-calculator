import { useMemo } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Loader2, RefreshCw } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useWorkspace } from "@/hooks/useWorkspace";
import { useSubscription } from "@/hooks/useSubscription";
import { useIsraelToday } from "@/hooks/useIsraelToday";
import { useDashboardOverview } from "@/hooks/useDashboardOverview";
import { useEventNotices } from "@/hooks/useEventNotices";
import { NoticeOverviewCard } from "@/components/dashboard/NoticeOverviewCard";
import { SeatingOverviewCard } from "@/components/dashboard/SeatingOverviewCard";
import { WeddingCalculator } from "@/components/wedding/WeddingCalculator";
import { WeddingDetailControl } from "@/components/wedding/WeddingDetailControl";
import { HealthScorePanel } from "@/components/dashboard/HealthScorePanel";
import { GiftChart } from "@/components/dashboard/GiftChart";
import { AppTopBar } from "@/components/AppTopBar";
import { daysUntilWedding } from "@/lib/dashboard-overview";
import { formatRsvpResponseRate } from "@/lib/rsvp";
import { summarizeTasks } from "@/lib/task-domain";
import { buildHealthScoreEvidence, type Evidence } from "@/lib/health-score-evidence";
import { resolvePaymentNoticeTarget } from "@/lib/notifications";

export default function Dashboard() {
  const today = useIsraelToday();
  const location = useLocation();
  const navigate = useNavigate();
  const { profile, user } = useAuth();
  const { activeEventId: eventId, activeWorkspace, loading, error, can, refresh } = useWorkspace();
  const overviewEventId = can("event_view") ? eventId : null;
  const canShowBudget = can("budget_view");
  const subscription = useSubscription(overviewEventId, {
    includeExpenseCount: can("expenses_view"),
  });
  const feed = useEventNotices({
    userId: user?.id ?? null,
    eventId: overviewEventId,
    weddingDate: activeWorkspace?.wedding_date ?? null,
    today,
    can,
    subscription,
    includeAttendance: canShowBudget,
  });
  const {
    documents,
    canViewContracts,
    paymentSource,
    budgetSource,
    canViewPaymentNotices: paymentHealthEnabled,
    canViewBudget: budgetHealthEnabled,
    usesGuestCount,
  } = feed;
  const charts = useDashboardOverview(overviewEventId, user?.id ?? null, {
    vendors: can("vendors_view"),
    gifts: can("guests_view") && can("gifts_view"),
  });
  const overview = { ...charts, ...feed.audience, tasks: feed.taskSource.query };
  const { seating } = overview;
  const tasks =
    can("tasks_view") && overview.tasks.data && !overview.tasks.error
      ? summarizeTasks(
          overview.tasks.data.map((task) => ({ status: task.status, dueDate: task.due_date })),
          today,
        )
      : null;
  const daysLeft = daysUntilWedding(activeWorkspace?.wedding_date ?? null, today);
  const healthLoading =
    (usesGuestCount && overview.guests.isPending) ||
    (can("rsvp_view") && overview.rsvp.isPending) ||
    (can("vendors_view") && overview.vendors.isPending) ||
    (can("tasks_view") && overview.tasks.isPending) ||
    seating.loading ||
    (canViewContracts && documents.loading) ||
    (budgetHealthEnabled && budgetSource.isPending) ||
    (paymentHealthEnabled && paymentSource.isPending);
  const healthRefreshing =
    (usesGuestCount && overview.guests.isFetching) ||
    (can("rsvp_view") && overview.rsvp.isFetching) ||
    (can("vendors_view") && overview.vendors.isFetching) ||
    (can("tasks_view") && overview.tasks.isFetching) ||
    seating.refreshing ||
    (canViewContracts && documents.refreshing) ||
    (budgetHealthEnabled && budgetSource.isFetching) ||
    (paymentHealthEnabled && paymentSource.isFetching);
  const healthEvidence = useMemo(() => {
    const source = <T,>(
      permitted: boolean,
      data: T | undefined,
      error: Error | null,
      unavailableReason: string,
      errorReason = "טעינת הנתון השמור נכשלה",
    ): Evidence<T> => {
      if (!permitted) return { status: "unavailable", reason: unavailableReason };
      if (error) return { status: "unavailable", reason: errorReason };
      if (data === undefined) return { status: "unavailable", reason: "טוענים נתון שמור" };
      return { status: "ready", data };
    };
    return buildHealthScoreEvidence({
      daysUntilWedding: daysLeft,
      today,
      budget: source(
        budgetHealthEnabled,
        budgetSource.data,
        budgetSource.error,
        "אין הרשאה לצפייה בהוצאות",
        budgetSource.error?.message,
      ),
      guestCounts: source(
        can("guests_view"),
        overview.guests.data,
        overview.guests.error,
        "אין הרשאה לצפייה במוזמנים",
      ),
      rsvp: source(
        can("rsvp_view"),
        overview.rsvp.data,
        overview.rsvp.error,
        "אין הרשאה לצפייה באישורי הגעה",
      ),
      vendors: source(
        can("vendors_view"),
        overview.vendors.data,
        overview.vendors.error,
        "אין הרשאה לצפייה בספקים",
      ),
      payments: source(
        paymentHealthEnabled,
        paymentSource.data,
        paymentSource.error,
        subscription.loading
          ? "טוענים את מצב המנוי"
          : subscription.plan !== "premium"
            ? "תשלומי ספקים זמינים במסלול Premium"
            : "אין הרשאה לצפייה בהוצאות ובתשלומים",
      ),
      tasks: source(
        can("tasks_view"),
        overview.tasks.data,
        overview.tasks.error,
        "אין הרשאה לצפייה במשימות",
      ),
      documents: source(
        canViewContracts,
        documents.summary,
        documents.error,
        "נדרשת הרשאת צפייה במסמכים ובספקים",
        "טעינת חוזי הספקים נכשלה",
      ),
      seating: source(
        seating.enabled,
        seating.data,
        seating.error,
        "נדרשות הרשאות צפייה במוזמנים ובהושבה",
        seating.error?.message,
      ),
    });
  }, [
    can,
    budgetHealthEnabled,
    budgetSource.data,
    budgetSource.error,
    canViewContracts,
    daysLeft,
    documents.summary,
    documents.error,
    overview.guests.data,
    overview.guests.error,
    overview.rsvp.data,
    overview.rsvp.error,
    overview.vendors.data,
    overview.vendors.error,
    overview.tasks.data,
    overview.tasks.error,
    paymentHealthEnabled,
    paymentSource.data,
    paymentSource.error,
    subscription.loading,
    subscription.plan,
    seating.enabled,
    seating.data,
    seating.error,
    today,
  ]);
  const paymentNotice = resolvePaymentNoticeTarget(
    location.state,
    eventId,
    can("expenses_view") && can("payments_view"),
  );
  const clearPaymentNotice = () => navigate(location.pathname, { replace: true, state: null });

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Loader2 className="size-8 animate-spin text-rose" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="min-h-screen bg-background" dir="rtl">
        <AppTopBar />
        <main className="mx-auto max-w-3xl px-4 py-10 text-center">
          <div className="rounded-2xl border border-destructive/20 bg-card p-8 shadow-sm">
            <h1 className="font-display text-2xl text-foreground">שגיאה בטעינת סביבת העבודה</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              לא הצלחנו לטעון את האירועים הזמינים.
            </p>
            <button
              type="button"
              onClick={() => void refresh()}
              className="mt-5 inline-flex min-h-10 items-center gap-2 rounded-xl bg-rose px-4 text-sm font-medium text-white hover:bg-rose/90"
            >
              <RefreshCw size={15} /> נסה שוב
            </button>
          </div>
        </main>
      </div>
    );
  }

  if (!eventId) {
    return (
      <div className="min-h-screen bg-background" dir="rtl">
        <AppTopBar />
        <main className="mx-auto max-w-3xl px-4 py-10 text-center">
          <div className="rounded-2xl border border-dashed border-border bg-card p-8">
            <h1 className="font-display text-2xl text-foreground">אין אירוע להצגה</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              לאחר יצירת אירוע או קבלת הזמנה תוכלו לעבוד כאן.
            </p>
          </div>
        </main>
      </div>
    );
  }

  if (!overviewEventId) {
    return (
      <div className="min-h-screen bg-background" dir="rtl">
        <AppTopBar />
        <main className="mx-auto max-w-3xl px-4 py-10 text-center">
          <h1 className="font-display text-2xl text-foreground">אין הרשאה לצפייה באירוע</h1>
        </main>
      </div>
    );
  }

  const paymentAlert =
    paymentNotice.requested && !paymentNotice.expenseId ? (
      <div role="alert" dir="rtl" className="mx-auto max-w-6xl px-4 pt-4 text-sm md:px-6">
        <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4">
          קישור התשלום אינו זמין בסביבת העבודה הפעילה.
          <button
            type="button"
            onClick={clearPaymentNotice}
            className="mr-3 font-semibold underline"
          >
            סגור
          </button>
        </div>
      </div>
    ) : null;
  const OverviewHeading = canShowBudget ? "h2" : "h1";
  const eventOverview = (
    <section className="border-b border-border bg-background" dir="rtl" aria-label="סקירת האירוע">
      <div className="mx-auto max-w-6xl px-4 py-4 md:px-6">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <OverviewHeading className="font-display text-lg text-foreground">
              האירוע במבט אחד
            </OverviewHeading>
            <WeddingDetailControl
              field="event_name"
              editable={can("event_edit") && subscription.canEdit}
            />
          </div>
          <WeddingDetailControl
            field="wedding_date"
            editable={can("event_edit") && subscription.canEdit}
          />
        </div>
        <div className="grid grid-cols-2 gap-2 max-sm:[&>:first-child:nth-last-child(odd)]:col-span-2 sm:grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] sm:gap-3">
          <OverviewCard
            title="חתונה"
            value={
              daysLeft === null
                ? null
                : daysLeft === 0
                  ? "היום"
                  : daysLeft === 1
                    ? "מחר"
                    : daysLeft === -1
                      ? "אתמול"
                      : daysLeft > 0
                        ? String(daysLeft)
                        : `חלפו ${-daysLeft}`
            }
            detail={
              daysLeft === null
                ? activeWorkspace?.wedding_date
                  ? "תאריך החתונה אינו תקין"
                  : "לא הוגדר תאריך חתונה"
                : Math.abs(daysLeft) <= 1
                  ? "יום החתונה"
                  : daysLeft < 0
                    ? "ימים מאז תאריך החתונה"
                    : "ימים עד החתונה"
            }
            permitted
            loading={false}
            error={false}
          />
          <OverviewCard
            title="מוזמנים"
            to="/guests"
            value={overview.guests.data ? String(overview.guests.data.invited) : null}
            detail={
              overview.guests.data?.groups === 1
                ? "קבוצת הזמנה אחת"
                : overview.guests.data
                  ? `${overview.guests.data.groups} קבוצות הזמנה`
                  : null
            }
            permitted={can("guests_view")}
            loading={overview.guests.isPending}
            error={!!overview.guests.error}
            refreshing={overview.guests.isFetching}
          />
          <OverviewCard
            title="אישורי הגעה"
            to="/rsvp"
            value={overview.rsvp.data ? formatRsvpResponseRate(overview.rsvp.data) : null}
            detail={
              overview.rsvp.data && overview.rsvp.data.groups
                ? overview.rsvp.data.groups === 1
                  ? overview.rsvp.data.respondedGroups
                    ? "הקבוצה השיבה"
                    : "ממתינים לתשובת הקבוצה"
                  : `${overview.rsvp.data.respondedGroups} מתוך ${overview.rsvp.data.groups} קבוצות השיבו`
                : null
            }
            permitted={can("rsvp_view")}
            loading={overview.rsvp.isPending}
            error={!!overview.rsvp.error}
            refreshing={overview.rsvp.isFetching}
          />
          <OverviewCard
            title="ספקים"
            to="/vendors"
            value={overview.vendors.data ? String(overview.vendors.data.total) : null}
            detail={
              overview.vendors.data?.booked === 1
                ? "ספק אחד סגור"
                : overview.vendors.data
                  ? `${overview.vendors.data.booked} ספקים סגורים`
                  : null
            }
            permitted={can("vendors_view")}
            loading={overview.vendors.isPending}
            error={!!overview.vendors.error}
            refreshing={overview.vendors.isFetching}
          />
          <OverviewCard
            title="פריטי הוצאה"
            value={
              !subscription.loading && !subscription.error
                ? String(subscription.currentExpenseCount)
                : null
            }
            detail="מספר פריטים, ללא סכום כספי"
            permitted={can("expenses_view")}
            loading={subscription.loading}
            error={!!subscription.error}
          />
          {canViewContracts && (
            <Link
              to="/documents"
              className="min-w-0 rounded-xl hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-rose"
            >
              <OverviewCard
                title="חוזי ספקים חסרים"
                value={
                  documents.summary
                    ? documents.summary.requiredCount > 0
                      ? String(documents.summary.missingCount)
                      : "אין ספקים שנסגרו"
                    : null
                }
                detail="למסמכים ולחוזים"
                permitted
                loading={documents.loading}
                error={!!documents.error}
                refreshing={documents.refreshing}
              />
            </Link>
          )}
        </div>
        <div className="mt-3 grid gap-3 lg:grid-cols-2">
          {can("rsvp_view") && overview.rsvp.data && overview.rsvp.data.invited > 0 && (
            <section
              className="rounded-xl border border-border bg-card p-4 text-xs"
              aria-label="התפלגות אישורי הגעה"
            >
              <h3 className="mb-2 font-semibold text-foreground">אישורי הגעה · אנשים</h3>
              <ProgressRow
                label="אישרו"
                value={overview.rsvp.data.confirmed}
                total={overview.rsvp.data.invited}
                color="bg-emerald-500"
              />
              <ProgressRow
                label="לא מגיעים"
                value={overview.rsvp.data.declined}
                total={overview.rsvp.data.invited}
                color="bg-rose"
              />
              <ProgressRow
                label="ממתינים"
                value={overview.rsvp.data.awaiting}
                total={overview.rsvp.data.invited}
                color="bg-gold"
              />
              <p className="mt-2 text-muted-foreground">
                {formatRsvpResponseRate(overview.rsvp.data)} מקבוצות ההזמנה השיבו
              </p>
              {overview.rsvp.error && (
                <p className="mt-1 text-amber-700">הרענון נכשל; מוצגים הנתונים האחרונים שנטענו.</p>
              )}
              {!overview.rsvp.error && overview.rsvp.isFetching && (
                <p className="mt-1 text-muted-foreground">מעדכן נתונים…</p>
              )}
            </section>
          )}
          {can("vendors_view") && overview.vendors.data && overview.vendors.data.total > 0 && (
            <section
              className="rounded-xl border border-border bg-card p-4 text-xs"
              aria-label="מצב ספקים"
            >
              <h3 className="mb-2 font-semibold text-foreground">מצב ספקים</h3>
              <ProgressRow
                label="סגורים"
                value={overview.vendors.data.booked}
                total={overview.vendors.data.total}
                color="bg-emerald-500"
              />
              <ProgressRow
                label="בטיפול"
                value={overview.vendors.data.inProgress}
                total={overview.vendors.data.total}
                color="bg-gold"
              />
              <ProgressRow
                label="בוטלו"
                value={overview.vendors.data.cancelled}
                total={overview.vendors.data.total}
                color="bg-rose"
              />
              {overview.vendors.error && (
                <p className="mt-2 text-amber-700">הרענון נכשל; מוצגים הנתונים האחרונים שנטענו.</p>
              )}
              {!overview.vendors.error && overview.vendors.isFetching && (
                <p className="mt-2 text-muted-foreground">מעדכן נתונים…</p>
              )}
            </section>
          )}
          {seating.enabled && <SeatingOverviewCard seating={seating} />}
          {can("tasks_view") && (
            <section
              className="rounded-xl border border-border bg-card p-4 text-xs"
              aria-label="התקדמות המשימות"
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <h3 className="font-semibold">משימות</h3>
                <Link to="/tasks" className="text-rose underline underline-offset-4">
                  לרשימת המשימות
                </Link>
              </div>
              {overview.tasks.error ? (
                <p role="alert">
                  לא ניתן לטעון את המשימות.{" "}
                  <button
                    type="button"
                    className="underline"
                    onClick={() => void overview.tasks.refetch()}
                  >
                    נסו שוב
                  </button>
                </p>
              ) : !tasks ? (
                <p role="status">טוענים משימות…</p>
              ) : tasks.total === 0 ? (
                <p className="text-muted-foreground">עדיין אין משימות שמורות.</p>
              ) : (
                <>
                  <ProgressRow
                    label="הושלמו"
                    value={tasks.done}
                    total={tasks.total}
                    color="bg-emerald-500"
                  />
                  <dl className="mt-4 grid grid-cols-3 gap-2">
                    <div>
                      <dt>פתוחות</dt>
                      <dd className="text-lg font-semibold">{tasks.open}</dd>
                    </div>
                    <div>
                      <dt>באיחור</dt>
                      <dd className="text-lg font-semibold">{tasks.overdue}</dd>
                    </div>
                    <div>
                      <dt>בשבוע הקרוב</dt>
                      <dd className="text-lg font-semibold">{tasks.dueSoon}</dd>
                    </div>
                  </dl>
                </>
              )}
            </section>
          )}
          <NoticeOverviewCard feed={feed} eventId={eventId} />
          {can("guests_view") && can("gifts_view") && (
            <GiftChart
              summary={overview.gifts.data}
              onRetry={() => void overview.gifts.refetch()}
              loading={overview.gifts.isPending}
              error={!!overview.gifts.error}
              refreshing={overview.gifts.isFetching}
            />
          )}
        </div>
        <HealthScorePanel
          evidence={healthEvidence}
          visibleAreas={{
            budget: budgetHealthEnabled,
            payments: can("expenses_view") && can("payments_view"),
            rsvp: can("rsvp_view"),
            vendors: can("vendors_view"),
            tasks: can("tasks_view"),
            seating: seating.enabled,
            documents: canViewContracts,
          }}
          loading={healthLoading}
          refreshing={healthRefreshing}
        />
      </div>
    </section>
  );

  if (!canShowBudget) {
    return (
      <div className="min-h-screen bg-background text-foreground" dir="rtl">
        <AppTopBar subscription={subscription} />
        <main>
          {paymentAlert}
          {eventOverview}
        </main>
      </div>
    );
  }

  return (
    <WeddingCalculator
      key={eventId}
      eventId={eventId}
      today={today}
      guestCounts={overview.guests}
      giftSummary={overview.gifts}
      paymentNoticeTarget={
        paymentNotice.expenseId
          ? {
              expenseId: paymentNotice.expenseId,
              requestKey: location.key,
              forecastPending: feed.paymentForecastPending,
              forecastCount: feed.paymentProjection.forecastCount,
            }
          : null
      }
      onClearPaymentNoticeTarget={clearPaymentNotice}
      banner={paymentAlert}
      subscription={subscription}
      advisor={{
        health: healthEvidence.result,
        healthPending: healthLoading || healthRefreshing,
        canViewPayments: paymentHealthEnabled,
      }}
      permissions={{
        canViewBudget: can("budget_view"),
        canEditBudget: can("budget_edit"),
        canViewExpenses: can("expenses_view"),
        canEditExpenses: can("expenses_edit"),
        canViewPayments: can("payments_view"),
        canEditPayments: can("payments_edit"),
        canViewVendors: can("vendors_view"),
        canEditVendors: can("vendors_edit"),
        canViewGifts: can("gifts_view"),
        canViewGuests: can("guests_view"),
      }}
      topBar={
        <>
          <AppTopBar subscription={subscription} />
          {eventOverview}
        </>
      }
      subtitle={profile?.full_name ? `שלום ${profile.full_name} — בואו נתכנן 💕` : undefined}
    />
  );
}

function OverviewCard({
  title,
  to,
  value,
  detail,
  permitted,
  loading,
  error,
  refreshing = false,
}: {
  title: string;
  to?: string;
  value: string | null;
  detail: string | null;
  permitted: boolean;
  loading: boolean;
  error: boolean;
  refreshing?: boolean;
}) {
  if (!permitted) return null;
  const display = value !== null ? value : loading ? "טוען…" : "לא זמין";
  const caption = error
    ? value !== null
      ? "הרענון נכשל · מוצג נתון קודם"
      : "טעינת הנתון נכשלה"
    : detail;
  const captionWithRefresh =
    value !== null && refreshing && !error ? `${caption ?? ""} · מעדכן…` : caption;

  const card = (
    <div className="h-full min-w-0 rounded-xl border border-border bg-card p-3 shadow-sm">
      <div className="text-xs text-muted-foreground">{title}</div>
      <div className="mt-1 text-lg font-semibold tabular-nums text-foreground sm:text-xl">
        {display}
      </div>
      {captionWithRefresh && (
        <p className="mt-0.5 text-xs text-muted-foreground">{captionWithRefresh}</p>
      )}
    </div>
  );
  return to ? (
    <Link
      to={to}
      className="min-w-0 rounded-xl hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-rose"
    >
      {card}
    </Link>
  ) : (
    card
  );
}

function ProgressRow({
  label,
  value,
  total,
  color,
}: {
  label: string;
  value: number;
  total: number;
  color: string;
}) {
  const percent = total > 0 ? Math.min(100, Math.max(0, (value / total) * 100)) : 0;
  return (
    <div className="mb-2">
      <div className="mb-1 flex justify-between gap-2">
        <span>{label}</span>
        <span className="tabular-nums">
          {value} מתוך {total}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={value}
        className="h-2 overflow-hidden rounded-full bg-secondary"
      >
        <div className={`h-full ${color}`} style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
