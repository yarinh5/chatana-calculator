import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  PLAN_CONFIG,
  currentExpiry,
  daysRemaining as getDaysRemaining,
  deriveStatus,
  nextSubscriptionClockTickMs,
  type SubscriptionRow,
  type SubscriptionStatus,
} from "@/lib/subscription";

type SubscriptionData = {
  subscription: SubscriptionRow | null;
  expenseCount: number;
};

export type SubscriptionState = {
  subscription: SubscriptionRow | null;
  plan: string | null;
  status: SubscriptionStatus;
  expiresAt: string | null;
  daysRemaining: number;
  isTrialActive: boolean;
  isPremiumActive: boolean;
  isExpired: boolean;
  canEdit: boolean;
  expenseLimit: number | null;
  currentExpenseCount: number;
  canAddExpense: boolean;
  canUsePayments: boolean;
  canUseAttendance: boolean;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
};

export const subscriptionQueryKey = (
  eventId: string | null | undefined,
  includeExpenseCount = true,
) => ["subscription", eventId, includeExpenseCount ? "with-expense-count" : "status-only"] as const;

export function useSubscription(
  eventId: string | null | undefined,
  options: { includeExpenseCount?: boolean } = {},
): SubscriptionState {
  const queryClient = useQueryClient();
  const includeExpenseCount = options.includeExpenseCount ?? true;
  const [clockNow, setClockNow] = useState(Date.now);

  const query = useQuery<SubscriptionData, Error>({
    queryKey: subscriptionQueryKey(eventId, includeExpenseCount),
    enabled: !!eventId,
    refetchOnWindowFocus: true,
    // An admin can change the plan while a collaborator is on a non-budget screen.
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!eventId) return { subscription: null, expenseCount: 0 };

      const subscriptionQuery = supabase
        .from("subscriptions")
        .select(
          "id,event_id,plan,trial_started_at,trial_expires_at,premium_started_at,premium_expires_at",
        )
        .eq("event_id", eventId)
        .maybeSingle();

      // GET with limit 0 returns the exact count without returning expense rows.
      // Local PostgREST 14.10 closes HEAD connections without notifying the gateway.
      const [subscriptionResult, expenseCountResult] = await Promise.all([
        subscriptionQuery,
        includeExpenseCount
          ? supabase
              .from("expenses")
              .select("id", { count: "exact" })
              .eq("event_id", eventId)
              .limit(0)
          : Promise.resolve({ count: 0, error: null }),
      ]);

      if (subscriptionResult.error) throw subscriptionResult.error;
      if (expenseCountResult.error) throw expenseCountResult.error;

      return {
        subscription: (subscriptionResult.data as SubscriptionRow | null) ?? null,
        expenseCount: expenseCountResult.count ?? 0,
      };
    },
  });

  const refresh = useCallback(async () => {
    if (!eventId) return;
    await queryClient.invalidateQueries({
      queryKey: subscriptionQueryKey(eventId, includeExpenseCount),
    });
  }, [eventId, includeExpenseCount, queryClient]);

  const expiry = currentExpiry(query.data?.subscription ?? null);
  useEffect(() => {
    const advanceClock = () => setClockNow(Date.now());
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") advanceClock();
    };
    const delay = nextSubscriptionClockTickMs(expiry);
    const timeout = delay === null ? null : window.setTimeout(advanceClock, delay);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      if (timeout !== null) window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [expiry, clockNow]);

  return useMemo<SubscriptionState>(() => {
    const subscription = query.data?.subscription ?? null;
    const currentExpenseCount = query.data?.expenseCount ?? 0;
    const now = Math.max(Date.now(), clockNow);
    const status = deriveStatus(subscription, now);
    const expiresAt = currentExpiry(subscription);
    const remainingDays = getDaysRemaining(expiresAt, now);
    const isTrialActive = status === "trial_active";
    const isPremiumActive = status === "premium_active";
    const isExpired = status === "trial_expired" || status === "premium_expired";
    const canEdit = !query.isLoading && !query.error && (isTrialActive || isPremiumActive);
    const expenseLimit = isTrialActive ? PLAN_CONFIG.trialExpenseLimit : null;

    return {
      subscription,
      plan: subscription?.plan ?? null,
      status,
      expiresAt,
      daysRemaining: remainingDays,
      isTrialActive,
      isPremiumActive,
      isExpired,
      canEdit,
      expenseLimit,
      currentExpenseCount,
      canAddExpense:
        canEdit && (isPremiumActive || currentExpenseCount < PLAN_CONFIG.trialExpenseLimit),
      canUsePayments: canEdit && isPremiumActive,
      canUseAttendance: canEdit && isPremiumActive,
      loading: query.isLoading,
      error: query.error ?? null,
      refresh,
    };
  }, [query.data, query.error, query.isLoading, refresh, clockNow]);
}
