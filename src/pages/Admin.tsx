import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Loader2, UserPlus, Mail, Trash2, Eye, KeyRound, ArrowRight, Pencil } from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { AppTopBar } from "@/components/AppTopBar";
import { supabase } from "@/integrations/supabase/client";
import {
  adminListUsers,
  adminChangeSubscription,
  type SubscriptionAction,
  adminCreateUser,
  adminInviteUser,
  adminToggleActive,
  adminDeleteUser,
  adminCleanupDocumentBlobs,
  adminResetPassword,
  adminGetUserEventId,
  adminUpdateUser,
  type AdminUser,
} from "@/lib/admin-api";
import { WeddingCalculator } from "@/components/wedding/WeddingCalculator";
import { useIsraelToday } from "@/hooks/useIsraelToday";
import { useAuth } from "@/hooks/use-auth";
import { usePlanningGuests } from "@/hooks/usePlanningAudience";
import { useDashboardGifts } from "@/hooks/useDashboardOverview";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import { withRequestDeadline } from "@/lib/request-deadline";
import GuestList from "@/pages/GuestList";
import {
  currentExpiry,
  daysRemaining,
  deriveStatus,
  formatDateHe,
  nextSubscriptionClockTickMs,
  type SubscriptionStatus,
} from "@/lib/subscription";
import {
  groupAdminSubscriptions,
  type AdminEventSubscriptionRow,
  type AdminSubscriptionRecord,
} from "@/lib/admin-subscriptions";

type AdminSubscriptionView = AdminSubscriptionRecord & {
  status: SubscriptionStatus;
  expiresAt: string | null;
  daysRemaining: number;
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "הפעולה נכשלה";
}

export default function Admin() {
  const today = useIsraelToday();
  const [params] = useSearchParams();
  const view = params.get("view") ?? "";
  const requestedEventId = params.get("event");
  const viewSection = params.get("section") === "guests" ? "guests" : "budget";
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [busy, setBusy] = useState(true);
  const [showAdd, setShowAdd] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [editUser, setEditUser] = useState<AdminUser | null>(null);
  const [viewSelection, setViewSelection] = useState<{
    userId: string;
    eventId: string;
  } | null>(null);
  const viewEventId = viewSelection?.userId === view ? viewSelection.eventId : null;
  const { user } = useAuth();
  const budgetEventId =
    view && viewSection === "budget" && (!requestedEventId || requestedEventId === viewEventId)
      ? viewEventId
      : null;
  const guestSnapshot = usePlanningGuests(budgetEventId, user?.id ?? null, true, true);
  const giftSummary = useDashboardGifts(budgetEventId, user?.id ?? null, true);
  const [viewUser, setViewUser] = useState<AdminUser | null>(null);
  const [subscriptionsByUser, setSubscriptionsByUser] = useState<
    Record<string, AdminSubscriptionRecord[]>
  >({});
  const [subscriptionNow, setSubscriptionNow] = useState(Date.now);
  const [subscriptionBusy, setSubscriptionBusy] = useState<Set<string>>(() => new Set());
  const [needsReview, setNeedsReview] = useState<Set<string>>(() => new Set());
  const [listError, setListError] = useState<string | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const listVersion = useRef(0);
  const [documentCleanupBusy, setDocumentCleanupBusy] = useState(false);
  const documentCleanupPending = useRef(false);
  const pendingSubscriptionsRef = useRef(new Set<string>());
  const pendingResets = useRef(new Set<string>());
  const [resetBusy, setResetBusy] = useState<ReadonlySet<string>>(() => new Set());
  const queryClient = useQueryClient();

  useEffect(() => {
    const advanceClock = () => setSubscriptionNow(Date.now());
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") advanceClock();
    };
    const delays = Object.values(subscriptionsByUser)
      .flatMap((events) =>
        events.map(({ subscription }) => nextSubscriptionClockTickMs(currentExpiry(subscription))),
      )
      .filter((delay): delay is number => delay !== null);
    const timeout = delays.length ? window.setTimeout(advanceClock, Math.min(...delays)) : null;
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      if (timeout !== null) window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [subscriptionsByUser, subscriptionNow]);

  const liveSubscriptionsByUser = useMemo<Record<string, AdminSubscriptionView[]>>(() => {
    const now = Math.max(Date.now(), subscriptionNow);
    return Object.fromEntries(
      Object.entries(subscriptionsByUser).map(([userId, events]) => [
        userId,
        events.map((value) => {
          const expiresAt = currentExpiry(value.subscription);
          return {
            ...value,
            status: deriveStatus(value.subscription, now),
            expiresAt,
            daysRemaining: daysRemaining(expiresAt, now),
          };
        }),
      ]),
    );
  }, [subscriptionsByUser, subscriptionNow]);

  const refresh = useCallback(async (changeConfirmed = false) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return false;
    const version = ++listVersion.current;
    const current = () => !signal.aborted && version === listVersion.current;
    setBusy(true);
    try {
      const nextUsers = await withRequestDeadline(adminListUsers, signal);
      if (!current()) return false;
      const rows = nextUsers.length
        ? await loadCompleteFinanceRows((from, to) =>
            withRequestDeadline(
              (pageSignal) =>
                supabase
                  .from("events")
                  .select(
                    "id,owner_id,event_name,wedding_date,subscriptions(id,event_id,plan,trial_started_at,trial_expires_at,premium_started_at,premium_expires_at)",
                    { count: "exact" },
                  )
                  .order("id")
                  .range(from, to)
                  .abortSignal(pageSignal),
              signal,
            ),
          )
        : [];
      if (!current()) return false;
      setUsers(nextUsers);
      setSubscriptionsByUser(groupAdminSubscriptions(rows as AdminEventSubscriptionRow[]));
      setListError(null);
      return true;
    } catch {
      if (current()) {
        setListError(
          changeConfirmed
            ? "השינוי במנוי נשמר, אך הרשימה לא התרעננה. רעננו את הרשימה בלי לבצע את הפעולה שוב."
            : "לא הצלחנו לטעון את רשימת המשתמשים והמנויים.",
        );
      }
      return false;
    } finally {
      if (current()) setBusy(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const pending = pendingSubscriptionsRef.current;
    setSubscriptionBusy(new Set());
    setNeedsReview(new Set());
    setSubscriptionsByUser({});
    setUsers([]);
    void refresh();
    return () => {
      controller.abort();
      pending.clear();
    };
  }, [refresh, user?.id]);

  async function reviewSubscription(eventId: string) {
    if (!(await refresh())) return;
    setNeedsReview((previous) => {
      const next = new Set(previous);
      next.delete(eventId);
      return next;
    });
    toast.info("הוצג המצב העדכני מהשרת. בדקו את התוקף לפני שינוי נוסף.");
  }

  useEffect(() => {
    if (!view) {
      setViewSelection(null);
      setViewUser(null);
      return;
    }
    const u = users.find((x) => x.id === view);
    setViewUser(u ?? null);
    if (requestedEventId) {
      setViewSelection(
        subscriptionsByUser[view]?.some((event) => event.eventId === requestedEventId)
          ? { userId: view, eventId: requestedEventId }
          : null,
      );
      return;
    }
    let active = true;
    (async () => {
      try {
        const ev = await adminGetUserEventId({ userId: view });
        if (active) setViewSelection(ev ? { userId: view, eventId: ev.id } : null);
      } catch (e: unknown) {
        if (active) toast.error(errorMessage(e));
      }
    })();
    return () => {
      active = false;
    };
  }, [view, requestedEventId, users, subscriptionsByUser]);

  async function toggleActive(u: AdminUser) {
    try {
      await adminToggleActive({ userId: u.id, isActive: !u.is_active });
      toast.success(u.is_active ? "החשבון הושבת" : "החשבון הופעל");
      refresh();
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    }
  }

  async function deleteUser(u: AdminUser) {
    if (!confirm(`למחוק לצמיתות את ${u.email}? כל הנתונים יימחקו.`)) return;
    try {
      const result = await adminDeleteUser({ userId: u.id });
      toast.success("המשתמש נמחק");
      if (
        result.documentCleanupPending ||
        result.documentCleanup?.failed ||
        result.documentCleanup?.hasMore
      )
        toast.warning("ניקוי קבצים ממתינים דורש ניסיון נוסף דרך ניהול משתמשים.");
      refresh();
    } catch (e: unknown) {
      toast.error(errorMessage(e));
    }
  }

  async function resetPass(u: AdminUser) {
    if (pendingResets.current.has(u.id)) return;
    pendingResets.current.add(u.id);
    setResetBusy(new Set(pendingResets.current));
    try {
      const result = await adminResetPassword({
        email: u.email,
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (result?.ok !== true) {
        toast.error("לא התקבל אישור לבקשת האיפוס. נסו שוב.");
        return;
      }
      toast.success("בקשת האיפוס התקבלה");
    } catch {
      toast.error("לא הצלחנו לאשר את בקשת האיפוס. נסו שוב.");
    } finally {
      pendingResets.current.delete(u.id);
      setResetBusy(new Set(pendingResets.current));
    }
  }

  async function setSubscription(
    eventId: string,
    action: SubscriptionAction,
    options: { months?: number; customExpires?: string } = {},
  ) {
    if (pendingSubscriptionsRef.current.has(eventId)) return;
    if (
      action === "revoke_premium" &&
      !confirm("לבטל את ה-Premium? החשבון יעבור מיד למצב קריאה בלבד.")
    ) {
      return;
    }
    if (
      action === "reset_trial" &&
      !confirm("לאפס את תקופת הניסיון ל-21 ימים? נתוני Premium קיימים יישמרו ב-audit בלבד.")
    ) {
      return;
    }

    const signal = lifetime.current?.signal;
    if (!user || !signal || signal.aborted || needsReview.has(eventId)) return;
    pendingSubscriptionsRef.current.add(eventId);
    setSubscriptionBusy(new Set(pendingSubscriptionsRef.current));
    try {
      const outcome = await adminChangeSubscription(user.id, eventId, action, options, signal);
      if (signal.aborted) return;
      if (outcome === "unknown") {
        setNeedsReview((previous) => new Set(previous).add(eventId));
      } else if (outcome === "rejected") {
        toast.error("השרת דחה את השינוי. בדקו את ההרשאות ואת תאריך הסיום.");
      }
      void queryClient.invalidateQueries({ queryKey: ["subscription", eventId] });
      const refreshed = await refresh(outcome === "confirmed");
      if (refreshed && !signal.aborted && outcome === "confirmed") {
        toast.success("המנוי עודכן בהצלחה");
      }
    } catch (e: unknown) {
      if (!signal.aborted) toast.error(errorMessage(e));
    } finally {
      if (!signal.aborted) {
        pendingSubscriptionsRef.current.delete(eventId);
        setSubscriptionBusy(new Set(pendingSubscriptionsRef.current));
      }
    }
  }

  if (view && viewEventId && (!requestedEventId || requestedEventId === viewEventId)) {
    const selectedEvent = subscriptionsByUser[view]?.find((event) => event.eventId === viewEventId);
    const viewTitle = `צפייה בחשבון של ${viewUser?.full_name ?? viewUser?.email ?? "משתמש"}${selectedEvent ? ` · ${selectedEvent.eventName}` : ""}`;
    const viewQuery = `view=${encodeURIComponent(view)}${requestedEventId ? `&event=${encodeURIComponent(requestedEventId)}` : ""}`;
    const viewBanner = (
      <div className="no-print bg-gold/20 text-foreground">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs md:px-6">
          <span>👁 אתה צופה בחשבון של {viewUser?.email}</span>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to={`/admin?${viewQuery}&section=budget`}
              className={`rounded-full px-3 py-1 font-medium ${
                viewSection === "budget" ? "bg-rose text-white" : "bg-card hover:bg-secondary"
              }`}
            >
              תקציב
            </Link>
            <Link
              to={`/admin?${viewQuery}&section=guests`}
              className={`rounded-full px-3 py-1 font-medium ${
                viewSection === "guests" ? "bg-rose text-white" : "bg-card hover:bg-secondary"
              }`}
            >
              מוזמנים
            </Link>
            <Link
              to="/admin"
              className="inline-flex items-center gap-1 rounded-full bg-card px-3 py-1 font-medium hover:bg-secondary"
            >
              <ArrowRight size={12} /> חזרה לניהול
            </Link>
          </div>
        </div>
      </div>
    );

    if (viewSection === "guests") {
      return (
        <GuestList
          key={viewEventId}
          eventIdOverride={viewEventId}
          forceReadOnly
          topBar={<AppTopBar />}
          title={`מוזמנים — ${viewUser?.full_name ?? viewUser?.email ?? "משתמש"}`}
          subtitle="מצב צפייה בלבד — פרטי קבוצה ופירוט אישי זמינים ללא עריכה"
          banner={viewBanner}
        />
      );
    }

    return (
      <WeddingCalculator
        key={viewEventId}
        eventId={viewEventId}
        today={today}
        guestCounts={guestSnapshot.counts}
        giftSummary={giftSummary}
        readOnly
        topBar={<AppTopBar />}
        title={viewTitle}
        subtitle="מצב צפייה בלבד — אינך יכול לערוך"
        banner={viewBanner}
      />
    );
  }

  const active = users.filter((u) => u.is_active).length;
  const suspended = users.length - active;

  return (
    <div className="min-h-screen bg-background">
      <AppTopBar />
      <div className="mx-auto max-w-6xl px-4 py-6 md:px-6 md:py-8">
        <h1 className="font-display text-2xl text-foreground sm:text-3xl">ניהול משתמשים</h1>
        {view && requestedEventId && !busy && !viewEventId && (
          <p
            role="alert"
            className="mt-3 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
          >
            האירוע המבוקש אינו משויך למשתמש הזה או שאינו זמין לצפייה.
          </p>
        )}

        <div className="mt-5 grid grid-cols-3 gap-2 sm:gap-3">
          <Stat label="סה״כ משתמשים" value={users.length} />
          <Stat label="פעילים" value={active} tone="success" />
          <Stat label="מושהים" value={suspended} tone="danger" />
        </div>

        <div className="mt-5 flex flex-wrap gap-2">
          <Link
            to="/admin/market-prices"
            className="inline-flex min-h-11 items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm hover:bg-secondary"
          >
            <Pencil size={15} /> ניהול מחירון
          </Link>
          <button
            onClick={() => setShowAdd(true)}
            className="inline-flex min-h-11 items-center gap-2 rounded-full bg-rose px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-deep"
          >
            <UserPlus size={15} /> הוסף משתמש
          </button>
          <button
            onClick={() => setShowInvite(true)}
            className="inline-flex min-h-11 items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm hover:bg-secondary"
          >
            <Mail size={15} /> שלח הזמנה
          </button>
          <button
            onClick={() => {
              if (documentCleanupPending.current) return;
              documentCleanupPending.current = true;
              setDocumentCleanupBusy(true);
              void adminCleanupDocumentBlobs()
                .then(({ documentCleanup }) => {
                  if (documentCleanup.failed || documentCleanup.hasMore)
                    toast.warning("חלק מהקבצים עדיין ממתינים לניקוי. אפשר לנסות שוב.");
                  else toast.success(`נוקו ${documentCleanup.cleaned} קבצים ממתינים.`);
                })
                .catch((cause: unknown) => toast.error(errorMessage(cause)))
                .finally(() => {
                  documentCleanupPending.current = false;
                  setDocumentCleanupBusy(false);
                });
            }}
            disabled={documentCleanupBusy}
            className="inline-flex min-h-11 items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm hover:bg-secondary"
          >
            {documentCleanupBusy ? "מנקה קבצים..." : "נקה קבצים ממתינים"}
          </button>
        </div>

        {busy ? (
          <div className="mt-4 rounded-2xl bg-card p-8 text-center text-muted-foreground ring-1 ring-border">
            <Loader2 className="mx-auto size-6 animate-spin" />
          </div>
        ) : listError ? (
          <div role="alert" className="mt-4 rounded-2xl bg-card p-6 text-sm ring-1 ring-border">
            <p>{listError}</p>
            <button
              type="button"
              onClick={() => void refresh()}
              className="mt-2 min-h-11 font-semibold text-rose underline"
            >
              רענון נתוני המנויים
            </button>
          </div>
        ) : (
          <>
            {/* Desktop table */}
            <div className="mt-4 hidden overflow-hidden rounded-2xl bg-card ring-1 ring-border md:block">
              <div className="overflow-x-auto">
                <table className="min-w-full text-right text-sm">
                  <thead className="bg-secondary/50 text-xs font-semibold text-muted-foreground">
                    <tr>
                      <th className="px-3 py-3">שם</th>
                      <th className="px-3 py-3">מייל</th>
                      <th className="px-3 py-3">תפקיד</th>
                      <th className="px-3 py-3">מנוי</th>
                      <th className="px-3 py-3">סטטוס</th>
                      <th className="px-3 py-3">נוצר</th>
                      <th className="px-3 py-3 text-center">פעולות</th>
                    </tr>
                  </thead>
                  <tbody>
                    {users.map((u) => (
                      <tr key={u.id} className="border-t border-border">
                        <td className="px-3 py-3 font-medium">{u.full_name ?? "—"}</td>
                        <td className="px-3 py-3 text-muted-foreground" dir="ltr">
                          {u.email}
                        </td>
                        <td className="px-3 py-3">
                          {u.isAdmin ? (
                            <span className="rounded-full bg-gold/20 px-2 py-0.5 text-[10px] font-semibold">
                              אדמין
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">משתמש</span>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <SubscriptionList
                            values={liveSubscriptionsByUser[u.id]}
                            viewUserId={u.id}
                            busyEventIds={subscriptionBusy}
                            needsReview={needsReview}
                            onReview={reviewSubscription}
                            onAction={setSubscription}
                          />
                        </td>
                        <td className="px-3 py-3">
                          {u.isAdmin ? (
                            <span className="text-xs text-muted-foreground">—</span>
                          ) : (
                            <ToggleSwitch
                              checked={u.is_active}
                              onChange={() => toggleActive(u)}
                              labelOn="פעיל"
                              labelOff="לא פעיל"
                            />
                          )}
                        </td>
                        <td className="px-3 py-3 text-xs text-muted-foreground">
                          {new Date(u.created_at).toLocaleDateString("he-IL")}
                        </td>
                        <td className="px-3 py-3">
                          <div className="flex justify-center gap-1">
                            <Link
                              to={`/admin?view=${u.id}`}
                              title="צפה"
                              aria-label="צפה"
                              className="rounded-md p-2 text-muted-foreground hover:bg-secondary"
                            >
                              <Eye size={14} />
                            </Link>
                            <button
                              title="ערוך"
                              aria-label="ערוך"
                              onClick={() => setEditUser(u)}
                              className="rounded-md p-2 text-muted-foreground hover:bg-secondary"
                            >
                              <Pencil size={14} />
                            </button>
                            <button
                              title="שלח מייל איפוס"
                              aria-label="שלח מייל איפוס"
                              aria-busy={resetBusy.has(u.id)}
                              disabled={resetBusy.has(u.id)}
                              onClick={() => resetPass(u)}
                              className="rounded-md p-2 text-muted-foreground hover:bg-secondary disabled:cursor-wait disabled:opacity-60"
                            >
                              {resetBusy.has(u.id) ? (
                                <Loader2
                                  size={14}
                                  aria-hidden="true"
                                  className="motion-safe:animate-spin"
                                />
                              ) : (
                                <KeyRound size={14} aria-hidden="true" />
                              )}
                            </button>
                            {!u.isAdmin && (
                              <button
                                title="מחק"
                                aria-label="מחק"
                                onClick={() => deleteUser(u)}
                                className="rounded-md p-2 text-destructive hover:bg-destructive/10"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {users.length === 0 && (
                      <tr>
                        <td colSpan={7} className="px-3 py-10 text-center text-muted-foreground">
                          אין משתמשים עדיין
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Mobile cards */}
            <div className="mt-4 space-y-3 md:hidden">
              {users.length === 0 && (
                <div className="rounded-2xl bg-card p-6 text-center text-sm text-muted-foreground ring-1 ring-border">
                  אין משתמשים עדיין
                </div>
              )}
              {users.map((u) => (
                <div key={u.id} className="rounded-2xl bg-card p-4 ring-1 ring-border">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold text-foreground">
                        {u.full_name ?? "—"}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-muted-foreground" dir="ltr">
                        {u.email}
                      </div>
                    </div>
                    {u.isAdmin ? (
                      <span className="shrink-0 rounded-full bg-gold/20 px-2 py-0.5 text-[10px] font-semibold">
                        אדמין
                      </span>
                    ) : (
                      <span className="shrink-0 text-[10px] text-muted-foreground">משתמש</span>
                    )}
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-2">
                    <div className="text-[11px] text-muted-foreground">
                      {new Date(u.created_at).toLocaleDateString("he-IL")}
                    </div>
                    {!u.isAdmin && (
                      <ToggleSwitch
                        checked={u.is_active}
                        onChange={() => toggleActive(u)}
                        labelOn="פעיל"
                        labelOff="לא פעיל"
                      />
                    )}
                  </div>
                  <div className="mt-3 border-t border-border pt-3">
                    <SubscriptionList
                      values={liveSubscriptionsByUser[u.id]}
                      viewUserId={u.id}
                      busyEventIds={subscriptionBusy}
                      needsReview={needsReview}
                      onReview={reviewSubscription}
                      onAction={setSubscription}
                    />
                  </div>
                  <div className="mt-3 flex flex-wrap gap-1.5 border-t border-border pt-3">
                    <Link
                      to={`/admin?view=${u.id}`}
                      className="inline-flex min-h-9 items-center gap-1 rounded-md bg-secondary px-2.5 py-1.5 text-xs text-foreground"
                    >
                      <Eye size={13} /> צפה
                    </Link>
                    <button
                      onClick={() => setEditUser(u)}
                      className="inline-flex min-h-9 items-center gap-1 rounded-md bg-secondary px-2.5 py-1.5 text-xs text-foreground"
                    >
                      <Pencil size={13} /> ערוך
                    </button>
                    <button
                      aria-label="שלח מייל איפוס"
                      aria-busy={resetBusy.has(u.id)}
                      disabled={resetBusy.has(u.id)}
                      onClick={() => resetPass(u)}
                      className="inline-flex min-h-11 items-center gap-1 rounded-md bg-secondary px-2.5 py-1.5 text-xs text-foreground disabled:cursor-wait disabled:opacity-60"
                    >
                      <KeyRound size={13} aria-hidden="true" />{" "}
                      {resetBusy.has(u.id) ? "שולח…" : "איפוס"}
                    </button>
                    {!u.isAdmin && (
                      <button
                        onClick={() => deleteUser(u)}
                        className="inline-flex min-h-9 items-center gap-1 rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
                      >
                        <Trash2 size={13} /> מחק
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      {showAdd && (
        <AddUserModal
          onClose={() => setShowAdd(false)}
          onCreated={() => {
            setShowAdd(false);
            refresh();
          }}
        />
      )}
      {showInvite && (
        <InviteModal
          onClose={() => setShowInvite(false)}
          onSent={() => {
            setShowInvite(false);
            toast.success("ההזמנה נשלחה");
            refresh();
          }}
        />
      )}
      {editUser && (
        <EditUserModal
          user={editUser}
          onClose={() => setEditUser(null)}
          onSaved={() => {
            setEditUser(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}

function ToggleSwitch({
  checked,
  onChange,
  labelOn,
  labelOff,
}: {
  checked: boolean;
  onChange: () => void;
  labelOn: string;
  labelOff: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onChange}
      className="inline-flex items-center gap-2"
    >
      <span
        className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${checked ? "bg-success" : "bg-muted"}`}
      >
        <span
          className={`inline-block size-5 transform rounded-full bg-card shadow transition-transform ${checked ? "translate-x-0.5" : "-translate-x-[22px]"}`}
        />
      </span>
      <span className={`text-xs font-medium ${checked ? "text-success" : "text-muted-foreground"}`}>
        {checked ? labelOn : labelOff}
      </span>
    </button>
  );
}

function EditUserModal({
  user,
  onClose,
  onSaved,
}: {
  user: AdminUser;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [fullName, setFullName] = useState(user.full_name ?? "");
  const [email, setEmail] = useState(user.email);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const payload: { userId: string; fullName?: string; email?: string; password?: string } = {
        userId: user.id,
      };
      if (fullName && fullName !== user.full_name) payload.fullName = fullName;
      if (email && email !== user.email) payload.email = email;
      if (password) payload.password = password;
      await adminUpdateUser(payload);
      toast.success("המשתמש עודכן");
      onSaved();
    } catch (err: unknown) {
      toast.error(errorMessage(err));
      setBusy(false);
    }
  }
  return (
    <Modal onClose={busy ? undefined : onClose} title="עריכת משתמש">
      <form onSubmit={submit} aria-busy={busy}>
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">שם מלא</label>
            <input
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">מייל</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              dir="ltr"
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="admin-edit-password"
              className="mb-1 block text-xs text-muted-foreground"
            >
              סיסמה חדשה (השאירו ריק כדי לשמור על הסיסמה הנוכחית)
            </label>
            <input
              id="admin-edit-password"
              type="password"
              autoComplete="new-password"
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              dir="ltr"
              placeholder="לפחות 6 תווים"
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
            />
          </div>
          <div className="flex justify-start gap-2 pt-2">
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-rose px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-deep disabled:opacity-50"
            >
              {busy ? "שומר…" : "שמור"}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-border bg-card px-4 py-2 text-sm hover:bg-secondary"
            >
              ביטול
            </button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: "success" | "danger";
}) {
  const color =
    tone === "success"
      ? "text-success"
      : tone === "danger"
        ? "text-destructive"
        : "text-foreground";
  return (
    <div className="rounded-2xl bg-card p-4 ring-1 ring-border">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`mt-1 font-display text-3xl ${color}`}>{value}</div>
    </div>
  );
}

type AdminSubscriptionAction = (
  eventId: string,
  action: SubscriptionAction,
  options?: { months?: number; customExpires?: string },
) => Promise<void>;

function SubscriptionList({
  values,
  viewUserId,
  busyEventIds,
  needsReview,
  onReview,
  onAction,
}: {
  values?: AdminSubscriptionView[];
  viewUserId: string;
  busyEventIds: ReadonlySet<string>;
  needsReview: ReadonlySet<string>;
  onReview: (eventId: string) => Promise<void>;
  onAction: AdminSubscriptionAction;
}) {
  if (!values?.length) return <span className="text-xs text-muted-foreground">אין נתון</span>;
  return (
    <div className="space-y-2">
      {values.map((value) => (
        <div key={value.eventId} className="rounded-xl border border-border p-2">
          <Link
            to={`/admin?view=${encodeURIComponent(viewUserId)}&event=${encodeURIComponent(value.eventId)}`}
            className="mb-2 inline-block text-xs font-semibold text-rose underline"
          >
            צפה באירוע
          </Link>
          <SubscriptionCell
            value={value}
            busy={busyEventIds.has(value.eventId)}
            onReview={needsReview.has(value.eventId) ? onReview : undefined}
            onAction={onAction}
          />
        </div>
      ))}
    </div>
  );
}

function SubscriptionCell({
  value,
  busy,
  onReview,
  onAction,
}: {
  value: AdminSubscriptionView;
  busy: boolean;
  onReview?: (eventId: string) => Promise<void>;
  onAction: AdminSubscriptionAction;
}) {
  const [customDate, setCustomDate] = useState("");
  const label =
    value.status === "premium_active"
      ? "Premium פעיל"
      : value.status === "premium_expired"
        ? "Premium פג"
        : value.status === "trial_active"
          ? "ניסיון פעיל"
          : "ניסיון פג";
  const tone =
    value.status === "premium_active"
      ? "bg-gold/15 text-foreground ring-gold/40"
      : value.status === "trial_active"
        ? "bg-secondary text-foreground ring-border"
        : "bg-destructive/10 text-destructive ring-destructive/30";

  return (
    <div className="min-w-32 text-xs">
      <div className="mb-1 font-semibold text-foreground">
        {value.eventName?.trim() || "אירוע ללא שם"}
        {value.weddingDate && (
          <span className="mr-1 font-normal text-muted-foreground">
            · {formatDateHe(value.weddingDate)}
          </span>
        )}
      </div>
      <span className={`inline-flex rounded-full px-2 py-0.5 font-semibold ring-1 ${tone}`}>
        {label}
      </span>
      <div className="mt-1 text-muted-foreground">
        תוקף: {formatDateHe(value.expiresAt)}
        {value.daysRemaining > 0 ? ` · ${value.daysRemaining} ימים` : ""}
      </div>
      {value.subscription?.premium_started_at && (
        <div className="mt-0.5 text-[11px] text-muted-foreground">
          התחלת Premium: {formatDateHe(value.subscription.premium_started_at)}
        </div>
      )}
      <div className="mt-0.5 text-[11px] text-muted-foreground">
        התחלת ניסיון: {formatDateHe(value.subscription?.trial_started_at ?? null)}
      </div>
      {onReview ? (
        <div role="alert" className="mt-2 max-w-64 rounded-lg bg-gold/15 p-2 text-xs">
          <p>לא התקבל אישור לשינוי. לפני פעולה נוספת רעננו ובדקו את תוקף המנוי.</p>
          <button
            type="button"
            className="min-h-11 font-semibold text-rose underline"
            onClick={() => void onReview(value.eventId)}
          >
            רענון נתוני המנויים
          </button>
        </div>
      ) : (
        <details className="mt-2">
          <summary className="cursor-pointer select-none text-[11px] font-semibold text-rose">
            ניהול מנוי
          </summary>
          <div className="mt-2 flex max-w-64 flex-wrap gap-1.5">
            <SubscriptionActionButton
              disabled={busy}
              onClick={() => onAction(value.eventId, "grant_premium", { months: 1 })}
            >
              Premium לחודש
            </SubscriptionActionButton>
            <SubscriptionActionButton
              disabled={busy}
              onClick={() => onAction(value.eventId, "grant_premium", { months: 6 })}
            >
              Premium ל-6 חודשים
            </SubscriptionActionButton>
            <SubscriptionActionButton
              disabled={busy}
              onClick={() => onAction(value.eventId, "grant_premium", { months: 12 })}
            >
              Premium ל-12 חודשים
            </SubscriptionActionButton>
            <SubscriptionActionButton
              disabled={busy}
              onClick={() => onAction(value.eventId, "extend_premium", { months: 6 })}
            >
              הארכה ב-6 חודשים
            </SubscriptionActionButton>
            <div className="flex w-full gap-1.5 pt-1">
              <input
                type="date"
                value={customDate}
                min={new Date().toISOString().slice(0, 10)}
                onChange={(event) => setCustomDate(event.target.value)}
                aria-label="תאריך סיום Premium מותאם"
                className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 text-[11px]"
              />
              <SubscriptionActionButton
                disabled={busy || !customDate}
                onClick={() =>
                  onAction(value.eventId, "grant_premium", {
                    customExpires: new Date(`${customDate}T23:59:59`).toISOString(),
                  })
                }
              >
                עד תאריך
              </SubscriptionActionButton>
            </div>
            <SubscriptionActionButton
              disabled={busy}
              onClick={() => onAction(value.eventId, "reset_trial", { months: 21 })}
            >
              איפוס ניסיון
            </SubscriptionActionButton>
            <SubscriptionActionButton
              disabled={busy}
              danger
              onClick={() => onAction(value.eventId, "revoke_premium")}
            >
              ביטול Premium
            </SubscriptionActionButton>
            {busy && <Loader2 className="size-4 animate-spin text-muted-foreground" />}
          </div>
        </details>
      )}
    </div>
  );
}

function SubscriptionActionButton({
  children,
  disabled,
  danger = false,
  onClick,
}: {
  children: React.ReactNode;
  disabled: boolean;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`rounded-md px-2 py-1 text-[11px] ring-1 disabled:cursor-not-allowed disabled:opacity-50 ${
        danger
          ? "bg-destructive/10 text-destructive ring-destructive/30"
          : "bg-secondary text-foreground ring-border hover:bg-secondary/70"
      }`}
    >
      {children}
    </button>
  );
}

function AddUserModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      await adminCreateUser({ fullName, email, password });
      toast.success("המשתמש נוצר");
      onCreated();
    } catch (err: unknown) {
      toast.error(errorMessage(err));
      setBusy(false);
    }
  }
  return (
    <Modal onClose={busy ? undefined : onClose} title="הוסף משתמש חדש">
      <form onSubmit={submit} aria-busy={busy}>
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          <input
            required
            placeholder="שם מלא"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
          />
          <input
            required
            type="email"
            placeholder="מייל"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            dir="ltr"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
          />
          <input
            required
            type="password"
            autoComplete="new-password"
            minLength={6}
            aria-label="סיסמה חדשה"
            placeholder="סיסמה (לפחות 6 תווים)"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            dir="ltr"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
          />
          <div className="flex justify-start gap-2 pt-2">
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-rose px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-deep disabled:opacity-50"
            >
              {busy ? "יוצר…" : "צור חשבון"}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-border bg-card px-4 py-2 text-sm hover:bg-secondary"
            >
              ביטול
            </button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

function InviteModal({ onClose, onSent }: { onClose: () => void; onSent: () => void }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await adminInviteUser({ email });
      onSent();
    } catch (err: unknown) {
      toast.error(errorMessage(err));
    }
    setBusy(false);
  }
  return (
    <Modal onClose={onClose} title="הזמן משתמש במייל">
      <form onSubmit={submit} className="space-y-3">
        <p className="text-xs text-muted-foreground">המוזמן יקבל מייל עם לינק להשלמת הרשמה.</p>
        <input
          required
          type="email"
          placeholder="מייל"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          dir="ltr"
          className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
        />
        <div className="flex justify-start gap-2 pt-2">
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-rose px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-deep disabled:opacity-50"
          >
            {busy ? "שולח…" : "שלח הזמנה"}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border bg-card px-4 py-2 text-sm hover:bg-secondary"
          >
            ביטול
          </button>
        </div>
      </form>
    </Modal>
  );
}

function Modal({
  children,
  title,
  onClose,
}: {
  children: React.ReactNode;
  title: string;
  onClose?: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-foreground/40 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl bg-card p-6 shadow-xl ring-1 ring-border"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-4 font-display text-xl">{title}</h3>
        {children}
      </div>
    </div>
  );
}
