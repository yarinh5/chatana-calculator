import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, UserPlus, Upload, PartyPopper, List, ContactRound } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { waitForGuestSettingsSave } from "@/hooks/useGuestSettings";
import { useAuth } from "@/hooks/use-auth";
import { useWorkspace } from "@/hooks/useWorkspace";
import { AppTopBar } from "@/components/AppTopBar";
import { useGuests, type GuestFilter } from "@/hooks/useGuests";
import { useGuestPreference } from "@/hooks/useGuestPreference";
import { useGuestMembers, useReceptionMembers } from "@/hooks/useGuestMembers";
import { useGuestCategories } from "@/hooks/useGuestCategories";
import { useActiveSeatingLayout } from "@/hooks/useActiveSeatingLayout";
import { useSubscription } from "@/hooks/useSubscription";
import { GuestStats } from "@/components/guests/GuestStats";
import { GuestTable } from "@/components/guests/GuestTable";
import { GiftCashBalance } from "@/components/guests/GiftCashBalance";
import { GuestGiftDetails } from "@/components/guests/GuestGiftDetails";
import { useGuestGifts } from "@/hooks/useGuestGifts";
import { useReceptionSync } from "@/hooks/useReceptionSync";
import { AddGuestModal } from "@/components/guests/AddGuestModal";
import { ImportGuestModal } from "@/components/guests/ImportGuestModal";
import { ContactImportDialog } from "@/components/guests/ContactImportDialog";
import { WeddingDayMode } from "@/components/guests/WeddingDayMode";
import { ExportMenu } from "@/components/guests/ExportMenu";
import { GuestPrintSheet } from "@/components/guests/GuestPrintSheet";
import { GuestDetailsDialog } from "@/components/guests/GuestDetailsDialog";
import { GuestCategoryManager } from "@/components/guests/GuestCategoryManager";
import { UpgradeDialog } from "@/components/subscription/UpgradeDialog";
import type { Guest } from "@/hooks/useGuests";
import type { UpgradeReason } from "@/lib/subscription";
import { formatGiftAmount, summarizeGifts } from "@/lib/gifts";
import { groupGiftLedger } from "@/lib/gift-methods";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import { estimateCommittedExpenses } from "@/lib/expense-pricing";
import { receptionTables } from "@/lib/seating-wedding-day";
import { receptionResponses } from "@/lib/wedding-day";
import { usePlanningRsvp } from "@/hooks/usePlanningAudience";
import type { ReceptionSeating } from "@/components/guests/ReceptionSeating";

const FILTERS: { key: GuestFilter; label: string }[] = [
  { key: "all", label: "הכל" },
  { key: "arrived", label: "הגיעו" },
  { key: "not_arrived", label: "לא הגיעו" },
  { key: "pending", label: "טרם סומנו" },
  { key: "חתן", label: "צד חתן" },
  { key: "כלה", label: "צד כלה" },
  { key: "משותף", label: "משותף" },
];

type GuestListProps = {
  eventIdOverride?: string | null;
  forceReadOnly?: boolean;
  topBar?: ReactNode;
  banner?: ReactNode;
  title?: string;
  subtitle?: string;
};

export default function GuestList({
  eventIdOverride,
  forceReadOnly = false,
  topBar,
  banner,
  title = "רשימת המוזמנים",
  subtitle = "ניהול הגעה, מתנות וסיכום כספי",
}: GuestListProps = {}) {
  const { session, isAdmin } = useAuth();
  const workspace = useWorkspace();
  const userId = session?.user.id ?? null;
  const [eventId, setEventId] = useState<string | null>(null);
  const [eventLoading, setEventLoading] = useState(true);
  const [eventError, setEventError] = useState<string | null>(null);
  const [hasEvent, setHasEvent] = useState(false);
  const [totalExpenses, setTotalExpenses] = useState<number | null>(null);
  const [financialSummaryError, setFinancialSummaryError] = useState<string | null>(null);
  const adminView = !!eventIdOverride || forceReadOnly;
  const [dayMode, setDayMode] = useGuestPreference(
    "wb-day-mode",
    userId,
    adminView || eventId !== workspace.activeEventId ? null : eventId,
  );
  const receptionLeaveGuard = useRef<(() => boolean) | null>(null);
  const canLeaveReception = () => receptionLeaveGuard.current?.() ?? true;
  const [showAdd, setShowAdd] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showContacts, setShowContacts] = useState(false);
  const contactLeaveGuard = useRef<(() => boolean) | null>(null);
  const [selectedGuestId, setSelectedGuestId] = useState<string | null>(null);
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);
  const canViewGuests = adminView || workspace.can("guests_view");
  const canEditGuests = !adminView && workspace.can("guests_edit");
  const workspaceCanViewGifts = adminView || workspace.can("gifts_view");
  const workspaceCanViewAttendance = adminView || workspace.can("wedding_day_view");
  const canViewBudget = adminView || workspace.can("budget_view");
  const canViewExpenses = adminView || workspace.can("expenses_view");
  const subscription = useSubscription(eventId, { includeExpenseCount: false });
  const loadSeq = useRef(0);
  const effectiveReadOnly =
    forceReadOnly ||
    !canEditGuests ||
    (!adminView && workspace.activeEventId !== eventId) ||
    subscription.loading ||
    !!subscription.error ||
    subscription.isExpired;
  // A failed refresh keeps an already open campaign in memory, without permitting edits.
  const canRetainCampaign =
    !!userId &&
    canViewGuests &&
    canEditGuests &&
    !adminView &&
    !forceReadOnly &&
    workspace.can("rsvp_view") &&
    workspace.can("rsvp_edit") &&
    (subscription.isTrialActive || subscription.isPremiumActive);
  // A failed refresh may pause an open Premium station. It never authorizes a write.
  const receptionPaused = !!subscription.error && subscription.isPremiumActive;
  const keepReceptionOpen = subscription.canUseAttendance || receptionPaused;
  const expiredReason: UpgradeReason =
    subscription.status === "premium_expired" ? "premium_expired" : "trial_expired";

  const loadEvent = useCallback(async () => {
    const requestId = ++loadSeq.current;
    if (!userId && !eventIdOverride) return;
    if (!eventIdOverride && workspace.loading) {
      setEventLoading(true);
      return;
    }
    setEventLoading(true);
    setEventError(null);
    setTotalExpenses(null);
    setFinancialSummaryError(null);
    setShowAdd(false);
    setShowImport(false);
    setShowContacts(false);
    setSelectedGuestId(null);
    setUpgradeReason(null);
    try {
      const eventResult = eventIdOverride
        ? { data: { id: eventIdOverride }, error: null }
        : workspace.loading
          ? { data: null, error: null }
          : {
              data: workspace.activeEventId ? { id: workspace.activeEventId } : null,
              error: workspace.error,
            };

      if (eventResult.error) throw eventResult.error;

      const ev = eventResult.data;

      if (!ev) {
        if (requestId !== loadSeq.current) return;
        setEventId(null);
        setHasEvent(false);
        setTotalExpenses(null);
        return;
      }

      if (requestId !== loadSeq.current) return;
      setEventId(ev.id);
      setHasEvent(true);
      if (canViewBudget && canViewExpenses && workspaceCanViewGifts) {
        try {
          await waitForGuestSettingsSave(userId, ev.id);
          if (requestId !== loadSeq.current) return;
          const [expenses, guestSettingsResult] = await Promise.all([
            loadCompleteFinanceRows((from, to) =>
              supabase
                .from("expenses")
                .select("id,price,meal_price", { count: "exact" })
                .eq("event_id", ev.id)
                .order("id")
                .range(from, to),
            ),
            supabase
              .from("guest_settings")
              .select("total_invited,attendance_rate,reserve")
              .eq("event_id", ev.id)
              .maybeSingle(),
          ]);
          if (requestId !== loadSeq.current) return;
          if (guestSettingsResult.error) throw guestSettingsResult.error;
          setTotalExpenses(estimateCommittedExpenses(expenses, guestSettingsResult.data));
        } catch {
          if (requestId !== loadSeq.current) return;
          setTotalExpenses(null);
          setFinancialSummaryError("פער המתנות מול ההתחייבויות אינו זמין כרגע. נסו לרענן.");
        }
      } else {
        setTotalExpenses(null);
      }
    } catch {
      if (requestId !== loadSeq.current) return;
      setTotalExpenses(null);
      setEventError("לא הצלחנו לטעון את האירוע.");
      setEventId(null);
      setHasEvent(false);
    } finally {
      if (requestId === loadSeq.current) setEventLoading(false);
    }
  }, [
    canViewBudget,
    canViewExpenses,
    workspaceCanViewGifts,
    eventIdOverride,
    userId,
    workspace.activeEventId,
    workspace.error,
    workspace.loading,
  ]);

  useEffect(() => {
    void loadEvent();
  }, [loadEvent]);

  const guestMembers = useGuestMembers(dayMode && !adminView ? null : eventId);
  const memberDataReady =
    !!eventId &&
    guestMembers.loadedEventId === eventId &&
    !guestMembers.loading &&
    !guestMembers.error;
  const memberSearchByGuestId = useMemo(
    () =>
      (memberDataReady ? guestMembers.members : []).reduce<Record<string, string>>(
        (acc, member) => {
          const current = acc[member.guest_id] ?? "";
          acc[member.guest_id] = [current, member.full_name].filter(Boolean).join(" ");
          return acc;
        },
        {},
      ),
    [guestMembers.members, memberDataReady],
  );
  const guestEventId = adminView || eventId === workspace.activeEventId ? eventId : null;
  const {
    allGuests,
    guests,
    loading,
    error: guestsError,
    reload: reloadGuests,
    refreshReceptionGuests,
    refreshing: refreshingGuests,
    receptionConflicts,
    stats,
    searchTerm,
    setSearchTerm,
    filter,
    setFilter,
    addGuest,
    updateGuest,
    deleteGuest,
    importGuests,
  } = useGuests(guestEventId, effectiveReadOnly, memberSearchByGuestId);
  // A masked RPC result can arrive before the workspace permission refresh.
  // A hidden count cannot be treated as a zero at reception or in an export.
  const canViewAttendance =
    workspaceCanViewAttendance && !allGuests.some((guest) => guest.can_view_attendance === false);
  const canEditAttendance = canViewAttendance && !adminView && workspace.can("wedding_day_edit");
  const attendanceLocked =
    !effectiveReadOnly && (!canEditAttendance || !subscription.canUseAttendance);
  useEffect(() => {
    if (dayMode && !subscription.loading && (!keepReceptionOpen || !canEditAttendance)) {
      setDayMode(false);
    }
  }, [dayMode, keepReceptionOpen, subscription.loading, canEditAttendance, setDayMode]);

  const canViewGifts =
    workspaceCanViewGifts && !allGuests.some((guest) => guest.can_view_gifts === false);
  const canEditGifts = canViewGifts && !adminView && workspace.can("gifts_edit");
  const giftsReadOnly = effectiveReadOnly || !canEditGifts;
  const guestGifts = useGuestGifts(canViewGifts ? guestEventId : null);
  const detailedGiftGuestIds = useMemo(
    () =>
      new Set(
        guestGifts.entries
          .filter(
            (gift) =>
              !gift.legacy_slot ||
              gift.received_on !== null ||
              gift.check_due_on !== null ||
              gift.deposited_on !== null ||
              gift.deposit_status === "deposited" ||
              gift.notes !== null ||
              gift.payment_method === "Bit" ||
              gift.payment_method === "PayBox",
          )
          .map((gift) => gift.guest_id),
      ),
    [guestGifts.entries],
  );

  const inReception =
    dayMode &&
    !adminView &&
    canViewGuests &&
    canViewAttendance &&
    canEditAttendance &&
    !forceReadOnly &&
    keepReceptionOpen &&
    !!guestEventId;
  const canViewSeating = inReception && workspace.can("seating_view");
  useReceptionSync(
    inReception && !receptionPaused ? guestEventId : null,
    canViewGifts,
    async (signal) => {
      // Explicit refresh validates the operator's corrections. Never supersede it
      // or let a background read dismiss a conflict on the operator's behalf.
      if (loading || refreshingGuests || guestGifts.loading || guestGifts.refreshing) return;
      await Promise.all([reloadGuests(false, signal), canViewGifts && guestGifts.refresh(signal)]);
    },
  );
  const canViewResponses = inReception && workspace.can("rsvp_view");
  const seating = useActiveSeatingLayout(guestEventId, userId, canViewSeating);
  const identities = useReceptionMembers(inReception ? guestEventId : null, userId);
  const responses = usePlanningRsvp(guestEventId, userId, canViewResponses);
  const responsesLoading =
    canViewResponses && (responses.isFetching || loading || refreshingGuests);
  const receptionReport = useMemo(() => {
    if (!canViewResponses) return null;
    if (
      responses.error ||
      responsesLoading ||
      !responses.data ||
      guestsError ||
      allGuests.some((guest) => guest.event_id !== guestEventId)
    ) {
      return { labels: new Map<string, string>(), summary: null };
    }
    return receptionResponses(allGuests, responses.data.rows);
  }, [
    allGuests,
    guestEventId,
    canViewResponses,
    guestsError,
    responses.data,
    responses.error,
    responsesLoading,
  ]);

  const receptionSeating = useMemo<ReceptionSeating>(() => {
    if (!canViewSeating) return { kind: "hidden" };
    if (seating.loading || seating.refreshing || loading) return { kind: "loading" };
    if (
      !seating.available ||
      guestsError ||
      !guestEventId ||
      allGuests.some((guest) => guest.event_id !== guestEventId)
    )
      return { kind: "unavailable" };
    if (!seating.activeLayout) return { kind: "no_layout" };
    try {
      const { name, plan } = seating.activeLayout;
      return {
        kind: "ready",
        layoutId: seating.activeLayout.id,
        version: seating.activeLayout.version,
        layoutName: name,
        plan,
        byGuestId: receptionTables(plan, allGuests, identities.members),
        memberVersions: identities.versions,
        checkingMembers: identities.refreshing,
      };
    } catch {
      return { kind: "unavailable" };
    }
  }, [
    allGuests,
    canViewSeating,
    guestEventId,
    guestsError,
    loading,
    seating.activeLayout,
    seating.available,
    seating.refreshing,
    seating.loading,
    identities.members,
    identities.versions,
    identities.refreshing,
  ]);
  const receptionMembers = useMemo(() => {
    const names: Record<string, string[]> = Object.create(null);
    if (identities.members && !guestsError) {
      for (const member of identities.members) {
        if (member.full_name?.trim()) (names[member.guest_id] ??= []).push(member.full_name.trim());
      }
    }
    return names;
  }, [identities.members, guestsError]);
  const guestListReadOnly = effectiveReadOnly || !!guestsError;
  const canManageCategories =
    !!guestEventId && !adminView && !guestListReadOnly && (workspace.isOwner || isAdmin);
  const guestCategories = useGuestCategories(guestEventId, canManageCategories);
  const categoriesAvailable = !guestCategories.loading && !guestCategories.error;
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const guest of allGuests) {
      if (guest.group_category)
        counts.set(guest.group_category, (counts.get(guest.group_category) ?? 0) + 1);
    }
    return counts;
  }, [allGuests]);

  useEffect(() => {
    if (!canViewAttendance && ["arrived", "not_arrived", "pending"].includes(String(filter))) {
      setFilter("all");
    }
  }, [canViewAttendance, filter, setFilter]);

  const selectedGuest = useMemo(
    () => allGuests.find((guest) => guest.id === selectedGuestId) ?? null,
    [allGuests, selectedGuestId],
  );

  const giftReport = useMemo(() => {
    if (!canViewGifts || loading || guestsError) return { summary: null, error: false };
    try {
      return { summary: summarizeGifts(allGuests), error: false };
    } catch {
      return { summary: null, error: true };
    }
  }, [allGuests, canViewGifts, guestsError, loading]);
  const giftSummary = giftReport.summary;
  const giftDetailsLoading = guestGifts.loading || guestGifts.refreshing;
  const giftLedger = useMemo(() => {
    if (
      !guestEventId ||
      !giftSummary ||
      giftDetailsLoading ||
      guestGifts.error ||
      guestGifts.loadedEventId !== guestEventId
    )
      return null;
    try {
      return groupGiftLedger(guestEventId, guestGifts.entries, allGuests);
    } catch {
      return null;
    }
  }, [
    guestEventId,
    giftSummary,
    giftDetailsLoading,
    guestGifts.error,
    guestGifts.loadedEventId,
    guestGifts.entries,
    allGuests,
  ]);
  const completeGiftSummary = giftSummary?.invalidGiftRows === 0 ? giftSummary : null;
  const giftMethods = canViewGifts ? (giftLedger?.methodByGuest ?? null) : null;

  const dayStats = useMemo(
    () => ({
      arrivedCount: stats.arrivedCount,
      totalInvited: stats.totalInvited,
      totalGifts: completeGiftSummary?.total ?? null,
    }),
    [completeGiftSummary, stats.arrivedCount, stats.totalInvited],
  );

  const openBlocked = (reason: UpgradeReason = "generic") => {
    setUpgradeReason(subscription.isExpired ? expiredReason : reason);
  };
  const blockStaleGuestList = () => {
    if (!guestsError) return false;
    toast.error("רשימת המוזמנים לא עודכנה. טענו אותה מחדש לפני עריכה.");
    return true;
  };
  const blockIncompleteMembers = () => {
    if (memberDataReady) return false;
    toast.error("הפירוט האישי לא נטען. נסו שוב לפני עריכת משתתפים.");
    return true;
  };
  const visibleFilters = useMemo(
    () =>
      FILTERS.filter((filterOption) =>
        canViewAttendance
          ? true
          : !["arrived", "not_arrived", "pending"].includes(String(filterOption.key)),
      ),
    [canViewAttendance],
  );

  const handleUpdateGuest = async (
    id: string,
    updates: Partial<Guest>,
    onCommitted?: (revision: string) => void,
  ) => {
    if (blockStaleGuestList()) return false;
    const touchesAttendance = updates.arrived !== undefined || updates.arrived_count !== undefined;
    const touchesGift = updates.gift_amount !== undefined || updates.payment_method !== undefined;
    if (effectiveReadOnly) {
      openBlocked(subscription.isExpired ? expiredReason : "generic");
      return false;
    }
    if (touchesAttendance && attendanceLocked) {
      openBlocked("attendance");
      return false;
    }
    if (touchesGift && !canEditGifts) {
      toast.error("אין הרשאה לעריכת מתנות");
      return false;
    }
    if (touchesGift && !giftMethods) {
      toast.error("רעננו את פירוט המתנות לפני עריכה.");
      return false;
    }
    if (touchesGift && detailedGiftGuestIds.has(id)) {
      toast.error("לקבוצה יש מתנות מפורטות. ערכו אותן באזור ׳מתנות מפורטות׳ בהמשך העמוד.");
      return false;
    }
    const saved = await updateGuest(id, updates, onCommitted);
    if (saved && touchesGift) void guestGifts.refresh();
    return saved;
  };

  const handleDeleteGuest = async (id: string) => {
    if (blockStaleGuestList()) return false;
    if (effectiveReadOnly) {
      openBlocked(subscription.isExpired ? expiredReason : "generic");
      return false;
    }
    const guest = allGuests.find((row) => row.id === id && row.event_id === guestEventId);
    if (!guest) return false;
    const warning = canViewGifts ? " גם מתנות המשויכות לקבוצה יימחקו." : "";
    if (
      !window.confirm(
        `למחוק את קבוצת ההזמנה ״${guest.full_name}״ ואת פירוט המשתתפים שלה?\nכל שיבוצי הקבוצה יימחקו מכל סקיצות ההושבה.${warning}`,
      )
    )
      return false;
    const ok = await deleteGuest(id);
    if (ok) {
      if (selectedGuestId === id) setSelectedGuestId(null);
      await Promise.all([guestMembers.refresh(), canViewGifts && guestGifts.refresh()]);
    }
    return ok;
  };

  const handleImportGuests = async (...args: Parameters<typeof importGuests>) => {
    if (blockStaleGuestList()) return { status: "denied" as const, savedCount: 0 };
    if (effectiveReadOnly) {
      openBlocked(subscription.isExpired ? expiredReason : "generic");
      return { status: "denied" as const, savedCount: 0 };
    }
    return await importGuests(...args);
  };

  if (eventLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Loader2 className="size-8 animate-spin text-rose" />
      </div>
    );
  }

  if (eventError) {
    return (
      <div className="min-h-screen bg-background" dir="rtl">
        {topBar ?? <AppTopBar subscription={subscription} />}
        {banner}
        <main className="mx-auto max-w-3xl px-4 py-10 text-center">
          <div className="rounded-2xl border border-destructive/20 bg-card p-8 shadow-sm">
            <h1 className="font-display text-2xl text-foreground">שגיאה בטעינת האירוע</h1>
            <p className="mt-2 text-sm text-muted-foreground">{eventError}</p>
            <button
              type="button"
              onClick={() => {
                if (!eventIdOverride && workspace.error) void workspace.refresh();
                else void loadEvent();
              }}
              className="mt-5 rounded-xl bg-rose px-4 py-2 text-sm font-medium text-white hover:bg-rose/90"
            >
              נסה שוב
            </button>
          </div>
        </main>
      </div>
    );
  }

  if (!hasEvent || !eventId) {
    return (
      <div className="min-h-screen bg-background" dir="rtl">
        {topBar ?? <AppTopBar subscription={subscription} />}
        {banner}
        <main className="mx-auto max-w-3xl px-4 py-10 text-center">
          <div className="rounded-2xl border border-dashed border-border bg-card p-8">
            <h1 className="font-display text-2xl text-foreground">אין אירוע להצגה</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              לאחר יצירת אירוע תוכלו לנהל כאן את רשימת המוזמנים.
            </p>
          </div>
        </main>
      </div>
    );
  }

  if ((!adminView && workspace.activeEventId !== eventId) || loading || subscription.loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Loader2 className="size-8 animate-spin text-rose" />
      </div>
    );
  }

  const printable = canViewGuests && !guestsError && memberDataReady ? guests : null;
  return (
    <div className="min-h-screen bg-background" dir="rtl">
      {!inReception && (
        <GuestPrintSheet
          guests={printable}
          filtered={filter !== "all" || !!searchTerm.trim()}
          giftMethods={giftMethods}
          missingGiftData={canViewGifts && !giftMethods}
          canViewAttendance={canViewAttendance}
        />
      )}
      {topBar ?? (
        <AppTopBar
          subscription={subscription}
          sticky={!inReception}
          beforeLeave={
            inReception ? canLeaveReception : () => contactLeaveGuard.current?.() ?? true
          }
        />
      )}
      {banner}
      {subscription.error && (
        <div
          role="alert"
          className="border-b border-destructive/20 bg-destructive/10 text-destructive"
        >
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm md:px-6">
            <span>לא הצלחנו לטעון את מצב המנוי. עריכה חסומה עד שהבדיקה תושלם.</span>
            <button
              type="button"
              onClick={() => void subscription.refresh()}
              className="rounded-full bg-card px-3 py-1 text-xs font-semibold text-foreground ring-1 ring-border hover:bg-secondary"
            >
              נסה שוב
            </button>
          </div>
        </div>
      )}
      {subscription.isExpired && (
        <div className="border-b border-gold/30 bg-gold/15 text-foreground">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm md:px-6">
            <span className="font-semibold">
              {subscription.status === "premium_expired"
                ? "תקופת ה-Premium הסתיימה"
                : "תקופת הניסיון הסתיימה"}
            </span>
            <span className="text-xs text-muted-foreground">
              המידע שלכם שמור. ניתן לצפות בנתונים ולשדרג כדי לחזור לעריכה.
            </span>
          </div>
        </div>
      )}
      <main className="mx-auto max-w-6xl px-3 py-5 sm:px-4 md:px-6">
        {!canViewGuests && (
          <div className="mb-5 rounded-2xl border border-border bg-card p-6 text-center text-sm text-muted-foreground">
            אין לכם הרשאה לצפייה ברשימת המוזמנים בסביבת העבודה הזו.
          </div>
        )}
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-display text-2xl text-foreground sm:text-3xl">{title}</h1>
            <p className="text-sm text-muted-foreground">{subtitle}</p>
          </div>
          {!forceReadOnly && canViewAttendance && (
            <button
              disabled={!inReception && !!subscription.error}
              onClick={() => {
                if (inReception) {
                  if (canLeaveReception()) setDayMode(false);
                  return;
                }
                if (!canEditAttendance || !subscription.canUseAttendance) {
                  openBlocked("attendance");
                  return;
                }
                setDayMode(true);
              }}
              className={`inline-flex min-h-10 items-center gap-1.5 rounded-full px-4 text-sm font-medium ring-1 ${
                inReception
                  ? "bg-rose text-white ring-rose"
                  : "bg-card text-foreground ring-border hover:bg-secondary"
              }`}
            >
              {inReception ? <List size={16} /> : <PartyPopper size={16} />}
              {inReception ? "חזרה לניהול" : "מצב יום החתונה"}
            </button>
          )}
        </header>

        {canViewGuests && guestsError && (!inReception || !allGuests.length) && (
          <div
            role="alert"
            className="mb-5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
          >
            <span>
              {allGuests.length
                ? "רשימת המוזמנים המוצגת עשויה להיות ישנה. עריכה וייצוא חסומים עד לטעינה מוצלחת."
                : "רשימת המוזמנים לא נטענה. הנתונים אינם זמינים כרגע."}
            </span>
            <button
              type="button"
              onClick={() => void reloadGuests()}
              className="rounded-full bg-card px-3 py-1 text-xs font-semibold text-foreground ring-1 ring-border hover:bg-secondary"
            >
              נסה שוב
            </button>
          </div>
        )}

        {!canViewGuests || (guestsError && allGuests.length === 0) ? null : inReception ? (
          <WeddingDayMode
            key={`${userId}:${eventId}`}
            leaveGuard={receptionLeaveGuard}
            guests={allGuests}
            listError={!!guestsError}
            stats={dayStats}
            onUpdate={handleUpdateGuest}
            receptionConflicts={receptionConflicts}
            onRefresh={async () => {
              const [guestsUpdated, layoutUpdated, membersUpdated, responsesUpdated, giftsUpdated] =
                await Promise.all([
                  refreshReceptionGuests(),
                  canViewSeating ? seating.refresh() : true,
                  identities.refresh(),
                  canViewResponses
                    ? responses
                        .refetch()
                        .then((result) => result.isSuccess && result.fetchStatus === "idle")
                    : true,
                  canViewGifts ? guestGifts.refresh() : true,
                ]);
              return {
                guestsUpdated,
                detailsUpdated: layoutUpdated && membersUpdated && responsesUpdated && giftsUpdated,
              };
            }}
            readOnly={guestListReadOnly}
            attendanceLocked={attendanceLocked}
            onAttendanceBlocked={() => openBlocked("attendance")}
            canViewGifts={canViewGifts}
            giftsReadOnly={giftsReadOnly}
            giftMethods={giftMethods}
            detailedGiftGuestIds={detailedGiftGuestIds}
            seating={receptionSeating}
            onRefreshLayout={async () => {
              const [layout] = await Promise.all([seating.refreshLayout(), identities.refresh()]);
              return layout;
            }}
            onRetryAssignmentAccess={
              receptionPaused &&
              canViewSeating &&
              workspace.can("seating_edit") &&
              !guestsError &&
              canEditGuests
                ? subscription.refresh
                : undefined
            }
            onAssignPlaces={
              canViewSeating &&
              workspace.can("seating_edit") &&
              !guestListReadOnly &&
              !attendanceLocked &&
              subscription.canEdit
                ? seating.assignPlaces
                : undefined
            }
            memberNames={receptionMembers}
            membersRefreshing={identities.refreshing}
            memberError={identities.unavailable}
            receptionReport={receptionReport}
            responsesLoading={responsesLoading}
          />
        ) : (
          <div className="space-y-5">
            <GuestStats
              stats={stats}
              giftSummary={giftSummary}
              totalExpenses={totalExpenses}
              canViewGifts={canViewGifts}
              canViewAttendance={canViewAttendance}
              canViewBudget={canViewBudget}
            />

            {guestEventId &&
              userId &&
              canViewGifts &&
              !guestGifts.loading &&
              !guestGifts.refreshing && (
                <GiftCashBalance
                  eventId={guestEventId}
                  ledgerRevision={guestGifts.ledgerRevision}
                  userId={userId}
                  canViewPayments={
                    canViewBudget &&
                    canViewExpenses &&
                    (adminView || workspace.can("payments_view")) &&
                    !subscription.error &&
                    subscription.plan === "premium"
                  }
                />
              )}

            {financialSummaryError && (
              <div
                role="alert"
                className="rounded-xl border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
              >
                <p>{financialSummaryError}</p>
                <button type="button" onClick={() => void loadEvent()} className="mt-1 underline">
                  נסו שוב
                </button>
              </div>
            )}

            {giftReport.error && (
              <p
                role="alert"
                className="rounded-xl border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
              >
                סיכום המתנות אינו זמין כרגע כי אחד הסכומים חורג מטווח החישוב הבטוח.
              </p>
            )}
            {giftSummary && (
              <section
                className="rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5"
                aria-label="סיכום מתנות"
              >
                <h2 className="font-display text-lg text-foreground">סיכום מתנות</h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  הממוצעים כוללים קבוצות עם מתנה חיובית. הממוצע לאדם מבוסס על גודל הקבוצה. כל קבוצה
                  נספרת פעם אחת בכל אמצעי שבו השתמשה.
                </p>
                <div className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                  <div>
                    <span className="block text-xs text-muted-foreground">סה״כ מתנות</span>
                    <strong>{formatGiftAmount(giftSummary.total)}</strong>
                  </div>
                  <div>
                    <span className="block text-xs text-muted-foreground">קבוצות עם מתנה</span>
                    <strong>{giftSummary.giftedGroups}</strong>
                  </div>
                  <div>
                    <span className="block text-xs text-muted-foreground">ממוצע לקבוצה</span>
                    <strong>{formatGiftAmount(giftSummary.averagePerGiftedGroup)}</strong>
                  </div>
                  <div>
                    <span className="block text-xs text-muted-foreground">ממוצע לאדם בקבוצה</span>
                    <strong>
                      {giftSummary.averagePerInvitedPerson === null
                        ? "לא זמין"
                        : formatGiftAmount(giftSummary.averagePerInvitedPerson)}
                    </strong>
                  </div>
                </div>
                {(giftSummary.invalidGiftRows > 0 || giftSummary.invalidGroupSizeRows > 0) && (
                  <p role="status" className="mt-3 text-xs text-amber-700">
                    {giftSummary.invalidGiftRows > 0 &&
                      `${giftSummary.invalidGiftRows} מתנות עם סכום לא תקין לא נכללו בסיכום. `}
                    {giftSummary.invalidGroupSizeRows > 0 &&
                      "ממוצע לאדם אינו זמין כי חסר גודל קבוצה תקין."}
                  </p>
                )}
                {!giftLedger && !giftDetailsLoading && (
                  <div
                    role="alert"
                    className="mt-3 flex flex-wrap items-center gap-2 text-sm text-destructive"
                  >
                    אי אפשר לאמת את הפילוח מול פירוט המתנות.
                    <button
                      type="button"
                      className="min-h-11 underline"
                      onClick={() => void Promise.all([reloadGuests(), guestGifts.refresh()])}
                    >
                      רעננו את המתנות
                    </button>
                  </div>
                )}
                {giftSummary.giftedGroups === 0 && (
                  <p className="mt-3 text-sm text-muted-foreground">
                    טרם נרשמו מתנות חיוביות לקבוצות ההזמנה.
                  </p>
                )}
                {giftSummary.giftedGroups > 0 && (
                  <div className="mt-4 grid gap-4 border-t border-border pt-3 text-sm sm:grid-cols-2">
                    <div>
                      <h3 className="mb-1 font-semibold">לפי צד</h3>
                      {giftSummary.bySide.map((item) => (
                        <div key={item.label} className="flex justify-between gap-2 py-0.5">
                          <span>
                            {item.label} · {item.groups} קבוצות
                          </span>
                          <span className="tabular-nums">{formatGiftAmount(item.total)}</span>
                        </div>
                      ))}
                    </div>
                    <div>
                      <h3 className="mb-1 font-semibold">לפי אמצעי תשלום</h3>
                      {giftDetailsLoading && <p role="status">טוענים את הפילוח…</p>}
                      {giftLedger?.summary.byPaymentMethod.map((item) => (
                        <div key={item.label} className="flex justify-between gap-2 py-0.5">
                          <span>
                            {item.label} ·{" "}
                            {item.groups === 1 ? "קבוצה אחת" : `${item.groups} קבוצות`}
                          </span>
                          <span className="tabular-nums">{formatGiftAmount(item.total)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}
            {canViewGifts && (
              <GuestGiftDetails
                key={`gift-details:${eventId}`}
                eventId={eventId}
                guests={allGuests}
                membersByGuest={guestMembers.membersByGuest}
                readOnly={giftsReadOnly || !!guestsError}
                gifts={guestGifts}
                ledger={giftLedger}
                onChanged={reloadGuests}
              />
            )}

            {guestEventId && (
              <GuestCategoryManager
                key={`categories:${guestEventId}`}
                state={guestCategories}
                canManage={canManageCategories}
                assignedCounts={categoryCounts}
                onGuestLabelsChanged={reloadGuests}
              />
            )}

            <div className="flex flex-wrap items-center gap-2">
              {!forceReadOnly && canEditGuests && (
                <>
                  <button
                    onClick={() =>
                      effectiveReadOnly ? openBlocked(expiredReason) : setShowAdd(true)
                    }
                    disabled={!!guestsError}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-rose px-4 text-sm font-medium text-white hover:bg-rose/90 disabled:opacity-50"
                  >
                    <UserPlus size={16} /> הוסף אורח
                  </button>
                  <button
                    onClick={() =>
                      effectiveReadOnly ? openBlocked(expiredReason) : setShowImport(true)
                    }
                    disabled={!!guestsError}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-border bg-card px-4 text-sm hover:bg-secondary disabled:opacity-50"
                  >
                    <Upload size={16} /> ייבוא רשימה
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      effectiveReadOnly ? openBlocked(expiredReason) : setShowContacts(true)
                    }
                    disabled={!!guestsError}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-border bg-card px-4 text-sm hover:bg-secondary disabled:opacity-50"
                  >
                    <ContactRound size={16} /> ייבוא אנשי קשר מהטלפון
                  </button>
                </>
              )}
              {!guestsError && (
                <div className="ms-auto">
                  {guestMembers.error ? (
                    <div
                      role="alert"
                      className="flex flex-wrap items-center gap-2 text-sm text-destructive"
                    >
                      <span>הייצוא אינו זמין עד לטעינה חוזרת של הפירוט האישי.</span>
                      <button
                        type="button"
                        onClick={() => void guestMembers.refresh()}
                        className="rounded-full bg-card px-3 py-1 text-xs font-semibold text-foreground ring-1 ring-border hover:bg-secondary"
                      >
                        נסה שוב
                      </button>
                    </div>
                  ) : !memberDataReady ? (
                    <span role="status" className="text-sm text-muted-foreground">
                      טוענים פירוט אישי לפני ייצוא...
                    </span>
                  ) : canViewGifts && giftDetailsLoading ? (
                    <span role="status" className="text-sm text-muted-foreground">
                      בודקים את פירוט המתנות לפני ייצוא…
                    </span>
                  ) : (
                    <>
                      <ExportMenu
                        guests={allGuests}
                        printableCount={printable?.length ?? 0}
                        membersByGuest={guestMembers.membersByGuest}
                        giftMethods={giftMethods}
                        canViewAttendance={canViewAttendance}
                      />
                      {canViewGifts && !giftMethods && (
                        <p role="status" className="mt-1 text-xs text-muted-foreground">
                          פירוט המתנות לא אומת. הייצוא וההדפסה זמינים ללא מתנות.
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="חיפוש לפי שם, טלפון או פרטי קבוצה..."
                className="min-h-10 w-full rounded-xl border border-border bg-card px-3 text-sm sm:w-64"
              />
              <div className="flex flex-wrap gap-1.5">
                {visibleFilters.map((f) => (
                  <button
                    key={f.key}
                    onClick={() => setFilter(f.key)}
                    className={`min-h-9 rounded-full px-3 text-xs ring-1 ${
                      filter === f.key
                        ? "bg-gold/20 text-foreground ring-gold"
                        : "bg-card text-muted-foreground ring-border hover:bg-secondary"
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {receptionConflicts.size > 0 && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-card p-3 text-sm"
              >
                <span>
                  {Array.from(receptionConflicts.values()).some(
                    ({ reason }) => reason === "unconfirmed",
                  )
                    ? "לא התקבל אישור לשינוי באחת הקבוצות. ייתכן שהשינוי כבר נשמר."
                    : "פרטי הקבוצה עודכנו בעמדה אחרת."}{" "}
                  רעננו ובדקו את הנתונים לפני תיקון.
                </span>
                <button
                  type="button"
                  disabled={refreshingGuests}
                  onClick={() => {
                    void refreshReceptionGuests();
                    if (canViewGifts) void guestGifts.refresh();
                  }}
                  className="min-h-11 rounded-xl border border-border px-3 font-medium disabled:opacity-50"
                >
                  רענון רשימת המוזמנים
                </button>
              </div>
            )}
            <GuestTable
              guests={guests}
              giftMethods={giftMethods}
              detailedGiftGuestIds={detailedGiftGuestIds}
              receptionConflicts={receptionConflicts}
              membersByGuest={memberDataReady ? guestMembers.membersByGuest : {}}
              onUpdate={handleUpdateGuest}
              onDelete={handleDeleteGuest}
              onOpenDetails={(guest) => setSelectedGuestId(guest.id)}
              readOnly={guestListReadOnly}
              attendanceLocked={attendanceLocked}
              onAttendanceBlocked={() => openBlocked("attendance")}
              canViewGifts={canViewGifts}
              canEditGifts={canEditGifts}
              canViewAttendance={canViewAttendance}
            />
          </div>
        )}
      </main>

      {showAdd && guestEventId && (
        <AddGuestModal
          key={guestEventId}
          onClose={() => setShowAdd(false)}
          onAdd={addGuest}
          readOnly={effectiveReadOnly}
          listUnavailable={!!guestsError}
          guests={allGuests}
          onRefresh={() => reloadGuests()}
          categories={guestCategories.categories}
          categoriesAvailable={
            categoriesAvailable && !guestCategories.readFailed && !guestCategories.refreshing
          }
        />
      )}
      <ImportGuestModal
        key={`import:${guestEventId ?? "no-event"}`}
        open={showImport}
        onClose={() => setShowImport(false)}
        onImport={handleImportGuests}
      />
      {showContacts && (
        <ContactImportDialog
          leaveGuard={contactLeaveGuard}
          key={`contacts:${userId}:${workspace.activeEventId ?? eventId}`}
          scopeId={workspace.activeEventId ?? eventId}
          canPrepareCampaign={canRetainCampaign && subscription.canEdit}
          onRetrySubscription={
            canRetainCampaign && subscription.error ? subscription.refresh : undefined
          }
          weddingDate={workspace.activeWorkspace?.wedding_date ?? null}
          existingGuests={allGuests}
          readOnly={effectiveReadOnly}
          listUnavailable={!!guestsError}
          categories={guestCategories.categories}
          categoriesAvailable={categoriesAvailable && !guestCategories.readFailed}
          categoryReadFailed={guestCategories.readFailed}
          reloadCategories={guestCategories.refresh}
          canManageCategories={canManageCategories}
          onCreateCategory={guestCategories.create}
          reloadGuests={reloadGuests}
          onClose={() => setShowContacts(false)}
        />
      )}
      <GuestDetailsDialog
        key={selectedGuest?.id}
        canViewAttendance={canViewAttendance}
        canViewGifts={canViewGifts}
        categories={guestCategories.categories}
        categoriesAvailable={categoriesAvailable}
        open={!!selectedGuest}
        guest={selectedGuest}
        members={
          memberDataReady && selectedGuest
            ? (guestMembers.membersByGuest[selectedGuest.id] ?? [])
            : []
        }
        loadingMembers={!memberDataReady && !guestMembers.error}
        membersError={guestMembers.error}
        onRetryMembers={() => void guestMembers.refresh()}
        readOnly={guestListReadOnly || !memberDataReady}
        onClose={() => setSelectedGuestId(null)}
        onUpdateGuest={handleUpdateGuest}
        onAddMember={async (guestId, values, id) => {
          if (blockStaleGuestList()) return false;
          if (blockIncompleteMembers()) return false;
          if (effectiveReadOnly) {
            openBlocked(subscription.isExpired ? expiredReason : "generic");
            return false;
          }
          return await guestMembers.addMember(guestId, values, id);
        }}
        onUpdateMember={async (member, updates) => {
          if (blockStaleGuestList()) return false;
          if (blockIncompleteMembers()) return false;
          if (effectiveReadOnly) {
            openBlocked(subscription.isExpired ? expiredReason : "generic");
            return false;
          }
          return await guestMembers.updateMember(member, updates);
        }}
        onDeleteMember={async (member) => {
          if (blockStaleGuestList()) return false;
          if (blockIncompleteMembers()) return false;
          if (effectiveReadOnly) {
            openBlocked(subscription.isExpired ? expiredReason : "generic");
            return false;
          }
          const deleted = await guestMembers.deleteMember(member);
          if (deleted && canViewGifts) void guestGifts.refresh();
          return deleted;
        }}
      />
      <UpgradeDialog
        open={!!upgradeReason}
        reason={upgradeReason ?? "generic"}
        onClose={() => setUpgradeReason(null)}
      />
    </div>
  );
}
