import { useMemo } from "react";
import { usePlanningAudience } from "@/hooks/usePlanningAudience";
import { useDocumentRequirements } from "@/hooks/useDocumentRequirements";
import { useNotificationState } from "@/hooks/useNotificationState";
import { usePaymentNoticeSource } from "@/hooks/usePaymentNoticeSource";
import { useBudgetHealthSource } from "@/hooks/useBudgetHealthSource";
import { useTaskNoticeSource } from "@/hooks/useTaskNoticeSource";
import type { useSubscription } from "@/hooks/useSubscription";
import type { WorkspaceCapability } from "@/hooks/useWorkspace";
import { createNotices, DEFAULT_ENABLED_NOTICE_CATEGORIES } from "@/lib/notifications";
import { derivePaymentDueItems } from "@/lib/payment-notices";
import { compareBudget } from "@/lib/budget-comparison";

export function useEventNotices({
  eventId,
  userId,
  weddingDate,
  today,
  can,
  subscription,
  includeAttendance = false,
}: {
  eventId: string | null;
  userId: string | null;
  weddingDate: string | null;
  today: string;
  can: (capability: WorkspaceCapability) => boolean;
  subscription: ReturnType<typeof useSubscription>;
  includeAttendance?: boolean;
}) {
  const canViewContracts = can("documents_view") && can("vendors_view");
  const canViewBudget = can("budget_view") && can("expenses_view");
  const canViewRsvp = can("rsvp_view");
  const canViewTasks = can("tasks_view");
  const canViewPaymentNotices =
    can("expenses_view") &&
    can("payments_view") &&
    subscription.plan === "premium" &&
    !subscription.loading &&
    !subscription.error;
  const notificationState = useNotificationState(userId, eventId, subscription.canEdit);
  const audience = usePlanningAudience(eventId, userId, {
    guests: can("guests_view"),
    rsvp: canViewRsvp,
    seating: can("seating_view"),
    attendance: includeAttendance && can("wedding_day_view"),
  });
  const { seating, guests, rsvp } = audience;
  const budgetSource = useBudgetHealthSource(eventId, userId, canViewBudget);
  const paymentSource = usePaymentNoticeSource(eventId, userId, canViewPaymentNotices);
  const taskSource = useTaskNoticeSource(userId, eventId, canViewTasks);
  const documents = useDocumentRequirements(userId, eventId, canViewContracts);
  const contractSummary = canViewContracts && !documents.refreshing ? documents.summary : undefined;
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
  const budget = useMemo(() => {
    if (!canViewBudget || !budgetSource.data || budgetSource.error || budgetSource.isFetching)
      return null;
    return compareBudget(
      { status: "ready", data: budgetSource.data },
      guests.data && !guests.error && !guests.isFetching
        ? { status: "ready", data: guests.data }
        : undefined,
    );
  }, [
    canViewBudget,
    budgetSource.data,
    budgetSource.error,
    budgetSource.isFetching,
    guests.data,
    guests.error,
    guests.isFetching,
  ]);
  const stats = canViewRsvp && !rsvp.error && !rsvp.isFetching ? rsvp.data : undefined;
  const notices = createNotices({
    today,
    weddingDate,
    subscription:
      subscription.subscription && !subscription.error
        ? { status: subscription.status, expiresAt: subscription.expiresAt }
        : null,
    rsvp: stats
      ? { totalGroups: stats.groups, unansweredGroups: stats.groups - stats.respondedGroups }
      : null,
    payments: paymentProjection.items,
    tasks: taskSource.tasks,
    missingDocuments: contractSummary?.missingCount,
    documentNoticeKey: contractSummary?.noticeKey,
    budget,
    seating: seating.data,
  });
  const availableCategories = DEFAULT_ENABLED_NOTICE_CATEGORIES.filter(
    (category) =>
      (category !== "payment" || canViewPaymentNotices) &&
      (category !== "rsvp" || canViewRsvp) &&
      (category !== "task" || canViewTasks) &&
      (category !== "seating" || seating.enabled) &&
      (category !== "budget" || canViewBudget) &&
      (category !== "document" || canViewContracts),
  );
  const usesGuestCount =
    canViewBudget && budgetSource.data?.expenses.some((e) => e.meal_price !== null);
  const budgetIncomplete = !!(
    canViewBudget &&
    (budgetSource.error ||
      (budget?.kind === "unavailable" &&
        budgetSource.data?.planAmount != null &&
        budgetSource.data.expenses.length > 0))
  );
  const loadingSources =
    notificationState.loading ||
    (subscription.loading && !subscription.subscription) ||
    (canViewRsvp && (rsvp.isPending || rsvp.isFetching)) ||
    (canViewTasks && (taskSource.loading || taskSource.query.isFetching)) ||
    (canViewContracts && (documents.loading || documents.refreshing)) ||
    (canViewPaymentNotices && paymentSource.isLoading) ||
    (canViewBudget && (budgetSource.isPending || budgetSource.isFetching)) ||
    (usesGuestCount && can("guests_view") && guests.isFetching) ||
    seating.loading ||
    seating.refreshing;
  const partial = !!(
    subscription.error ||
    (canViewRsvp && rsvp.error) ||
    (canViewTasks && taskSource.error) ||
    (canViewPaymentNotices && (paymentSource.error || paymentProjection.error))
  );
  return {
    notificationState,
    notices,
    availableCategories,
    loadingSources,
    partial,
    canViewPaymentNotices,
    canViewBudget,
    canViewContracts,
    audience,
    taskSource,
    documents,
    paymentSource,
    paymentProjection,
    budgetSource,
    budgetIncomplete,
    budgetError: budgetIncomplete && budget?.kind === "unavailable" ? budget.reason : null,
  };
}
