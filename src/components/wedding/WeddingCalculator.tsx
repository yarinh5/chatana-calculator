import { Activity, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import {
  Plus,
  Pencil,
  Trash2,
  Check,
  X,
  RefreshCw,
  Printer,
  Save,
  ChevronLeft,
  Sparkles,
  Users,
  Wallet,
  Banknote,
  Mail,
  TrendingUp,
  TrendingDown,
  Loader2,
  CalendarClock,
  AlertTriangle,
  Lock,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { CATEGORIES, formatILS, type CategoryKey } from "@/lib/wedding-data";
import { useMarketCatalog } from "@/hooks/useMarketCatalog";
import { reviewCatalogDates, type PriceCatalog } from "@/lib/market-catalog";
import {
  editableQuantity,
  guestPriced,
  MARKET_UNIT_LABELS,
  marketImportRows,
  prepareMarketImport,
  type MarketExpense,
  type MarketImportRow,
} from "@/lib/market-import";
import { cn } from "@/lib/utils";
import type { usePlanningGuests } from "@/hooks/usePlanningAudience";
import type { useDashboardGifts } from "@/hooks/useDashboardOverview";
import { useGuestSettings, type GuestSettings } from "@/hooks/useGuestSettings";
import { useExpensePayments } from "@/hooks/useExpensePayments";
import { useSyncPaymentNotices } from "@/hooks/usePaymentNoticeSource";
import { useFinancialPlans } from "@/hooks/useFinancialPlans";
import { useVendors } from "@/hooks/useVendors";
import { FinancialPlanPreview } from "@/components/wedding/FinancialPlanPreview";
import { PaymentTimeline } from "@/components/wedding/PaymentTimeline";
import type { SubscriptionState } from "@/hooks/useSubscription";
import type { AdvisorDashboard } from "@/lib/advisor-analysis";
import { breakEvenGiftFromAgorot } from "@/lib/scenario-domain";
import {
  ExpensePaymentDialog,
  ProgressBar,
  StatusBadge,
} from "@/components/wedding/ExpensePaymentDialog";
import { UpgradeDialog } from "@/components/subscription/UpgradeDialog";
import {
  computeFinance,
  daysBetween,
  formatDate,
  type ExpenseFinance,
  type Payment,
} from "@/lib/payments";
import { PLAN_CONFIG, upgradeReasonFromError, type UpgradeReason } from "@/lib/subscription";
import { getEffectivePrice } from "@/lib/expense-pricing";
import {
  expenseInputPrice,
  expenseAttempt,
  expenseReceipt,
  sameExpenseSelection,
  type ExpenseAttempt,
} from "@/lib/expense-entry";
import { buildPaymentTimeline, sumOpenDueWithinDays } from "@/lib/payment-timeline";
import { loadCompleteFinanceRows, orderExpenseRows } from "@/lib/finance-pagination";
import { resolveGuestCountSource } from "@/lib/guest-count-source";
import { useGuestPreference } from "@/hooks/useGuestPreference";
import { attendanceRatio, forecastAttendees } from "@/lib/attendance-forecast";
import type { VendorRow } from "@/lib/vendors";

type Expense = {
  id: string;
  updatedAt: string;
  name: string;
  price: number;
  category: string;
  /** אם מוגדר — המחיר הוא לאורח/למנה ומוכפל במספר האורחים לחישוב */
  mealPrice?: number;
  requiresDeposit: boolean;
  depositPercent: number;
  depositDate: string | null;
  balanceDate: string | null;
  vendorId: string | null;
};

const EMPTY_EXPENSES: Expense[] = [];
const DEFAULT_GUESTS: GuestSettings = {
  total_invited: 250,
  attendance_rate: 80,
  reserve: 20,
  avg_envelope_price: 600,
};

const MEAL_KEYWORDS = /אולם|אוכל|מנה|מנת/;
export const isMealName = (name: string) => MEAL_KEYWORDS.test(name);
function displayExpenseCategory(category: string) {
  return Object.hasOwn(CATEGORIES, category)
    ? CATEGORIES[category as CategoryKey]
    : { label: category.trim() || "קטגוריה לא מוכרת", emoji: "📋", tint: "bg-cat-misc" };
}

type NewExpense = Pick<Expense, "name" | "price" | "category" | "mealPrice">;

type ExpenseRowDB = {
  id: string;
  updated_at: string;
  name: string;
  price: number | string | null;
  category: string;
  meal_price: number | string | null;
  requires_deposit?: boolean | null;
  deposit_percent?: number | null;
  deposit_date?: string | null;
  balance_date?: string | null;
  vendor_id?: string | null;
};

type LoadedExpenseRowDB = ExpenseRowDB & { event_id: string; position: number; created_at: string };
type ExpenseSource = "manual" | "market";

type ExpenseDeletion = {
  context: LifecycleContext;
  reset: boolean;
  expenses: {
    id: string;
    updated_at: string;
    target_version: number | null;
    target_updated_at: string | null;
  }[];
  payments: { id: string; expense_id: string; updated_at: string }[];
};

type LifecycleContext = {
  eventId: string;
  version: number;
};

function rowToExpense(r: ExpenseRowDB): Expense {
  return {
    id: r.id,
    updatedAt: r.updated_at,
    name: r.name,
    price: Number(r.price ?? 0),
    category: r.category,
    mealPrice: r.meal_price != null ? Number(r.meal_price) : undefined,
    requiresDeposit: !!r.requires_deposit,
    depositPercent: r.deposit_percent ?? 30,
    depositDate: r.deposit_date ?? null,
    balanceDate: r.balance_date ?? null,
    vendorId: r.vendor_id ?? null,
  };
}

const EXPENSE_FIELDS =
  "id,event_id,updated_at,name,price,category,meal_price,requires_deposit,deposit_percent,deposit_date,balance_date,vendor_id";

async function loadEventExpenses(
  eventId: string,
  signal?: AbortSignal,
): Promise<LoadedExpenseRowDB[]> {
  const rows = await loadCompleteFinanceRows<LoadedExpenseRowDB>((from, to) => {
    const page = supabase
      .from("expenses")
      .select(`${EXPENSE_FIELDS},position,created_at`, { count: "exact" })
      .eq("event_id", eventId)
      .order("id", { ascending: true })
      .range(from, to);
    return signal ? page.abortSignal(signal) : page;
  });
  return orderExpenseRows(rows);
}

function useMountedRef() {
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

type Props = {
  eventId: string;
  today: string;
  guestCounts: ReturnType<typeof usePlanningGuests>["counts"];
  giftSummary: Pick<ReturnType<typeof useDashboardGifts>, "data" | "error">;
  paymentNoticeTarget?: {
    expenseId: string;
    requestKey: string;
    forecastPending: boolean;
    forecastCount?: number;
  } | null;
  onClearPaymentNoticeTarget?: () => void;
  readOnly?: boolean;
  permissions?: {
    canViewBudget?: boolean;
    canEditBudget?: boolean;
    canViewExpenses?: boolean;
    canEditExpenses?: boolean;
    canViewPayments?: boolean;
    canEditPayments?: boolean;
    canViewVendors?: boolean;
    canEditVendors?: boolean;
    canViewGifts?: boolean;
    canViewGuests?: boolean;
  };
  topBar?: ReactNode;
  banner?: ReactNode;
  title?: string;
  subtitle?: string;
  subscription?: SubscriptionState;
  advisor?: AdvisorDashboard;
};

export function WeddingCalculator({
  eventId,
  today,
  guestCounts,
  giftSummary,
  paymentNoticeTarget,
  onClearPaymentNoticeTarget,
  readOnly = false,
  permissions,
  topBar,
  banner,
  title,
  subtitle,
  subscription,
  advisor,
}: Props) {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [showMarket, setShowMarket] = useState(false);
  const [deletion, setDeletion] = useState<ExpenseDeletion | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [expensesRetryKey, setExpensesRetryKey] = useState(0);
  const [guestSyncRetrying, setGuestSyncRetrying] = useState(false);
  const deleting = useRef<LifecycleContext | null>(null);
  const [pendingExpenses, setPendingExpenses] = useState<
    Partial<Record<ExpenseSource, ExpenseAttempt>>
  >({});
  const creating = useRef<Partial<Record<ExpenseSource, LifecycleContext>>>({});
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);
  const lifecycleRef = useRef({ eventId, mounted: true, version: 0 });
  if (lifecycleRef.current.eventId !== eventId) {
    lifecycleRef.current = {
      eventId,
      mounted: true,
      version: lifecycleRef.current.version + 1,
    };
  }
  const subscriptionBlocked = !!subscription && (subscription.loading || !!subscription.error);
  const canViewBudget = permissions?.canViewBudget ?? true;
  const canEditBudget = permissions?.canEditBudget ?? true;
  const canViewExpenses = permissions?.canViewExpenses ?? true;
  const canEditExpenses = permissions?.canEditExpenses ?? true;
  const canViewPayments = permissions?.canViewPayments ?? true;
  const canEditPayments = permissions?.canEditPayments ?? true;
  const canViewVendors = permissions?.canViewVendors ?? true;
  const canEditVendors = permissions?.canEditVendors ?? true;
  const canViewGifts = permissions?.canViewGifts ?? true;
  const canViewGuests = permissions?.canViewGuests ?? true;
  const expensesKey = [
    "calculator-expenses",
    user?.id,
    eventId,
    canViewExpenses,
    expensesRetryKey,
  ] as const;
  const expenseQuery = useQuery({
    queryKey: expensesKey,
    enabled: canViewExpenses && !!user?.id,
    queryFn: async ({ signal }) => (await loadEventExpenses(eventId, signal)).map(rowToExpense),
    refetchInterval: 60_000,
    retry: false,
    gcTime: 0,
  });
  const expenses = expenseQuery.data ?? EMPTY_EXPENSES;
  const expensesLoading = canViewExpenses && expenseQuery.isPending;
  const expensesLoadError = canViewExpenses && expenseQuery.isLoadingError;
  const expensesDataEventId = !canViewExpenses || expenseQuery.data ? eventId : null;

  function setExpenses(update: (current: Expense[]) => Expense[]) {
    const filter = { queryKey: expensesKey, exact: true };
    // An in-flight read may predate this commit. If a newer snapshot already
    // arrived, read back the current list instead of overwriting it.
    const overlapping = queryClient.isFetching(filter) > 0;
    if (overlapping) void queryClient.cancelQueries(filter);
    const changed = queryClient.getQueryData(expensesKey) !== expenses;
    if (!changed) queryClient.setQueryData(expensesKey, update(expenses));
    if (overlapping || changed || expenseQuery.isRefetchError)
      void queryClient.invalidateQueries(filter);
  }
  const expiredReason: UpgradeReason =
    subscription?.status === "premium_expired" ? "premium_expired" : "trial_expired";
  const effectiveReadOnly =
    readOnly || subscriptionBlocked || (subscription ? !subscription.canEdit : false);
  const guestSettings = useGuestSettings(
    eventId,
    canViewBudget,
    canEditBudget && !effectiveReadOnly,
  );
  const loading = expensesLoading || guestSettings.loading;
  const coreLoadError = expensesLoadError || guestSettings.error;
  const guests = guestSettings.settings ?? DEFAULT_GUESTS;
  const hasGuestSettings = !!guestSettings.settings;
  const canOpenPayments =
    canViewExpenses &&
    canViewPayments &&
    (subscription
      ? !subscriptionBlocked &&
        !!subscription.subscription &&
        (subscription.canUsePayments || subscription.isExpired)
      : readOnly);
  const canManagePayments = canOpenPayments && canEditPayments && !effectiveReadOnly;
  const canManageExpenses = canEditExpenses && !effectiveReadOnly;
  // Scope drafts to actual write access. A transient subscription read error
  // disables writes without turning a pending edit into a new editing session.
  const expenseAccess = readOnly || !canEditExpenses || subscription?.isExpired ? "view" : "edit";
  const canConfirmDeletion = canManageExpenses && (!deletion?.payments.length || canManagePayments);
  const canEditVendorLink =
    canViewVendors && canEditVendors && canEditExpenses && !effectiveReadOnly;
  const canAddExpense =
    canEditExpenses && !effectiveReadOnly && (subscription ? subscription.canAddExpense : true);
  const reviewAtLimit = subscription?.isTrialActive && !effectiveReadOnly && !canAddExpense;
  const reviewManual = !!reviewAtLimit && pendingExpenses.manual?.[0].event_id === eventId;
  const reviewMarket =
    reviewAtLimit && pendingExpenses.market?.[0].event_id === eventId
      ? pendingExpenses.market
      : undefined;
  const vendors = useVendors(eventId, {
    canView: canViewVendors,
    canEdit: canEditVendors && !effectiveReadOnly,
  });

  useEffect(() => {
    lifecycleRef.current.mounted = true;
    return () => {
      lifecycleRef.current.mounted = false;
      lifecycleRef.current.version += 1;
    };
  }, []);

  const createLifecycleContext = (): LifecycleContext => ({
    eventId,
    version: lifecycleRef.current.version,
  });
  const isLifecycleActive = (context: LifecycleContext) =>
    lifecycleRef.current.mounted &&
    lifecycleRef.current.eventId === context.eventId &&
    lifecycleRef.current.version === context.version;

  const refreshSubscription = async (context: LifecycleContext, warning: string) => {
    try {
      await subscription?.refresh();
    } catch {
      if (isLifecycleActive(context)) toast.warning(warning);
    }
    return isLifecycleActive(context);
  };
  const refreshBudgetHealth = (targetEventId: string) => {
    void queryClient
      .invalidateQueries({ queryKey: ["budget-health-source", targetEventId] })
      .catch(() => undefined);
  };

  // Budget and overview must use the same snapshots after a refresh or a denied read.
  const {
    isPending: guestListLoading,
    error: guestListError,
    refetch: reloadGuestList,
  } = guestCounts;
  const listInvited = guestCounts.data?.invited ?? 0;
  const recordedGiftTotal =
    canViewGuests && canViewGifts && !giftSummary.error ? (giftSummary.data?.total ?? null) : null;
  const hasGuestList = canViewGuests && !guestListLoading && !guestListError && listInvited > 0;
  const [linkList, setLinkList] = useGuestPreference(
    "wb-link-guests",
    user?.id ?? null,
    readOnly ? null : eventId,
  );
  const guestCountSource = resolveGuestCountSource({
    preferList: linkList,
    canViewList: canViewGuests,
    listLoading: guestListLoading,
    listError: !!guestListError,
    listInvited,
    manualInvited: guests.total_invited,
  });
  const guestCountUnavailable = guestCountSource.invited === null;
  const linked = guestCountSource.status === "linked";

  // Unavailable source values are never rendered or used for a write; the screen is gated below.
  const effInvited = guestCountSource.invited ?? 0;
  const effAttendance = guests.attendance_rate;
  const effAvgEnvelope = guests.avg_envelope_price;

  const expectedGuests = forecastAttendees(effInvited, attendanceRatio(effAttendance));
  const totalGuestsForCost = expectedGuests + guests.reserve;
  const totalExpenses = useMemo(
    () => expenses.reduce((s, e) => s + getEffectivePrice(e, totalGuestsForCost), 0),
    [expenses, totalGuestsForCost],
  );
  const costPerGuest = expectedGuests > 0 ? totalExpenses / expectedGuests : 0;
  const envelopeCoverPerGuest = breakEvenGiftFromAgorot(
    Math.round(totalExpenses * 100),
    expectedGuests,
  );
  const expectedIncome = effAvgEnvelope * expectedGuests;
  const profit = (Math.round(expectedIncome * 100) - Math.round(totalExpenses * 100)) / 100;

  /* ===== ניהול תשלומים ===== */
  const {
    payments,
    byExpense,
    loading: paymentsLoading,
    refreshing: paymentsRefreshing,
    error: paymentsError,
    hasLoaded: paymentsLoaded,
    reload: reloadPayments,
    addPayment,
    updatePayment,
    deletePayment,
  } = useExpensePayments(canOpenPayments ? eventId : null);
  useSyncPaymentNotices(
    canOpenPayments ? eventId : null,
    user?.id ?? null,
    expensesDataEventId === eventId ? expenses : null,
    paymentsLoaded ? payments : null,
  );
  const plans = useFinancialPlans(
    eventId,
    readOnly || !canEditBudget || subscription?.isExpired
      ? "view"
      : effectiveReadOnly
        ? "paused"
        : "edit",
    canViewBudget && canViewExpenses && expensesDataEventId === eventId && !expensesLoadError,
  );
  // Keep the shared forecast scoped to this dialog. Never switch the user's calculator mode.
  const [openPayment, setOpenPayment] = useState<{ id: string; forecastCount?: number } | null>(
    null,
  );
  const [paymentNoticeUnavailable, setPaymentNoticeUnavailable] = useState(false);
  const handledPaymentNoticeRef = useRef<string | null>(null);

  useEffect(() => {
    if (!canConfirmDeletion) setDeletion(null);
    if (expenseAccess === "view") setShowMarket(false);
    if (!canViewExpenses || !canViewPayments || subscription?.isTrialActive) setOpenPayment(null);
    else if (openPayment?.forecastCount != null && (!canViewGuests || !canViewBudget))
      setOpenPayment(null);
  }, [
    canConfirmDeletion,
    canViewGuests,
    canViewBudget,
    openPayment?.forecastCount,
    expenseAccess,
    canViewExpenses,
    canViewPayments,
    subscription?.isTrialActive,
  ]);

  useEffect(() => {
    setShowMarket(false);
    setPendingExpenses({});
    setDeletion(null);
    setDeleteBusy(false);
    setUpgradeReason(null);
    setOpenPayment(null);
    setPaymentNoticeUnavailable(false);
    setGuestSyncRetrying(false);
    handledPaymentNoticeRef.current = null;
  }, [eventId]);

  useEffect(() => {
    if (!paymentNoticeTarget || handledPaymentNoticeRef.current === paymentNoticeTarget.requestKey)
      return;
    if (
      loading ||
      subscriptionBlocked ||
      guestCountUnavailable ||
      expensesDataEventId !== eventId
    ) {
      if (!expensesLoadError) return;
    }
    if (canOpenPayments && (paymentsLoading || (!paymentsLoaded && !paymentsError))) return;
    const target = expenses.find((expense) => expense.id === paymentNoticeTarget.expenseId);
    const needsForecast = canOpenPayments && target?.mealPrice != null;
    if (needsForecast && paymentNoticeTarget.forecastPending) return;
    handledPaymentNoticeRef.current = paymentNoticeTarget.requestKey;
    if (
      !canViewExpenses ||
      !canViewPayments ||
      expensesLoadError ||
      (canOpenPayments && !paymentsLoaded) ||
      !target ||
      (needsForecast &&
        (!canViewGuests || !canViewBudget || paymentNoticeTarget.forecastCount == null))
    ) {
      setPaymentNoticeUnavailable(true);
    } else if (!canOpenPayments) {
      setUpgradeReason(subscription?.isExpired ? expiredReason : "payments");
    } else {
      setPaymentNoticeUnavailable(false);
      setOpenPayment({
        id: target.id,
        forecastCount: needsForecast ? paymentNoticeTarget.forecastCount : undefined,
      });
    }
    onClearPaymentNoticeTarget?.();
  }, [
    canOpenPayments,
    canViewGuests,
    canViewBudget,
    canViewExpenses,
    canViewPayments,
    eventId,
    expenses,
    expensesDataEventId,
    expensesLoadError,
    expiredReason,
    guestCountUnavailable,
    loading,
    onClearPaymentNoticeTarget,
    paymentNoticeTarget,
    paymentsError,
    paymentsLoaded,
    paymentsLoading,
    subscription?.isExpired,
    subscriptionBlocked,
  ]);

  const financeById = useMemo(() => {
    const map = new Map<string, ExpenseFinance>();
    if (!canOpenPayments || !paymentsLoaded) return map;
    for (const e of expenses) {
      map.set(
        e.id,
        computeFinance(
          getEffectivePrice(e, totalGuestsForCost),
          byExpense.get(e.id) ?? [],
          {
            requiresDeposit: e.requiresDeposit,
            depositPercent: e.depositPercent,
            depositDate: e.depositDate,
            balanceDate: e.balanceDate,
          },
          today,
        ),
      );
    }
    return map;
  }, [expenses, byExpense, totalGuestsForCost, canOpenPayments, paymentsLoaded, today]);

  const paymentKpis = useMemo(() => {
    let paid = 0;
    let remaining = 0;
    let overdueCount = 0;
    let overdueAmount = 0;
    for (const e of expenses) {
      const f = financeById.get(e.id);
      if (!f) continue;
      paid += f.totalPaid;
      remaining += f.remaining;
      if (f.status === "באיחור") {
        overdueCount += 1;
        overdueAmount += f.overdueAmount || f.remaining;
      }
    }
    return { paid, remaining, overdueCount, overdueAmount };
  }, [expenses, financeById]);

  const paymentTimeline = useMemo(() => {
    if (
      !canOpenPayments ||
      !paymentsLoaded ||
      paymentsError ||
      loading ||
      expensesLoadError ||
      expensesDataEventId !== eventId
    )
      return { timeline: null, error: false };
    try {
      return {
        timeline: buildPaymentTimeline(
          expenses.map((expense) => {
            const finance = financeById.get(expense.id);
            if (!finance) throw new Error(`Missing payment finance for ${expense.id}`);
            return {
              id: expense.id,
              finance,
              depositDate: expense.depositDate,
              balanceDate: expense.balanceDate,
            };
          }),
          payments,
          today,
        ),
        error: false,
      };
    } catch {
      return { timeline: null, error: true };
    }
  }, [
    canOpenPayments,
    eventId,
    expenses,
    expensesDataEventId,
    expensesLoadError,
    financeById,
    loading,
    payments,
    paymentsError,
    paymentsLoaded,
    today,
  ]);
  const next30Due = useMemo(
    () =>
      paymentTimeline.timeline
        ? sumOpenDueWithinDays(paymentTimeline.timeline.dueItems, today)
        : null,
    [paymentTimeline.timeline, today],
  );
  const expenseNames = useMemo(
    () => new Map(expenses.map((expense) => [expense.id, expense.name])),
    [expenses],
  );
  const upcomingPayments = useMemo(() => {
    if (!paymentTimeline.timeline) return [];
    return paymentTimeline.timeline.dueItems
      .filter((item) => daysBetween(today, item.dueDate) >= 0)
      .slice(0, 5)
      .map((item) => ({
        id: item.expenseId,
        part: item.part,
        name: expenseNames.get(item.expenseId) ?? "הוצאה",
        amount: item.amount,
        date: item.dueDate,
      }));
  }, [expenseNames, paymentTimeline.timeline, today]);

  const openExpense =
    canOpenPayments &&
    paymentsLoaded &&
    openPayment &&
    (openPayment.forecastCount == null || (canViewGuests && canViewBudget))
      ? (expenses.find((e) => e.id === openPayment.id) ?? null)
      : null;
  const noticeMeals = openExpense?.mealPrice != null ? openPayment?.forecastCount : undefined;

  function openCommercialBlock(reason?: UpgradeReason) {
    setUpgradeReason(reason ?? (subscription?.isExpired ? expiredReason : "generic"));
  }

  function mapMutationError(message: string) {
    const reason = upgradeReasonFromError(message);
    if (reason) {
      openCommercialBlock(reason);
      return true;
    }
    if (message.includes("permission denied") || message.includes("row-level security")) {
      toast.error("אין הרשאה לבצע את הפעולה");
      return true;
    }
    toast.error(message || "הפעולה נכשלה");
    return true;
  }

  function ensureEditable(reason: UpgradeReason = "generic") {
    if (coreLoadError || expensesDataEventId !== eventId) {
      toast.error("לא ניתן לערוך לפני טעינת כל נתוני התקציב. נסו שוב.");
      return false;
    }
    if (guestCountUnavailable) {
      toast.error("מקור המוזמנים לחישוב אינו זמין. נסו לטעון שוב או בחרו חישוב ידני.");
      return false;
    }
    if (readOnly) {
      toast.error("מצב צפייה בלבד");
      return false;
    }
    if (reason === "payments" && (!canViewPayments || !canEditPayments)) {
      toast.error("אין הרשאה לניהול תשלומים");
      return false;
    }
    if (reason === "expense_limit" && !canEditExpenses) {
      toast.error("אין הרשאה לעריכת הוצאות");
      return false;
    }
    if (reason === "generic" && !canEditBudget) {
      toast.error("אין הרשאה לעריכת התקציב");
      return false;
    }
    if (subscription?.loading) {
      toast.error("בודקים את מצב המנוי, נסו שוב בעוד רגע");
      return false;
    }
    if (subscription?.error) {
      toast.error("לא הצלחנו לטעון את מצב המנוי");
      return false;
    }
    if (subscription?.isExpired || (subscription && !subscription.canEdit)) {
      openCommercialBlock(expiredReason);
      return false;
    }
    if (reason === "expense_limit" && !canAddExpense) {
      openCommercialBlock("expense_limit");
      return false;
    }
    if (reason === "payments" && !canManagePayments) {
      openCommercialBlock("payments");
      return false;
    }
    return true;
  }

  async function retryGuestList() {
    if (guestSyncRetrying) return;
    const context = createLifecycleContext();
    setGuestSyncRetrying(true);
    try {
      await reloadGuestList();
    } finally {
      if (isLifecycleActive(context)) setGuestSyncRetrying(false);
    }
  }

  const setGuestsTracked = (changes: Partial<GuestSettings>) => {
    if (ensureEditable()) guestSettings.edit(changes);
  };

  function addExpense(e: NewExpense) {
    return createExpenses("manual", [
      { name: e.name, category: e.category, price: e.price, meal_price: e.mealPrice ?? null },
    ]);
  }

  async function createExpenses(
    source: ExpenseSource,
    items: Parameters<typeof expenseAttempt>[1],
  ): Promise<boolean> {
    const inFlight = creating.current[source];
    if (!items.length || (inFlight && isLifecycleActive(inFlight))) return false;
    const context = createLifecycleContext();
    const active = () => isLifecycleActive(context);
    creating.current[source] = context;
    try {
      const prior = pendingExpenses[source];
      const pending = prior?.[0]?.event_id === eventId ? prior : undefined;
      const same = !!pending && sameExpenseSelection(pending, items);

      async function confirm(batch: ExpenseAttempt, received: ExpenseRowDB[], sameDraft: boolean) {
        setPendingExpenses((current) => ({ ...current, [source]: undefined }));
        setExpenses((current) => {
          const ids = new Set(current.map((row) => row.id));
          return [...current, ...received.filter((row) => !ids.has(row.id)).map(rowToExpense)];
        });
        refreshBudgetHealth(eventId);
        if (
          !(await refreshSubscription(
            context,
            "ההוצאות נשמרו, אבל רענון מצב המנוי נכשל. נסו לרענן ידנית.",
          ))
        )
          return false;
        if (!sameDraft) {
          toast.info("השמירה הקודמת אומתה. בדקו את ההוצאות לפני הוספת הבחירה החדשה.");
          return false;
        }
        if (source === "market")
          toast.success(batch.length === 1 ? "נוסף פריט אחד" : `נוספו ${batch.length} פריטים`);
        return true;
      }

      // No retry writes until the previous outcome is known, even when the
      // user changed their selection or a collaborator filled the last Trial slot.
      async function recover(batch: ExpenseAttempt, sameDraft: boolean) {
        const rows = await loadEventExpenses(eventId);
        if (!active()) return false;
        const receipt = expenseReceipt(batch, rows);
        if (receipt.state === "absent") return null;
        // The verification read also includes other editors' changes. A local
        // mutation that finished during this request takes precedence over it.
        setExpenses((current) => (current === expenses ? rows.map(rowToExpense) : current));
        if (receipt.state === "saved") return confirm(batch, receipt.rows, sameDraft);
        refreshBudgetHealth(eventId);
        await refreshSubscription(context, "לא הצלחנו לרענן את מצב המנוי.");
        if (active())
          toast.warning("חלק מההוצאות השתנו מאז השמירה. רעננו את הרשימה לפני הוספה נוספת.", {
            action: {
              label: "רענון התקציב",
              onClick: () => {
                if (!active()) return;
                setPendingExpenses((current) =>
                  current[source] === batch ? { ...current, [source]: undefined } : current,
                );
                setShowMarket(false);
                setExpensesRetryKey((value) => value + 1);
              },
            },
          });
        return false;
      }
      if (pending) {
        const recovered = await recover(pending, same);
        if (!active() || recovered !== null) return recovered === true && active();
      }
      if (!ensureEditable("expense_limit")) return false;
      if (
        subscription?.expenseLimit != null &&
        items.length > subscription.expenseLimit - subscription.currentExpenseCount
      ) {
        openCommercialBlock("expense_limit");
        return false;
      }

      const batch = same && pending ? pending : expenseAttempt(eventId, items, expenses.length);
      setPendingExpenses((current) => ({ ...current, [source]: batch }));
      const { data, error, status } = await supabase
        .from("expenses")
        .insert(batch)
        .select(EXPENSE_FIELDS);
      if (!active()) return false;
      if (!error && data?.length === batch.length) {
        const receipt = expenseReceipt(batch, data);
        if (receipt.state === "saved") return await confirm(batch, receipt.rows, true);
      }
      if (error && status >= 400 && status < 500 && status !== 408 && status !== 409 && !pending) {
        setPendingExpenses((current) => ({ ...current, [source]: undefined }));
        mapMutationError(error.message);
        return false;
      }
      const recovered = await recover(batch, true);
      if (!active() || recovered !== null) return recovered === true && active();
      if (error && status >= 400 && status < 500) mapMutationError(error.message);
      else toast.error("לא נמצאו ההוצאות לאחר השמירה. אפשר לנסות שוב.");
      return false;
    } catch {
      if (active())
        toast.error("לא הצלחנו לאמת את השמירה. בניסיון הבא נבדוק קודם אם ההוצאות כבר נשמרו.");
      return false;
    } finally {
      if (creating.current[source] === context) delete creating.current[source];
    }
  }

  async function updateExpense(id: string, patch: Partial<Expense>): Promise<boolean> {
    const touchesDeposit =
      patch.requiresDeposit !== undefined ||
      patch.depositPercent !== undefined ||
      patch.depositDate !== undefined ||
      patch.balanceDate !== undefined;
    const touchesVendor = patch.vendorId !== undefined;
    if (!canEditExpenses) {
      toast.error("אין לך הרשאה לערוך הוצאות באירוע הזה");
      return false;
    }
    if (touchesVendor && (!canViewVendors || !canEditVendors)) {
      toast.error("אין הרשאה לקישור ספקים להוצאות");
      return false;
    }
    if (!ensureEditable(touchesDeposit ? "payments" : "generic")) return false;
    const original = expenses.find((expense) => expense.id === id);
    if (!original?.updatedAt) return false;
    if (!Object.keys(patch).length) return true;
    const requestContext = createLifecycleContext();
    const requestEventId = eventId;
    const dbPatch: Record<string, unknown> = {};
    if (patch.name !== undefined) dbPatch.name = patch.name;
    if (patch.price !== undefined) dbPatch.price = patch.price;
    if (patch.category !== undefined) dbPatch.category = patch.category;
    if ("mealPrice" in patch) dbPatch.meal_price = patch.mealPrice ?? null;
    if (patch.requiresDeposit !== undefined) dbPatch.requires_deposit = patch.requiresDeposit;
    if (patch.depositPercent !== undefined) dbPatch.deposit_percent = patch.depositPercent;
    if (patch.depositDate !== undefined) dbPatch.deposit_date = patch.depositDate;
    if (patch.balanceDate !== undefined) dbPatch.balance_date = patch.balanceDate;
    if (patch.vendorId !== undefined) dbPatch.vendor_id = patch.vendorId;
    const save = (version: string) =>
      supabase
        .from("expenses")
        .update(dbPatch as never)
        .eq("id", id)
        .eq("event_id", requestEventId)
        .eq("updated_at", version)
        .select(EXPENSE_FIELDS)
        .maybeSingle();
    let result = await save(original.updatedAt);
    if (!isLifecycleActive(requestContext)) return false;
    // Retry a proven no-op once if the intervening edit concerned other fields.
    // Deposit settings form one unit, even when only one date changed.
    if (!result.data && !result.error) {
      const latest = await supabase
        .from("expenses")
        .select(EXPENSE_FIELDS)
        .eq("event_id", requestEventId)
        .eq("id", id)
        .maybeSingle();
      if (!isLifecycleActive(requestContext)) return false;
      if (latest.data && latest.data.updated_at !== original.updatedAt) {
        const current = rowToExpense(latest.data);
        const fields: (keyof Expense)[] = touchesDeposit
          ? ["requiresDeposit", "depositPercent", "depositDate", "balanceDate"]
          : (Object.keys(patch) as (keyof Expense)[]);
        if (fields.every((key) => current[key] === original[key]))
          result = await save(current.updatedAt);
      }
    }
    if (!isLifecycleActive(requestContext)) return false;
    const { data, error } = result;
    if (error || !data || data.id !== id || data.event_id !== requestEventId) {
      if (error) mapMutationError(error.message);
      else
        toast.error(
          "ההוצאה השתנתה או אינה זמינה. השינויים לא נשמרו. רעננו את התקציב ובדקו את הפרטים.",
        );
      return false;
    }
    setExpenses((cur) =>
      cur.map((expense) => (expense.id === id ? rowToExpense(data as ExpenseRowDB) : expense)),
    );
    refreshBudgetHealth(requestEventId);
    return true;
  }

  function askDelete(expense?: Expense) {
    if (!canEditExpenses || !ensureEditable()) return;
    const selected = expense ? [expense] : expenses;
    if (!selected.length) {
      toast.info("אין הוצאות לאיפוס");
      return;
    }
    if (plans.loading || plans.error || (canOpenPayments && (!paymentsLoaded || paymentsError))) {
      toast.error("כדי לאשר מחיקה צריך להשלים את טעינת היעדים והתשלומים.");
      return;
    }
    // Freeze the confirmation, including children. A live update must never
    // silently change what the user is about to delete.
    setDeletion({
      context: createLifecycleContext(),
      reset: !expense,
      expenses: selected.map(({ id, updatedAt }) => {
        const target = plans.plan.expenses.get(id);
        return {
          id,
          updated_at: updatedAt,
          target_version: target?.version ?? null,
          target_updated_at: target?.updatedAt ?? null,
        };
      }),
      payments: selected.flatMap(({ id }) =>
        (byExpense.get(id) ?? []).map((payment) => ({
          id: payment.id,
          expense_id: id,
          updated_at: payment.updatedAt,
        })),
      ),
    });
  }

  async function confirmDeletion() {
    if (
      !deletion ||
      !canConfirmDeletion ||
      !isLifecycleActive(deletion.context) ||
      (deleting.current && isLifecycleActive(deleting.current))
    )
      return;
    if (!canEditExpenses || !ensureEditable()) {
      setDeletion(null);
      return;
    }
    const { context, reset, expenses: selected, payments: linkedPayments } = deletion;
    deleting.current = context;
    setDeleteBusy(true);
    try {
      const { data, error } = await supabase.rpc("delete_workspace_expenses", {
        _event_id: context.eventId,
        _expenses: selected,
        _payments: linkedPayments,
      });
      if (!isLifecycleActive(context)) return;
      if (error || data !== selected.length) {
        if (error?.code === "PT409") {
          toast.error(
            "פרטי הוצאה, תשלום או יעד תכנון השתנו. לא נמחק דבר. בדקו את הנתונים המעודכנים.",
          );
        } else if (error?.code === "42501") {
          toast.error("אין הרשאה למחוק את ההוצאות וכל הנתונים המקושרים אליהן.");
        } else {
          toast.error("לא ניתן לאמת את המחיקה. טוענים מחדש את המצב השמור.");
        }
        setExpensesRetryKey((current) => current + 1);
        return;
      }
      if (reset) {
        setExpensesRetryKey((current) => current + 1);
        toast.success("ההוצאות שאישרתם נמחקו. הרשימה נטענת מחדש.");
      } else {
        setExpenses((current) => current.filter((item) => item.id !== selected[0].id));
      }
    } catch {
      if (!isLifecycleActive(context)) return;
      toast.error("לא ניתן לאמת את המחיקה. טוענים מחדש את המצב השמור.");
      setExpensesRetryKey((current) => current + 1);
    } finally {
      if (deleting.current === context) deleting.current = null;
      if (isLifecycleActive(context)) {
        setDeleteBusy(false);
        setDeletion(null);
        refreshBudgetHealth(context.eventId);
        if (canOpenPayments) void reloadPayments();
        void plans.refresh().catch(() => undefined);
        void refreshSubscription(context, "מצב המנוי לא התעדכן. נסו לרענן ידנית.");
      }
    }
  }

  function exportJSON() {
    // Keep the original export contract independent of database column names.
    const data = {
      expenses,
      guests: {
        totalInvited: guests.total_invited,
        attendanceRate: guests.attendance_rate,
        reserve: guests.reserve,
        avgEnvelopePrice: guests.avg_envelope_price,
      },
      exportedAt: new Date().toISOString(),
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `wedding-budget-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Loader2 className="size-8 animate-spin text-rose" />
      </div>
    );
  }

  if (coreLoadError || expensesDataEventId !== eventId) {
    return (
      <div dir="rtl" className="min-h-screen bg-background text-foreground">
        {topBar}
        {banner}
        <main className="mx-auto max-w-3xl px-4 py-12 md:px-6">
          <div role="alert" className="rounded-2xl border border-destructive/30 bg-card p-6">
            <h1 className="font-display text-2xl">לא הצלחנו לטעון את נתוני התקציב</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              סיכומי התקציב ופעולות עריכה אינם זמינים עד לטעינת כל ההוצאות וההגדרות הדרושות לחישוב.
              הנתונים השמורים לא שונו.
            </p>
            <button
              type="button"
              onClick={() => {
                if (guestSettings.error) void guestSettings.reload();
                if (expensesLoadError) setExpensesRetryKey((current) => current + 1);
              }}
              className="mt-4 rounded-full bg-gold/15 px-5 py-2.5 text-sm font-semibold ring-1 ring-gold/40"
            >
              נסו לטעון שוב
            </button>
          </div>
        </main>
      </div>
    );
  }

  if (guestCountSource.status === "loading") {
    return (
      <div dir="rtl" className="flex min-h-screen flex-col items-center justify-center gap-3">
        <Loader2 className="size-8 animate-spin text-rose" />
        <p className="text-sm text-muted-foreground">טוענים את רשימת המוזמנים לחישוב התקציב...</p>
      </div>
    );
  }

  const guestIssue =
    guestCountSource.status === "error" || guestCountSource.status === "permission" ? (
      <main dir="rtl" className="mx-auto max-w-3xl px-4 py-12 md:px-6">
        <div role="alert" className="rounded-2xl border border-destructive/30 bg-card p-6">
          <h1 className="font-display text-2xl">רשימת המוזמנים אינה זמינה לחישוב</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {guestCountSource.status === "permission"
              ? "אין הרשאה לצפות ברשימת המוזמנים של האירוע הזה."
              : "לא הצלחנו לטעון את כל המוזמנים. סכומי התקציב התלויים בכמות האורחים מוסתרים כדי לא להציג חישוב שגוי."}
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            {guestCountSource.status === "error" && (
              <button
                type="button"
                disabled={guestSyncRetrying}
                onClick={() => void retryGuestList()}
                className="rounded-full bg-gold/15 px-5 py-2.5 text-sm font-semibold ring-1 ring-gold/40 disabled:opacity-50"
              >
                {guestSyncRetrying ? "טוענים מחדש..." : "נסו לטעון שוב"}
              </button>
            )}
            <button
              type="button"
              onClick={() => setLinkList(false)}
              className="rounded-full border border-border px-5 py-2.5 text-sm font-semibold"
            >
              בחרו חישוב ידני
            </button>
          </div>
        </div>
      </main>
    ) : null;

  const paymentWarning = canOpenPayments && paymentsError && (
    <div
      role="alert"
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-2xl bg-destructive/10 p-4 text-sm text-destructive",
        openExpense ? "mb-3" : "mt-6",
      )}
    >
      <span>
        {paymentsError}
        {paymentsLoaded
          ? " מוצגים הנתונים האחרונים שנטענו."
          : " הסיכומים יופיעו לאחר טעינה מוצלחת."}
      </span>
      <button
        type="button"
        disabled={paymentsRefreshing}
        onClick={() => void reloadPayments()}
        className="font-semibold underline disabled:opacity-50"
      >
        {paymentsRefreshing ? "מרעננים..." : "נסו שוב"}
      </button>
    </div>
  );

  const budget = (
    <>
      {paymentNoticeUnavailable && (
        <div role="alert" dir="rtl" className="mx-auto max-w-6xl px-4 pt-4 text-sm md:px-6">
          <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4">
            קישור התשלום אינו זמין בסביבת העבודה הפעילה.
            <button
              type="button"
              onClick={() => setPaymentNoticeUnavailable(false)}
              className="mr-3 font-semibold underline"
            >
              סגור
            </button>
          </div>
        </div>
      )}
      {subscription?.error && (
        <SubscriptionErrorBanner onRetry={() => void subscription.refresh()} />
      )}
      {subscription?.isExpired && <ReadOnlyBanner status={subscription.status} />}
      {expenseQuery.isRefetchError && (
        <div role="alert" dir="rtl" className="mx-auto max-w-6xl px-4 pt-4 text-sm md:px-6">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
            <span>רענון ההוצאות נכשל. הסכומים מבוססים על ההוצאות האחרונות שנטענו.</span>
            <button
              type="button"
              disabled={expenseQuery.isFetching}
              onClick={() => void expenseQuery.refetch()}
              className="font-semibold underline disabled:opacity-50"
            >
              {expenseQuery.isFetching ? "מרעננים..." : "נסו שוב"}
            </button>
          </div>
        </div>
      )}
      {!linkList && canViewGuests && guestListError && (
        <div role="status" dir="rtl" className="mx-auto max-w-6xl px-4 pt-4 text-sm md:px-6">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-4">
            <span>רשימת המוזמנים לא נטענה. התקציב מחושב כעת לפי המספר הידני.</span>
            <button
              type="button"
              disabled={guestSyncRetrying}
              onClick={() => void retryGuestList()}
              className="font-semibold underline disabled:opacity-50"
            >
              {guestSyncRetrying ? "טוענים מחדש..." : "נסו לטעון שוב כדי לאפשר סנכרון"}
            </button>
          </div>
        </div>
      )}
      <div className="mx-auto max-w-6xl px-4 py-8 sm:py-12 md:px-6">
        <Header title={title} subtitle={subtitle} />

        {canViewBudget && !hasGuestSettings && (
          <div
            role="status"
            className="mt-4 flex flex-wrap items-center gap-x-4 rounded-xl border border-border bg-card px-4 py-2 text-sm"
          >
            <span>
              חסרות הגדרות אורחים שמורות. החישוב לפי מנה מבוסס על ערכי ברירת המחדל שמוצגים למטה.
            </span>
            <button
              type="button"
              className="min-h-11 font-semibold underline"
              onClick={() => void guestSettings.reload()}
            >
              טעינה חוזרת של ההגדרות
            </button>
          </div>
        )}
        {canViewBudget && canViewExpenses && (
          <SummaryCards
            totalExpenses={totalExpenses}
            costPerGuest={costPerGuest}
            envelopeCover={envelopeCoverPerGuest}
            expectedIncome={hasGuestSettings ? expectedIncome : null}
            expectedGuests={expectedGuests}
            avgEnvelope={effAvgEnvelope}
            profit={profit}
          />
        )}

        {canOpenPayments && paymentsLoading && (
          <p className="mt-6 text-sm text-muted-foreground">טוענים את נתוני התשלומים...</p>
        )}
        {!openExpense && paymentWarning}
        {canOpenPayments && paymentsLoaded && paymentTimeline.timeline && (
          <PaymentKpis
            kpis={{ ...paymentKpis, next30: next30Due, upcoming: upcomingPayments }}
            onOpenExpense={(id) => {
              if (!canOpenPayments) {
                openCommercialBlock(subscription?.isExpired ? expiredReason : "payments");
                return;
              }
              if (!paymentsLoaded) return;
              setOpenPayment({ id });
            }}
          />
        )}
        {canOpenPayments && (
          <PaymentTimeline
            key={`payments:${eventId}`}
            timeline={paymentTimeline.timeline}
            expenseNames={expenseNames}
            onOpenExpense={(id) => setOpenPayment({ id })}
            loading={loading || paymentsLoading || !paymentsLoaded}
            error={!!paymentsError || !!expensesLoadError || paymentTimeline.error}
          />
        )}
        {canViewBudget &&
          canViewExpenses &&
          !loading &&
          !expensesLoadError &&
          expensesDataEventId === eventId && (
            <FinancialPlanPreview
              key={eventId}
              plans={plans}
              today={today}
              eventId={eventId}
              advisorBasis={
                subscription?.canEdit &&
                !effectiveReadOnly &&
                !coreLoadError &&
                !guestSettings.status
                  ? linked
                    ? "list"
                    : "manual"
                  : undefined
              }
              advisor={
                advisor && {
                  ...advisor,
                  assumptions: hasGuestSettings
                    ? {
                        invitedGuests: effInvited,
                        attendanceRate: effAttendance,
                        reserveGuests: guests.reserve,
                        averageGift: effAvgEnvelope,
                      }
                    : null,
                  overdueCount:
                    advisor.canViewPayments &&
                    canOpenPayments &&
                    paymentsLoaded &&
                    !paymentsLoading &&
                    !paymentsError &&
                    !paymentTimeline.error
                      ? paymentKpis.overdueCount
                      : null,
                }
              }
              expenses={expenses}
              guestCount={totalGuestsForCost}
              paymentsByExpense={
                canOpenPayments && paymentsLoaded && !paymentsError ? byExpense : null
              }
              canViewVendors={canViewVendors}
              vendors={
                canViewVendors && !vendors.loading && !vendors.error ? vendors.vendors : null
              }
            />
          )}

        <GuestSettingsPanel
          guests={guests}
          displayedInvited={effInvited}
          onChange={setGuestsTracked}
          saveStatus={guestSettings.status}
          onDiscard={guestSettings.discard}
          onRetry={() => {
            if (ensureEditable()) guestSettings.retry();
          }}
          expectedGuests={expectedGuests}
          totalGuestsForCost={totalGuestsForCost}
          disabled={effectiveReadOnly || !canEditBudget || !hasGuestSettings}
          linked={linked}
          hasGuestList={hasGuestList}
          onToggleLink={() => setLinkList(!linkList)}
          listStats={{
            totalInvited: listInvited,
            arrivedCount: guestCounts.arrivedCount,
            totalGifts: recordedGiftTotal,
          }}
        />

        <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-2xl text-foreground">פירוט ההוצאות</h2>
            {subscription?.isTrialActive && (
              <span
                className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 ${
                  canAddExpense
                    ? "bg-gold/10 text-foreground ring-gold/35"
                    : "bg-destructive/10 text-destructive ring-destructive/30"
                }`}
              >
                {subscription.currentExpenseCount} מתוך {PLAN_CONFIG.trialExpenseLimit}
              </span>
            )}
          </div>
          {!readOnly && canEditExpenses && (
            <button
              onClick={() => {
                if (reviewMarket) void createExpenses("market", reviewMarket);
                else if (canAddExpense) setShowMarket(true);
                else openCommercialBlock("expense_limit");
              }}
              className="no-print inline-flex items-center gap-2 rounded-full bg-gold/15 px-5 py-2.5 text-sm font-semibold text-foreground ring-1 ring-gold/40 transition hover:bg-gold/25"
            >
              {reviewMarket ? (
                <RefreshCw size={16} />
              ) : canAddExpense ? (
                <Sparkles size={16} className="text-gold" />
              ) : (
                <Lock size={16} className="text-gold" />
              )}
              {reviewMarket
                ? "בדיקת הייבוא"
                : canViewBudget
                  ? "הוסף הוצאות ממחירון"
                  : "הוסף הוצאות לדוגמה"}
            </button>
          )}
        </div>

        {!readOnly && canEditExpenses && (
          <AddExpenseForm
            onAdd={addExpense}
            mealGuestCount={totalGuestsForCost}
            disabled={!canAddExpense && !reviewManual}
            verifyOnly={reviewManual}
            onBlocked={() => openCommercialBlock("expense_limit")}
          />
        )}

        <ExpensesTable
          key={expenseAccess}
          expenses={expenses}
          expectedGuests={expectedGuests}
          mealGuestCount={totalGuestsForCost}
          onUpdate={updateExpense}
          onDelete={askDelete}
          totalExpenses={totalExpenses}
          costPerGuest={costPerGuest}
          readOnly={!canManageExpenses}
          financeById={financeById}
          canUsePayments={canOpenPayments}
          canViewPayments={canViewPayments}
          vendors={vendors.vendors}
          canViewVendors={canViewVendors}
          canEditVendorLink={canEditVendorLink}
          onOpenExpense={(id) => {
            if (!canOpenPayments) {
              openCommercialBlock(subscription?.isExpired ? expiredReason : "payments");
              return;
            }
            if (!paymentsLoaded) {
              toast.error("נתוני התשלומים עדיין לא זמינים. נסו שוב לאחר הטעינה.");
              return;
            }
            setOpenPayment({ id });
          }}
        />

        <ActionButtons
          onReset={() => askDelete()}
          onPrint={() => window.print()}
          onExport={exportJSON}
          readOnly={!canManageExpenses}
        />

        <footer className="mt-12 text-center text-xs text-muted-foreground">
          {guestSettings.status === "failed"
            ? "השינויים האחרונים בהגדרות האורחים ממתינים לשמירה."
            : "נתוני האירוע השמורים זמינים לכם מכל מכשיר."}
        </footer>
      </div>

      {showMarket && expenseAccess === "edit" && (
        <MarketModal
          covered={!!upgradeReason}
          key={canViewBudget ? eventId : "examples"}
          eventId={canViewBudget ? eventId : null}
          today={today}
          onClose={() => setShowMarket(false)}
          onImport={async (items) => {
            const ok = await createExpenses("market", items);
            if (ok) setShowMarket(false);
            return ok;
          }}
          expectedAttending={expectedGuests}
          totalForCost={totalGuestsForCost}
          totalInvited={effInvited}
        />
      )}

      {openExpense && (
        <ExpensePaymentDialog
          key={`${eventId}:${openExpense.id}:${canManagePayments ? "edit" : "view"}`}
          paymentWarning={
            <>
              {paymentWarning}
              {noticeMeals != null && (
                <p className="mb-3 rounded-xl bg-secondary/50 px-3 py-2 text-sm text-muted-foreground">
                  הסכומים בחלון זה מבוססים על תחזית של {noticeMeals.toLocaleString("he-IL")} מנות
                  מרשימת המוזמנים בעת פתיחת ההתראה.
                  {!linked && " המחשבון נשאר במצב ידני."}
                </p>
              )}
            </>
          }
          today={today}
          expense={{
            id: openExpense.id,
            name: openExpense.name,
            requiresDeposit: openExpense.requiresDeposit,
            depositPercent: openExpense.depositPercent,
            depositDate: openExpense.depositDate,
            balanceDate: openExpense.balanceDate,
          }}
          finance={
            noticeMeals == null
              ? financeById.get(openExpense.id)!
              : computeFinance(
                  getEffectivePrice(openExpense, noticeMeals),
                  byExpense.get(openExpense.id) ?? [],
                  openExpense,
                  today,
                )
          }
          payments={byExpense.get(openExpense.id) ?? []}
          readOnly={!canManagePayments}
          onClose={() => setOpenPayment(null)}
          onUpdateExpense={(patch) => updateExpense(openExpense.id, patch)}
          onAddPayment={async (payment) => {
            if (!ensureEditable("payments")) return false;
            return addPayment(payment);
          }}
          onUpdatePayment={async (payment, patch) => {
            if (!ensureEditable("payments")) return false;
            return updatePayment(payment, patch);
          }}
          onDeletePayment={async (payment) => {
            if (!ensureEditable("payments")) return false;
            return deletePayment(payment);
          }}
        />
      )}

      {deletion && canConfirmDeletion && isLifecycleActive(deletion.context) && (
        <ConfirmDialog
          title={deletion.reset ? "לאפס את כל ההוצאות?" : "למחוק את ההוצאה?"}
          message={
            <>
              {deletion.reset && (
                <span className="block">
                  מספר הוצאות למחיקה: {deletion.expenses.length}. הגדרות האורחים יישמרו.
                </span>
              )}
              {deletion.payments.length > 0 && (
                <span className="block">תשלומים מקושרים: {deletion.payments.length}</span>
              )}
              {deletion.expenses.some((item) => item.target_version !== null) && (
                <span className="block">
                  יעדי תכנון:{" "}
                  {deletion.expenses.filter((item) => item.target_version !== null).length}
                </span>
              )}
              התשלומים ויעדי התכנון של ההוצאות יימחקו איתן. לא ניתן לבטל את הפעולה.
            </>
          }
          confirmLabel={deletion.reset ? "כן, אפס הכל" : "מחק"}
          busy={deleteBusy}
          onConfirm={confirmDeletion}
          onCancel={() => setDeletion(null)}
        />
      )}
      <UpgradeDialog
        open={!!upgradeReason}
        reason={upgradeReason ?? "generic"}
        onClose={() => setUpgradeReason(null)}
      />
    </>
  );

  // Only a failed refresh may retain drafts. Initial failures and lost access
  // must never mount the budget using a substitute headcount.
  const failedRefresh = guestCountSource.status === "error" && !!guestCounts.data;
  return (
    <div className="min-h-screen bg-background text-foreground">
      {topBar}
      {banner}
      {guestIssue}
      {(!guestIssue || failedRefresh) && (
        <Activity mode={failedRefresh ? "hidden" : "visible"}>{budget}</Activity>
      )}
    </div>
  );
}

/* ============================= PAYMENT KPIS ============================= */

type PaymentKpiData = {
  paid: number;
  remaining: number;
  next30: number | null;
  overdueCount: number;
  overdueAmount: number;
  upcoming: {
    id: string;
    part: "deposit" | "balance";
    name: string;
    amount: number;
    date: string;
  }[];
};

function PaymentKpis({
  kpis,
  onOpenExpense,
}: {
  kpis: PaymentKpiData;
  onOpenExpense: (id: string) => void;
}) {
  return (
    <section className="mt-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label="שולם עד כה"
          value={formatILS(kpis.paid)}
          icon={<Wallet size={16} className="text-gold" />}
        />
        <KpiCard
          label="נותר לתשלום"
          value={formatILS(kpis.remaining)}
          icon={<TrendingDown size={16} className="text-gold" />}
        />
        <KpiCard
          label="לתשלום ב-30 יום"
          value={kpis.next30 === null ? "—" : formatILS(kpis.next30)}
          icon={<CalendarClock size={16} className="text-gold" />}
        />
        <KpiCard
          label={`באיחור (${kpis.overdueCount})`}
          value={formatILS(kpis.overdueAmount)}
          icon={<AlertTriangle size={16} className="text-destructive" />}
        />
      </div>

      {kpis.upcoming.length > 0 && (
        <div className="mt-3 rounded-2xl bg-card p-4 shadow-sm ring-1 ring-border">
          <h3 className="mb-2 text-sm font-semibold text-foreground">תשלומים קרובים</h3>
          <ul className="space-y-2">
            {kpis.upcoming.map((u) => (
              <li key={`${u.id}:${u.part}`}>
                <button
                  onClick={() => onOpenExpense(u.id)}
                  className="flex w-full items-center justify-between gap-3 rounded-xl bg-secondary/40 px-3 py-2 text-right text-sm transition hover:bg-secondary"
                >
                  <span className="truncate">
                    {u.name} · {u.part === "deposit" ? "מקדמה" : "יתרה"}
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {formatILS(u.amount)} · {formatDate(u.date)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function KpiCard({ label, value, icon }: { label: string; value: string; icon: ReactNode }) {
  return (
    <div className="rounded-2xl bg-card p-4 shadow-sm ring-1 ring-border transition hover:shadow-md">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {icon}
        {label}
      </div>
      <p className="mt-1 font-display text-xl text-foreground tabular-nums">{value}</p>
    </div>
  );
}

/* ============================= HEADER ============================= */

function Header({ title, subtitle }: { title?: string; subtitle?: string }) {
  return (
    <header className="text-center">
      <div className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-4 py-1.5 text-xs text-muted-foreground shadow-sm">
        Wedding Budget IL
      </div>
      <h1 className="mt-4 font-display text-4xl text-foreground sm:text-5xl md:text-6xl">
        💍 {title ?? "מחשבון תקציב חתונה"}
      </h1>
      <p className="mt-3 text-sm text-muted-foreground sm:text-base">
        {subtitle ?? "כי כל שקל חשוב — וכי אתם ראויים לחתונת החלומות"}
      </p>
      <div className="mx-auto mt-6 h-px w-24 bg-gradient-to-l from-transparent via-gold to-transparent" />
    </header>
  );
}

function SubscriptionErrorBanner({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="no-print border-b border-destructive/20 bg-destructive/10 text-destructive">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm md:px-6">
        <span>לא הצלחנו לטעון את מצב המנוי. עריכה חסומה עד שהבדיקה תושלם.</span>
        <button
          type="button"
          onClick={onRetry}
          className="rounded-full bg-card px-3 py-1 text-xs font-semibold text-foreground ring-1 ring-border hover:bg-secondary"
        >
          נסה שוב
        </button>
      </div>
    </div>
  );
}

function ReadOnlyBanner({ status }: { status: "trial_expired" | "premium_expired" | string }) {
  const title = status === "premium_expired" ? "תקופת ה-Premium הסתיימה" : "תקופת הניסיון הסתיימה";
  return (
    <div className="no-print border-b border-gold/30 bg-gold/15 text-foreground">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm md:px-6">
        <span className="font-semibold">{title}</span>
        <span className="text-xs text-muted-foreground">
          המידע שלכם שמור. ניתן לצפות בנתונים ולשדרג כדי לחזור לעריכה.
        </span>
      </div>
    </div>
  );
}

/* ============================= SUMMARY ============================= */

function SummaryCards({
  totalExpenses,
  costPerGuest,
  envelopeCover,
  expectedIncome,
  expectedGuests,
  avgEnvelope,
  profit,
}: {
  totalExpenses: number;
  costPerGuest: number;
  envelopeCover: number | null;
  expectedIncome: number | null;
  expectedGuests: number;
  avgEnvelope: number;
  profit: number;
}) {
  return (
    <section
      aria-label="תחזית כספית"
      className="mt-10 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5 [&>*:last-child]:col-span-2 lg:[&>*:last-child]:col-span-1"
    >
      <SummaryCard
        label="סה״כ הוצאות"
        value={formatILS(totalExpenses)}
        icon={<Wallet size={18} />}
      />
      <SummaryCard
        label="עלות ממוצעת לאורח"
        value={formatILS(costPerGuest)}
        icon={<Users size={18} />}
      />
      <SummaryCard
        label="עלות למעטפה (כיסוי)"
        value={envelopeCover === null ? "לא ניתן לחשב" : formatILS(envelopeCover)}
        icon={<Mail size={18} />}
        hint={
          envelopeCover === null
            ? "נדרשים מגיעים צפויים ועלות תקינה לחישוב הכיסוי"
            : "הממוצע הנדרש מכל אורח לכיסוי ההוצאות, בעיגול כלפי מעלה לאגורה"
        }
      />
      <SummaryCard
        label="הכנסות צפויות ממעטפות"
        value={expectedIncome === null ? "לא זמין" : formatILS(expectedIncome)}
        icon={<Banknote size={18} />}
        hint={
          expectedIncome === null
            ? "חסרות הגדרות אורחים"
            : `${expectedGuests.toLocaleString("he-IL")} מגיעים צפויים לפי ${formatILS(avgEnvelope)} לאורח`
        }
      />
      <SummaryCard
        label={
          expectedIncome === null
            ? "תוצאה צפויה"
            : profit > 0
              ? "רווח צפוי"
              : profit < 0
                ? "הפסד צפוי"
                : "איזון צפוי"
        }
        value={expectedIncome === null ? "לא זמין" : formatILS(Math.abs(profit))}
        icon={
          expectedIncome === null || profit === 0 ? (
            <Wallet size={18} />
          ) : profit > 0 ? (
            <TrendingUp size={18} />
          ) : (
            <TrendingDown size={18} />
          )
        }
        tone={
          expectedIncome === null
            ? "neutral"
            : profit > 0
              ? "success"
              : profit < 0
                ? "danger"
                : "neutral"
        }
      />
    </section>
  );
}

function SummaryCard({
  label,
  value,
  icon,
  tone = "neutral",
  hint,
}: {
  label: string;
  value: string;
  icon: React.ReactNode;
  tone?: "neutral" | "success" | "danger";
  hint?: string;
}) {
  const toneRing =
    tone === "success"
      ? "ring-success/30"
      : tone === "danger"
        ? "ring-destructive/30"
        : "ring-border";
  const toneText =
    tone === "success"
      ? "text-success"
      : tone === "danger"
        ? "text-destructive"
        : "text-foreground";

  return (
    <div
      className={cn(
        "group min-w-0 rounded-2xl bg-card p-4 shadow-sm ring-1 motion-safe:transition-shadow duration-300 hover:shadow-md sm:p-5",
        toneRing,
      )}
    >
      <div className="flex items-center justify-between text-muted-foreground">
        <span className="text-xs font-medium sm:text-sm">{label}</span>
        <span className="text-rose">{icon}</span>
      </div>
      <div
        className={cn(
          "mt-3 font-display text-2xl tabular-nums motion-safe:transition-colors duration-300 [overflow-wrap:anywhere] sm:text-3xl xl:text-4xl",
          toneText,
        )}
      >
        {value}
      </div>
      {hint && <p className="mt-2 text-[11px] leading-snug text-muted-foreground">{hint}</p>}
    </div>
  );
}

/* ============================= GUEST SETTINGS ============================= */

function GuestSettingsPanel({
  guests,
  displayedInvited,
  onChange,
  saveStatus,
  onRetry,
  onDiscard,
  expectedGuests,
  totalGuestsForCost,
  disabled,
  linked = false,
  hasGuestList = false,
  onToggleLink,
  listStats,
}: {
  guests: GuestSettings;
  displayedInvited: number;
  onChange: (changes: Partial<GuestSettings>) => void;
  saveStatus?: "saving" | "failed";
  onRetry: () => void;
  onDiscard: () => void;
  expectedGuests: number;
  totalGuestsForCost: number;
  disabled?: boolean;
  linked?: boolean;
  hasGuestList?: boolean;
  onToggleLink?: () => void;
  listStats?: {
    totalInvited: number;
    arrivedCount: number | null;
    totalGifts: number | null;
  };
}) {
  const set = <K extends keyof GuestSettings>(k: K, v: GuestSettings[K]) =>
    !disabled && onChange({ [k]: v });

  return (
    <section className="mt-8 rounded-2xl bg-card p-5 shadow-sm ring-1 ring-border sm:p-6">
      <div className="flex flex-wrap items-center gap-2">
        <Users size={18} className="text-rose" />
        <h2 className="font-display text-xl text-foreground">הגדרות אורחים</h2>
        <span role="status" className="no-print text-xs text-muted-foreground">
          {saveStatus === "saving" && "שומרים…"}
        </span>
        {hasGuestList && (
          <button
            type="button"
            onClick={onToggleLink}
            className={cn(
              "no-print ms-auto inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium ring-1 transition",
              linked
                ? "bg-gold/15 text-foreground ring-gold/50 hover:bg-gold/25"
                : "bg-card text-muted-foreground ring-border hover:bg-secondary",
            )}
          >
            {linked ? "🔗 מסונכרן מרשימת המוזמנים" : "🔓 חישוב ידני"}
          </button>
        )}
      </div>
      {saveStatus === "failed" && (
        <div
          role="alert"
          className="no-print mt-3 flex flex-wrap items-center gap-x-4 rounded-xl border border-destructive/30 px-3 py-2 text-sm"
        >
          <span className="text-destructive">
            השינויים בהגדרות האורחים לא נשמרו. החישוב כולל את הערכים שערכתם.
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={onRetry}
            className="min-h-11 font-semibold underline underline-offset-4"
          >
            ניסיון שמירה נוסף
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={onDiscard}
            className="min-h-11 font-medium underline underline-offset-4"
          >
            חזרה לערכים השמורים
          </button>
        </div>
      )}
      {linked && listStats && (
        <p className="mt-2 text-xs text-muted-foreground">
          מתעדכן אוטומטית: {listStats.totalInvited} מוזמנים ברשימה
          {listStats.arrivedCount !== null ? ` · ${listStats.arrivedCount} הגיעו בפועל` : ""}
          {listStats.totalGifts !== null && listStats.totalGifts > 0
            ? ` · ${formatILS(listStats.totalGifts)} מתנות שנרשמו`
            : ""}
          <span className="block">
            תחזית ההגעה והמעטפה נשארת לפי ההגדרות שלכם; נתונים שנרשמו בפועל מוצגים בנפרד.
          </span>
        </p>
      )}
      <div className="mt-5 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="מספר מוזמנים">
          <NumberInput
            value={displayedInvited}
            onChange={(v) => set("total_invited", v)}
            min={0}
            disabled={disabled || linked}
          />
        </Field>

        <Field
          label={`אחוז הגעה צפוי — ${guests.attendance_rate}%`}
          hint={`~${expectedGuests} אורחים צפויים`}
        >
          <input
            type="range"
            min={50}
            max={100}
            value={guests.attendance_rate}
            disabled={disabled}
            onChange={(e) => set("attendance_rate", Number(e.target.value))}
            className="w-full accent-[color:var(--rose)] disabled:cursor-not-allowed disabled:opacity-60"
          />
        </Field>

        <Field label="רזרבה (ספקים, ילדים, נ/א)" hint={`סה"כ לחישוב: ${totalGuestsForCost}`}>
          <NumberInput
            value={guests.reserve}
            onChange={(v) => set("reserve", v)}
            min={0}
            disabled={disabled}
          />
        </Field>

        <Field label="מחיר מעטפה ממוצע (₪)">
          <NumberInput
            value={guests.avg_envelope_price}
            onChange={(v) => set("avg_envelope_price", v)}
            min={0}
            disabled={disabled}
          />
        </Field>
      </div>
    </section>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <div className="mb-2 text-xs font-medium text-muted-foreground">{label}</div>
      {children}
      {hint && <div className="mt-1.5 text-[11px] text-muted-foreground">{hint}</div>}
    </label>
  );
}

function NumberInput({
  value,
  onChange,
  min,
  className,
  disabled,
}: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <input
      type="number"
      inputMode="numeric"
      value={Number.isFinite(value) ? value : 0}
      min={min}
      disabled={disabled}
      onChange={(e) => onChange(Number(e.target.value) || 0)}
      className={cn(
        "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground transition focus:border-rose focus:ring-2 focus:ring-rose/20 disabled:cursor-not-allowed disabled:bg-secondary/60 disabled:text-muted-foreground",
        className,
      )}
    />
  );
}

/* ============================= ADD EXPENSE FORM ============================= */

function AddExpenseForm({
  onAdd,
  mealGuestCount,
  disabled,
  verifyOnly,
  onBlocked,
}: {
  onAdd: (e: NewExpense) => Promise<boolean>;
  verifyOnly: boolean;
  mealGuestCount: number;
  disabled?: boolean;
  onBlocked?: () => void;
}) {
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [category, setCategory] = useState<CategoryKey | "">("");
  const [perGuest, setPerGuest] = useState(false);
  const [perGuestTouched, setPerGuestTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const mountedRef = useMountedRef();

  const autoMeal = isMealName(name);
  const effectivePerGuest = perGuestTouched ? perGuest : autoMeal;

  const num = expenseInputPrice(price, effectivePerGuest ? mealGuestCount : 1);
  const canAdd = name.trim() && num !== null && num > 0 && category;

  async function submit() {
    if (saving) return;
    if (disabled) {
      onBlocked?.();
      return;
    }
    if (!canAdd || num === null) return;
    setSaving(true);
    try {
      const ok = effectivePerGuest
        ? await onAdd({
            name: name.trim(),
            price: 0,
            mealPrice: num,
            category: category as CategoryKey,
          })
        : await onAdd({ name: name.trim(), price: num, category: category as CategoryKey });
      if (!ok || !mountedRef.current) return;
      setName("");
      setPrice("");
      setCategory("");
      setPerGuest(false);
      setPerGuestTouched(false);
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  return (
    <div className="no-print mt-4 rounded-2xl bg-card p-4 shadow-sm ring-1 ring-border">
      <div className="grid gap-3 sm:grid-cols-[1fr_140px_180px_auto] sm:items-end">
        <Field label="שם ההוצאה">
          <input
            type="text"
            value={name}
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
            placeholder="למשל: צלם סטילס"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground focus:border-rose focus:ring-2 focus:ring-rose/20"
            onKeyDown={(e) => e.key === "Enter" && void submit()}
          />
        </Field>
        <Field label={effectivePerGuest ? "מחיר למנה (₪)" : "מחיר (₪)"}>
          <input
            type="number"
            inputMode="decimal"
            min={0}
            step="0.01"
            aria-invalid={!!price && (num === null || num <= 0)}
            value={price}
            disabled={saving}
            onChange={(e) => setPrice(e.target.value)}
            placeholder="0"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground focus:border-rose focus:ring-2 focus:ring-rose/20"
            onKeyDown={(e) => e.key === "Enter" && void submit()}
          />
        </Field>
        <Field label="קטגוריה">
          <select
            value={category}
            disabled={saving}
            onChange={(e) => setCategory(e.target.value as CategoryKey)}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground focus:border-rose focus:ring-2 focus:ring-rose/20"
          >
            <option value="">בחר קטגוריה</option>
            {Object.entries(CATEGORIES).map(([k, v]) => (
              <option key={k} value={k}>
                {v.emoji} {v.label}
              </option>
            ))}
          </select>
        </Field>
        <button
          onClick={() => void submit()}
          disabled={saving || (!canAdd && !disabled)}
          aria-label={verifyOnly ? "בדיקת השמירה" : "הוסף הוצאה"}
          className="inline-flex h-[42px] items-center justify-center gap-1.5 rounded-lg bg-rose px-5 text-sm font-semibold text-primary-foreground transition hover:bg-primary-deep disabled:cursor-not-allowed disabled:opacity-40"
        >
          {saving ? (
            <Loader2 size={16} className="animate-spin" />
          ) : verifyOnly ? (
            <RefreshCw size={16} />
          ) : disabled ? (
            <Lock size={16} />
          ) : (
            <Plus size={16} />
          )}{" "}
          {verifyOnly ? "בדיקת השמירה" : "הוסף"}
        </button>
      </div>
      <label className="mt-3 inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={effectivePerGuest}
          disabled={saving}
          onChange={(e) => {
            setPerGuestTouched(true);
            setPerGuest(e.target.checked);
          }}
          className="h-4 w-4 accent-[color:var(--rose)]"
        />
        מחיר למנה / לאורח (יוכפל ב־{mealGuestCount} אורחים)
        {autoMeal && !perGuestTouched && (
          <span className="rounded-full bg-gold/15 px-2 py-0.5 text-[10px] ring-1 ring-gold/40">
            זוהה אוטומטית
          </span>
        )}
      </label>
      {price && (num === null || num <= 0) && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          הזינו מחיר חיובי עד שתי ספרות אחרי הנקודה ובטווח החישוב.
        </p>
      )}
      {effectivePerGuest && num !== null && num > 0 && (
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          סה״כ צפוי: {formatILS(getEffectivePrice({ price: 0, mealPrice: num }, mealGuestCount))}
        </p>
      )}
    </div>
  );
}

/* ============================= EXPENSES TABLE ============================= */

function ExpensesTable({
  expenses,
  expectedGuests,
  mealGuestCount,
  onUpdate,
  onDelete,
  totalExpenses,
  costPerGuest,
  readOnly,
  financeById,
  onOpenExpense,
  canUsePayments,
  canViewPayments,
  vendors,
  canViewVendors,
  canEditVendorLink,
}: {
  expenses: Expense[];
  expectedGuests: number;
  mealGuestCount: number;
  onUpdate: (id: string, patch: Partial<Expense>) => Promise<boolean>;
  onDelete: (expense: Expense) => void;
  totalExpenses: number;
  costPerGuest: number;
  readOnly?: boolean;
  financeById?: Map<string, ExpenseFinance>;
  onOpenExpense?: (id: string) => void;
  canUsePayments?: boolean;
  canViewPayments?: boolean;
  vendors: VendorRow[];
  canViewVendors?: boolean;
  canEditVendorLink?: boolean;
}) {
  return (
    <>
      {/* Desktop / tablet table */}
      <div className="mt-4 hidden overflow-hidden rounded-2xl bg-card shadow-sm ring-1 ring-border md:block">
        <div className="overflow-x-auto">
          <table className="min-w-full text-right text-sm">
            <thead className="bg-secondary/50 text-xs font-semibold text-muted-foreground">
              <tr>
                <th className="px-3 py-3 w-10">#</th>
                <th className="px-3 py-3">שם הוצאה</th>
                <th className="px-3 py-3">קטגוריה</th>
                {canViewVendors && <th className="px-3 py-3">ספק</th>}
                <th className="px-3 py-3 tabular-nums">מחיר כולל</th>
                <th className="px-3 py-3 tabular-nums">מחיר לאורח</th>
                <th className="no-print px-3 py-3 w-24 text-center">פעולות</th>
              </tr>
            </thead>
            <tbody>
              {expenses.length === 0 && (
                <tr>
                  <td
                    colSpan={canViewVendors ? 7 : 6}
                    className="px-3 py-12 text-center text-sm text-muted-foreground"
                  >
                    אין הוצאות עדיין — הוסיפו ידנית או בחרו "הוסף הוצאות מהשוק" למעלה.
                  </td>
                </tr>
              )}
              {expenses.map((e, i) => {
                const effective = getEffectivePrice(e, mealGuestCount);
                return (
                  <ExpenseRow
                    key={e.id}
                    index={i + 1}
                    expense={e}
                    effectivePrice={effective}
                    mealGuestCount={mealGuestCount}
                    pricePerGuest={expectedGuests > 0 ? effective / expectedGuests : 0}
                    onUpdate={(patch) => onUpdate(e.id, patch)}
                    onAskDelete={() => onDelete(e)}
                    readOnly={readOnly}
                    finance={financeById?.get(e.id)}
                    vendors={vendors}
                    showVendor={!!canViewVendors}
                    canEditVendorLink={!!canEditVendorLink}
                    onOpenPayments={
                      canViewPayments && onOpenExpense ? () => onOpenExpense(e.id) : undefined
                    }
                    canUsePayments={canUsePayments}
                  />
                );
              })}
            </tbody>
            {expenses.length > 0 && (
              <tfoot className="border-t border-border bg-secondary/30 font-semibold">
                <tr>
                  <td className="px-3 py-3" colSpan={3}>
                    סה״כ
                  </td>
                  {canViewVendors && <td className="px-3 py-3" />}
                  <td className="px-3 py-3 tabular-nums text-foreground">
                    {formatILS(totalExpenses)}
                  </td>
                  <td className="px-3 py-3 tabular-nums text-foreground">
                    {formatILS(costPerGuest)}
                  </td>
                  <td className="no-print" />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {/* Mobile cards */}
      <div className="mt-4 space-y-2.5 md:hidden">
        {expenses.length === 0 && (
          <div className="rounded-2xl bg-card p-6 text-center text-sm text-muted-foreground ring-1 ring-border">
            אין הוצאות עדיין — הוסיפו ידנית או בחרו "הוסף הוצאות מהשוק" למעלה.
          </div>
        )}
        {expenses.map((e, i) => {
          const effective = getEffectivePrice(e, mealGuestCount);
          return (
            <ExpenseCard
              key={e.id}
              index={i + 1}
              expense={e}
              effectivePrice={effective}
              mealGuestCount={mealGuestCount}
              pricePerGuest={expectedGuests > 0 ? effective / expectedGuests : 0}
              onUpdate={(patch) => onUpdate(e.id, patch)}
              onAskDelete={() => onDelete(e)}
              readOnly={readOnly}
              finance={financeById?.get(e.id)}
              vendors={vendors}
              showVendor={!!canViewVendors}
              canEditVendorLink={!!canEditVendorLink}
              onOpenPayments={
                canViewPayments && onOpenExpense ? () => onOpenExpense(e.id) : undefined
              }
              canUsePayments={canUsePayments}
            />
          );
        })}
        {expenses.length > 0 && (
          <div className="rounded-2xl bg-secondary/40 p-4 ring-1 ring-border">
            <div className="flex items-center justify-between text-sm font-semibold">
              <span>סה״כ</span>
              <span className="tabular-nums">{formatILS(totalExpenses)}</span>
            </div>
            <div className="mt-1 flex items-center justify-between text-xs text-muted-foreground">
              <span>לאורח</span>
              <span className="tabular-nums">{formatILS(costPerGuest)}</span>
            </div>
          </div>
        )}
      </div>
    </>
  );
}

function editDraft(expense: Expense) {
  return { ...expense, priceText: String(expense.mealPrice ?? expense.price) };
}

function expenseChanges(
  expense: Expense,
  draft: ReturnType<typeof editDraft>,
  amount: number,
  canLink: boolean,
) {
  const patch: Partial<Expense> = {};
  const name = draft.name.trim() || expense.name;
  if (name !== expense.name) patch.name = name;
  if (draft.category !== expense.category) patch.category = draft.category;
  if (canLink && draft.vendorId !== expense.vendorId) patch.vendorId = draft.vendorId;
  if (amount !== (expense.mealPrice ?? expense.price)) {
    // Flat and per-guest pricing are a single choice.
    patch.price = expense.mealPrice == null ? amount : 0;
    patch.mealPrice = expense.mealPrice == null ? undefined : amount;
  }
  return patch;
}

function EditExpensePrice({
  text,
  onChange,
  disabled,
  value,
  guestCount,
}: {
  text: string;
  onChange: (text: string) => void;
  disabled: boolean;
  value: number | null;
  guestCount: number | null;
}) {
  return (
    <div>
      <input
        type="number"
        inputMode="decimal"
        aria-label={guestCount === null ? "מחיר ההוצאה" : "מחיר למנה או לאורח"}
        aria-invalid={value === null}
        min={0}
        step="0.01"
        value={text}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className="w-full rounded-md border border-input bg-background px-2 py-2 text-sm tabular-nums md:w-28 md:py-1.5"
      />
      {value === null ? (
        <p role="alert" className="mt-1 max-w-48 text-xs text-destructive">
          הזינו מחיר תקין מאפס ומעלה, עד שתי ספרות אחרי הנקודה.
        </p>
      ) : (
        guestCount !== null && (
          <div className="mt-1 text-[11px] text-muted-foreground">
            ₪ למנה × {guestCount} ={" "}
            {formatILS(getEffectivePrice({ price: 0, mealPrice: value }, guestCount))}
          </div>
        )
      )}
    </div>
  );
}

function useExpenseEditor(
  expense: Expense,
  mealGuestCount: number,
  canLink: boolean,
  onUpdate: (patch: Partial<Expense>) => Promise<boolean>,
) {
  const [original, setOriginal] = useState<Expense | null>(null);
  const [draft, setDraft] = useState(() => editDraft(expense));
  const [saving, setSaving] = useState(false);
  const mountedRef = useMountedRef();
  const isPerGuest = (original ?? expense).mealPrice != null;
  const numericValue = expenseInputPrice(draft.priceText, isPerGuest ? mealGuestCount : 1);

  function start() {
    setOriginal(expense);
    setDraft(editDraft(expense));
  }

  async function save() {
    if (!original || saving || numericValue === null) return;
    // Diff against the values the editor saw, even if the live totals have
    // already advanced. An untouched field belongs to the latest server row.
    const patch = expenseChanges(original, draft, numericValue, canLink);
    if ((Object.keys(patch) as (keyof Expense)[]).some((key) => original[key] !== expense[key])) {
      toast.error(
        "ההוצאה השתנתה בזמן העריכה. הטיוטה נשמרה בטופס. לבדיקת העדכון לחצו על ביטול ופתחו את העריכה מחדש.",
      );
      return;
    }
    setSaving(true);
    try {
      if (await onUpdate(patch)) setOriginal(null);
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  return {
    editing: !!original,
    draft,
    setDraft,
    saving,
    isPerGuest,
    numericValue,
    save,
    start,
    cancel: () => setOriginal(null),
  };
}

function ExpenseCard({
  index,
  expense,
  effectivePrice,
  mealGuestCount,
  pricePerGuest,
  onUpdate,
  onAskDelete,
  readOnly,
  finance,
  vendors,
  showVendor,
  canEditVendorLink,
  onOpenPayments,
  canUsePayments,
}: {
  index: number;
  expense: Expense;
  effectivePrice: number;
  mealGuestCount: number;
  pricePerGuest: number;
  onUpdate: (patch: Partial<Expense>) => Promise<boolean>;
  onAskDelete: () => void;
  readOnly?: boolean;
  finance?: ExpenseFinance;
  vendors: VendorRow[];
  showVendor: boolean;
  canEditVendorLink: boolean;
  onOpenPayments?: () => void;
  canUsePayments?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const cat = displayExpenseCategory(expense.category);
  const { editing, draft, setDraft, saving, isPerGuest, numericValue, save, start, cancel } =
    useExpenseEditor(expense, mealGuestCount, showVendor && canEditVendorLink, onUpdate);

  if (editing && !readOnly) {
    return (
      <div className={cn("rounded-2xl p-3 ring-1 ring-border", cat.tint)}>
        <input
          value={draft.name}
          disabled={saving}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          className="w-full rounded-md border border-input bg-background px-2 py-2 text-sm"
          autoFocus
        />
        <select
          value={draft.category}
          disabled={saving}
          onChange={(e) => setDraft({ ...draft, category: e.target.value as CategoryKey })}
          className="mt-2 w-full rounded-md border border-input bg-background px-2 py-2 text-sm"
        >
          {!Object.hasOwn(CATEGORIES, draft.category) && (
            <option value={draft.category}>
              📋 {displayExpenseCategory(draft.category).label}
            </option>
          )}
          {Object.entries(CATEGORIES).map(([k, v]) => (
            <option key={k} value={k}>
              {v.emoji} {v.label}
            </option>
          ))}
        </select>
        {showVendor && (
          <VendorSelect
            value={draft.vendorId}
            vendors={vendors}
            disabled={saving || !canEditVendorLink}
            onChange={(vendorId) => setDraft({ ...draft, vendorId })}
          />
        )}
        <div className="mt-2">
          <EditExpensePrice
            text={draft.priceText}
            onChange={(priceText) => setDraft({ ...draft, priceText })}
            disabled={saving}
            value={numericValue}
            guestCount={isPerGuest ? mealGuestCount : null}
          />
        </div>
        <div className="mt-3 flex gap-2">
          <button
            onClick={() => void save()}
            disabled={saving || numericValue === null}
            className="flex-1 rounded-md bg-rose px-3 py-2 text-xs font-semibold text-primary-foreground disabled:opacity-50"
          >
            {saving ? <Loader2 className="mx-auto size-3.5 animate-spin" /> : "שמור"}
          </button>
          <button
            disabled={saving}
            onClick={cancel}
            className="flex-1 rounded-md border border-border bg-card px-3 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-60"
          >
            ביטול
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("rounded-2xl p-3 ring-1 ring-border", cat.tint)}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span>#{index}</span>
            <span>·</span>
            <span>
              {cat.emoji} {cat.label}
            </span>
          </div>
          <div className="mt-0.5 truncate text-sm font-semibold text-foreground">
            {expense.name}
            {isPerGuest && (
              <span className="ms-1.5 rounded-full bg-gold/15 px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground ring-1 ring-gold/40">
                למנה
              </span>
            )}
          </div>
        </div>
        <div className="shrink-0 text-left">
          <div className="text-sm font-bold tabular-nums text-foreground">
            {formatILS(effectivePrice)}
          </div>
          <div className="text-[10px] tabular-nums text-muted-foreground">
            {formatILS(pricePerGuest)} / אורח
          </div>
        </div>
      </div>

      {isPerGuest && expanded && (
        <div className="mt-2 rounded-md bg-card/60 px-2 py-1.5 text-[11px] text-muted-foreground">
          {formatILS(expense.mealPrice!)} × {mealGuestCount} אורחים
        </div>
      )}

      {showVendor && (
        <div className="mt-2 rounded-md bg-card/60 px-2 py-1.5 text-[11px] text-muted-foreground">
          ספק: {vendorLabel(expense.vendorId, vendors)}
        </div>
      )}

      {finance && (
        <div className="mt-2">
          <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <StatusBadge status={finance.status} />
            <span className="tabular-nums">
              שולם {formatILS(finance.totalPaid)} · נותר {formatILS(finance.remaining)}
            </span>
          </div>
          <ProgressBar percent={finance.percentPaid} />
        </div>
      )}

      {onOpenPayments && (
        <button
          type="button"
          onClick={onOpenPayments}
          className="no-print mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-card px-2.5 py-2 text-xs font-semibold ring-1 ring-border"
        >
          {!canUsePayments && <Lock size={12} />}
          ניהול תשלומים{!canUsePayments ? " · Premium" : ""}
        </button>
      )}

      <div className="no-print mt-3 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="text-[11px] text-muted-foreground underline-offset-2 hover:underline"
        >
          {expanded ? "פחות פרטים" : "עוד פרטים"}
        </button>
        {!readOnly && (
          <div className="flex gap-1">
            <button
              onClick={start}
              aria-label="ערוך"
              className="inline-flex min-h-9 items-center gap-1 rounded-md bg-card px-2.5 py-1.5 text-xs ring-1 ring-border"
            >
              <Pencil size={13} /> ערוך
            </button>
            <button
              onClick={onAskDelete}
              aria-label="מחק"
              className="inline-flex min-h-9 items-center gap-1 rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
            >
              <Trash2 size={13} /> מחק
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function ExpenseRow({
  index,
  expense,
  effectivePrice,
  mealGuestCount,
  pricePerGuest,
  onUpdate,
  onAskDelete,
  readOnly,
  finance,
  vendors,
  showVendor,
  canEditVendorLink,
  onOpenPayments,
  canUsePayments,
}: {
  index: number;
  expense: Expense;
  effectivePrice: number;
  mealGuestCount: number;
  pricePerGuest: number;
  onUpdate: (patch: Partial<Expense>) => Promise<boolean>;
  onAskDelete: () => void;
  readOnly?: boolean;
  finance?: ExpenseFinance;
  vendors: VendorRow[];
  showVendor: boolean;
  canEditVendorLink: boolean;
  onOpenPayments?: () => void;
  canUsePayments?: boolean;
}) {
  const cat = displayExpenseCategory(expense.category);
  const { editing, draft, setDraft, saving, isPerGuest, numericValue, save, start, cancel } =
    useExpenseEditor(expense, mealGuestCount, showVendor && canEditVendorLink, onUpdate);

  if (editing && !readOnly) {
    return (
      <tr className={cn("border-t border-border", cat.tint)}>
        <td className="px-3 py-2 text-muted-foreground tabular-nums">{index}</td>
        <td className="px-3 py-2">
          <input
            value={draft.name}
            disabled={saving}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
            autoFocus
          />
        </td>
        <td className="px-3 py-2">
          <select
            value={draft.category}
            disabled={saving}
            onChange={(e) => setDraft({ ...draft, category: e.target.value as CategoryKey })}
            className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
          >
            {!Object.hasOwn(CATEGORIES, draft.category) && (
              <option value={draft.category}>
                📋 {displayExpenseCategory(draft.category).label}
              </option>
            )}
            {Object.entries(CATEGORIES).map(([k, v]) => (
              <option key={k} value={k}>
                {v.emoji} {v.label}
              </option>
            ))}
          </select>
        </td>
        <td className="px-3 py-2">
          <EditExpensePrice
            text={draft.priceText}
            onChange={(priceText) => setDraft({ ...draft, priceText })}
            disabled={saving}
            value={numericValue}
            guestCount={isPerGuest ? mealGuestCount : null}
          />
        </td>
        {showVendor && (
          <td className="px-3 py-2">
            <VendorSelect
              value={draft.vendorId}
              vendors={vendors}
              disabled={saving || !canEditVendorLink}
              onChange={(vendorId) => setDraft({ ...draft, vendorId })}
            />
          </td>
        )}
        <td className="px-3 py-2 tabular-nums text-muted-foreground">{formatILS(pricePerGuest)}</td>
        <td className="no-print px-3 py-2">
          <div className="flex justify-center gap-1">
            <IconBtn
              onClick={() => void save()}
              title="שמור"
              tone="success"
              disabled={saving || numericValue === null}
            >
              {saving ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
            </IconBtn>
            <IconBtn onClick={cancel} title="ביטול" disabled={saving}>
              <X size={15} />
            </IconBtn>
          </div>
        </td>
      </tr>
    );
  }

  return (
    <tr className={cn("border-t border-border transition hover:brightness-[0.99]", cat.tint)}>
      <td className="px-3 py-3 text-muted-foreground tabular-nums">{index}</td>
      <td className="px-3 py-3 font-medium text-foreground">
        {expense.name}
        {isPerGuest && (
          <span className="ms-2 rounded-full bg-gold/15 px-2 py-0.5 text-[10px] font-normal text-muted-foreground ring-1 ring-gold/40">
            למנה
          </span>
        )}
      </td>
      <td className="px-3 py-3 text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span>{cat.emoji}</span>
          <span className="text-xs">{cat.label}</span>
        </span>
      </td>
      {showVendor && (
        <td className="px-3 py-3 text-xs text-muted-foreground">
          {vendorLabel(expense.vendorId, vendors)}
        </td>
      )}
      <td className="px-3 py-3 tabular-nums text-foreground">
        <div>{formatILS(effectivePrice)}</div>
        {isPerGuest && (
          <div className="text-[10px] font-normal text-muted-foreground">
            {formatILS(expense.mealPrice!)} × {mealGuestCount}
          </div>
        )}
      </td>
      <td className="px-3 py-3 tabular-nums text-muted-foreground">{formatILS(pricePerGuest)}</td>
      <td className="no-print px-3 py-3">
        <div className="flex items-center justify-center gap-1">
          {onOpenPayments && (
            <button
              onClick={onOpenPayments}
              title="ניהול תשלומים"
              aria-label={`ניהול תשלומים עבור ${expense.name}, ${canUsePayments && finance ? `${finance.percentPaid}% שולם` : "Premium"}`}
              className="inline-flex items-center gap-1 rounded-md bg-card px-2 py-1 text-[11px] font-semibold ring-1 ring-border hover:bg-secondary"
            >
              {!canUsePayments && <Lock size={11} />}
              {canUsePayments && finance ? `${finance.percentPaid}%` : "Premium"}
            </button>
          )}
          {!readOnly && (
            <>
              <IconBtn onClick={start} title="ערוך">
                <Pencil size={14} />
              </IconBtn>
              <IconBtn onClick={onAskDelete} title="מחק" tone="danger">
                <Trash2 size={14} />
              </IconBtn>
            </>
          )}
        </div>
      </td>
    </tr>
  );
}

function IconBtn({
  children,
  onClick,
  title,
  tone = "neutral",
  disabled = false,
}: {
  children: React.ReactNode;
  onClick: () => void;
  title: string;
  tone?: "neutral" | "danger" | "success";
  disabled?: boolean;
}) {
  const toneClass =
    tone === "danger"
      ? "text-destructive hover:bg-destructive/10"
      : tone === "success"
        ? "text-success hover:bg-success/10"
        : "text-muted-foreground hover:bg-secondary";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className={cn(
        "rounded-md p-1.5 transition disabled:cursor-not-allowed disabled:opacity-60",
        toneClass,
      )}
    >
      {children}
    </button>
  );
}

function VendorSelect({
  value,
  vendors,
  disabled,
  onChange,
}: {
  value: string | null;
  vendors: VendorRow[];
  disabled: boolean;
  onChange: (vendorId: string | null) => void;
}) {
  return (
    <select
      value={value ?? ""}
      onChange={(event) => onChange(event.target.value || null)}
      disabled={disabled}
      className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm disabled:cursor-not-allowed disabled:bg-secondary/60 disabled:text-muted-foreground"
    >
      <option value="">ללא ספק</option>
      {vendors.map((vendor) => (
        <option key={vendor.id} value={vendor.id}>
          {vendor.business_name}
        </option>
      ))}
    </select>
  );
}

function vendorLabel(vendorId: string | null, vendors: VendorRow[]) {
  if (!vendorId) return "ללא ספק";
  return vendors.find((vendor) => vendor.id === vendorId)?.business_name ?? "ספק לא זמין";
}

/* ============================= ACTION BUTTONS ============================= */

function ActionButtons({
  onReset,
  onPrint,
  onExport,
  readOnly,
}: {
  onReset: () => void;
  onPrint: () => void;
  onExport: () => void;
  readOnly?: boolean;
}) {
  if (readOnly) {
    return (
      <div className="no-print mt-8 flex flex-wrap justify-center gap-3">
        <button
          onClick={onPrint}
          className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-5 py-2.5 text-sm font-medium text-foreground transition hover:bg-secondary"
        >
          <Printer size={15} /> הדפסה
        </button>
      </div>
    );
  }
  return (
    <div className="no-print mt-8 flex flex-wrap justify-center gap-3">
      <button
        onClick={onReset}
        className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-5 py-2.5 text-sm font-medium text-foreground transition hover:bg-secondary"
      >
        <RefreshCw size={15} /> איפוס הכל
      </button>
      <button
        onClick={onPrint}
        className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-5 py-2.5 text-sm font-medium text-foreground transition hover:bg-secondary"
      >
        <Printer size={15} /> ייצוא ל-PDF (הדפסה)
      </button>
      <button
        onClick={onExport}
        className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-5 py-2.5 text-sm font-medium text-foreground transition hover:bg-secondary"
      >
        <Save size={15} /> שמור / ייצוא JSON
      </button>
    </div>
  );
}

/* ============================= CONFIRM DIALOG ============================= */

function ConfirmDialog({
  title,
  busy,
  message,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  title: string;
  busy: boolean;
  message: ReactNode;
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}) {
  useEffect(() => {
    if (busy) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel, busy]);

  return (
    <div
      className="no-print fixed inset-0 z-50 flex items-center justify-center bg-foreground/40 p-4 backdrop-blur-sm"
      onClick={busy ? undefined : onCancel}
    >
      <div
        className="w-full max-w-sm rounded-2xl bg-card p-6 shadow-xl ring-1 ring-border"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="font-display text-xl text-foreground">{title}</h3>
        <p className="mt-2 text-sm text-muted-foreground">{message}</p>
        <div className="mt-5 flex justify-start gap-2">
          <button
            disabled={busy}
            onClick={() => void onConfirm()}
            className="rounded-lg bg-destructive px-4 py-2 text-sm font-semibold text-destructive-foreground hover:opacity-90"
          >
            {busy ? "מוחקים..." : confirmLabel}
          </button>
          <button
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg border border-border bg-card px-4 py-2 text-sm hover:bg-secondary"
          >
            ביטול
          </button>
        </div>
      </div>
    </div>
  );
}

/* ============================= MARKET MODAL ============================= */

function MarketModal({
  covered,
  eventId,
  today,
  onClose,
  onImport,
  expectedAttending,
  totalForCost,
  totalInvited,
}: {
  covered: boolean;
  eventId: string | null;
  today: string;
  onClose: () => void;
  onImport: (items: MarketExpense[]) => Promise<boolean>;
  expectedAttending: number;
  totalForCost: number;
  totalInvited: number;
}) {
  const published = useMarketCatalog(eventId);
  const [draft, setDraft] = useState<{
    catalog: PriceCatalog | null;
    rows: MarketImportRow[];
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useMountedRef();

  // Pin both the source and the prices until this import dialog closes.
  useEffect(() => {
    if (draft || (eventId && (published.loading || published.error))) return;
    const catalog = eventId ? published.catalog : null;
    setDraft({ catalog, rows: marketImportRows(catalog, expectedAttending, totalInvited) });
  }, [
    draft,
    eventId,
    published.loading,
    published.error,
    published.catalog,
    expectedAttending,
    totalInvited,
  ]);

  useEffect(() => {
    if (covered) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !savingRef.current && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [covered, onClose]);

  // Only the upgrade dialog handles Escape. Preserve the selection behind it.
  if (covered) return null;
  const catalog = draft?.catalog;
  const dateReview = catalog && reviewCatalogDates(catalog, today);
  const changedVersion =
    draft && published.catalog && published.catalog.version !== catalog?.version;
  const rows = draft?.rows ?? [];
  const preview = prepareMarketImport(rows, totalForCost);
  const selectedCount = rows.filter((row) => row.selected).length;

  function edit(
    idx: number,
    changes: Partial<Pick<MarketImportRow, "selected" | "quantity" | "price">>,
  ) {
    setDraft(
      (current) =>
        current && {
          ...current,
          rows: current.rows.map((row, i) => (i === idx ? { ...row, ...changes } : row)),
        },
    );
  }

  async function submit() {
    if (savingRef.current || !preview.expenses.length) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await onImport(preview.expenses);
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  return (
    <div
      className="no-print fixed inset-0 z-50 flex items-stretch justify-center bg-foreground/40 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="market-import-title"
        className="flex w-full max-w-3xl flex-col overflow-hidden rounded-t-3xl bg-card shadow-2xl ring-1 ring-border sm:max-h-[90vh] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0 break-words">
            <h3 id="market-import-title" className="font-display text-xl text-foreground">
              {catalog ? "הוצאות ממחירון המערכת" : draft ? "הוצאות לדוגמה" : "הוספת הוצאות"}
            </h3>
            <p className="text-xs text-muted-foreground">
              {catalog ? (
                <>
                  מקור {catalog.source} · גרסה {catalog.version} · תאריך תוקף{" "}
                  {catalog.effectiveDate}. המחיר הראשוני הוא המחיר הטיפוסי.
                </>
              ) : draft ? (
                <>המחירים להמחשה בלבד ואינם מחירון שוק מעודכן.</>
              ) : null}{" "}
              סמנו פריטים ובדקו מחירים וכמויות לפני ההוספה.
            </p>
          </div>
          <button
            onClick={() => {
              if (!saving) onClose();
            }}
            disabled={saving}
            aria-label="סגור"
            className="rounded-full p-2 text-muted-foreground transition hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-60"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {!draft && !published.error && <p role="status">טוענים את המחירון…</p>}
          {published.error && eventId && (
            <div role="alert" className="mb-4 space-y-2 rounded-xl bg-secondary p-3 text-sm">
              <p>
                {draft
                  ? "עדכון מחירון המערכת נכשל. המחירים בחלון זה נשמרו כפי שהוצגו בפתיחה."
                  : "לא ניתן לטעון את מחירון המערכת כרגע."}
              </p>
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={() => void published.refresh()}
                  className="min-h-10 underline"
                >
                  נסו שוב
                </button>
                {!draft && (
                  <button
                    type="button"
                    onClick={() =>
                      setDraft({
                        catalog: null,
                        rows: marketImportRows(null, expectedAttending, totalInvited),
                      })
                    }
                    className="min-h-10 underline"
                  >
                    הציגו הוצאות לדוגמה
                  </button>
                )}
              </div>
            </div>
          )}
          {changedVersion && (
            <p role="status" className="mb-4 break-words rounded-xl bg-secondary p-3 text-sm">
              פורסמה גרסה {published.catalog?.version}. לבחירה מהגרסה החדשה סגרו את החלון ופתחו אותו
              שוב. ההוספה כעת תשתמש במחירים שבחלון זה.
            </p>
          )}
          {dateReview &&
            (dateReview.catalogOlderThanYear ||
              dateReview.catalogDateInFuture ||
              dateReview.itemsOlderThanYear > 0 ||
              dateReview.itemsDatedInFuture > 0) && (
              <p role="alert" className="mb-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-950">
                {(dateReview.catalogOlderThanYear || dateReview.itemsOlderThanYear > 0) &&
                  "המחירון או חלק מהפריטים עודכנו לפני יותר משנה. "}
                {(dateReview.catalogDateInFuture || dateReview.itemsDatedInFuture > 0) &&
                  "המחירון או חלק מהפריטים נושאים תאריך עתידי. "}
                בדקו שהמחירים מתאימים לפני הוספה.
              </p>
            )}
          {(Object.keys(CATEGORIES) as CategoryKey[]).map((catKey) => {
            const cat = CATEGORIES[catKey];
            if (!rows.some((row) => row.category === catKey)) return null;
            return (
              <section key={catKey} className="mb-6">
                <h4 className="mb-2 flex items-center gap-2 text-sm font-semibold text-foreground">
                  <span>{cat.emoji}</span> {cat.label}
                </h4>
                <div className={cn("overflow-hidden rounded-xl ring-1 ring-border", cat.tint)}>
                  {rows.map(
                    ({ category, selected, name, unit, quantity, price, published: item }, idx) => {
                      if (category !== catKey) return null;
                      const lineTotal = preview.subtotals[idx];
                      return (
                        <div
                          key={idx}
                          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border/60 bg-card/60 px-3 py-2.5 text-sm last:border-b-0 hover:bg-card md:flex-nowrap"
                        >
                          <label className="flex min-w-0 flex-[1_1_100%] cursor-pointer items-center gap-3 md:flex-1">
                            <input
                              type="checkbox"
                              checked={selected}
                              disabled={saving}
                              onChange={(e) => edit(idx, { selected: e.target.checked })}
                              className="size-4 shrink-0 accent-[color:var(--rose)]"
                            />
                            <span className="min-w-0 break-words text-foreground">
                              {name}
                              {item && (
                                <span className="mt-1 block text-xs text-muted-foreground">
                                  {item.region} · {item.source} · עודכן {item.updatedAt}
                                  <span className="block">
                                    טווח ל{MARKET_UNIT_LABELS[unit]} {formatILS(item.min!)}–
                                    {formatILS(item.max!)} · טיפוסי {formatILS(item.typical)}
                                  </span>
                                </span>
                              )}
                              {guestPriced(unit) && (
                                <span className="mt-1 block text-xs text-muted-foreground">
                                  מחושב לפי {totalForCost} אורחים כולל רזרבה. הסכום יתעדכן עם שינוי
                                  הכמות בתקציב.
                                </span>
                              )}
                            </span>
                          </label>
                          {editableQuantity(unit) && (
                            <label className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                              כמות
                              <input
                                type="number"
                                value={quantity}
                                disabled={saving}
                                aria-label={`כמות ${name}`}
                                onChange={(e) => edit(idx, { quantity: e.target.value })}
                                className="min-h-10 w-16 rounded-md border border-input bg-background px-2 py-1 text-center text-xs tabular-nums"
                                min={1}
                              />
                            </label>
                          )}
                          <label className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                            ₪
                            <input
                              type="number"
                              value={price}
                              aria-label={`מחיר ${name} ל${MARKET_UNIT_LABELS[unit]}`}
                              disabled={saving}
                              onChange={(e) => edit(idx, { price: e.target.value })}
                              className="min-h-10 w-24 rounded-md border border-input bg-background px-2 py-1 text-center text-xs tabular-nums"
                              min={0}
                              step="0.01"
                            />
                            <span>ל{MARKET_UNIT_LABELS[unit]}</span>
                          </label>
                          <span className="w-auto shrink-0 text-end font-semibold text-foreground tabular-nums md:w-24">
                            {lineTotal === null ? "—" : formatILS(lineTotal)}
                          </span>
                        </div>
                      );
                    },
                  )}
                </div>
              </section>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-secondary/40 px-5 py-4">
          {preview.error && (
            <p role="alert" className="w-full break-words text-sm text-destructive">
              {preview.error}
            </p>
          )}
          <div className="text-sm">
            <span className="text-muted-foreground">
              {selectedCount === 1 ? "נבחר פריט אחד" : `נבחרו ${selectedCount} פריטים`} · סה״כ{" "}
            </span>
            <span className="font-display text-lg text-foreground tabular-nums">
              {preview.total === null ? "—" : formatILS(preview.total)}
            </span>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => {
                if (!saving) onClose();
              }}
              disabled={saving}
              className="rounded-lg border border-border bg-card px-4 py-2 text-sm hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-60"
            >
              ביטול
            </button>
            <button
              onClick={() => void submit()}
              disabled={saving || !preview.expenses.length}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose px-4 py-2 text-sm font-semibold text-primary-foreground transition hover:bg-primary-deep disabled:cursor-not-allowed disabled:opacity-40"
            >
              {saving ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />} הוסף
              לטבלה
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
