import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import {
  samePlanRevision,
  verifiedPlanChange,
  type SavedPlanTarget,
} from "@/lib/financial-plan-draft";
import { withRequestDeadline } from "@/lib/request-deadline";

type PlanState = {
  event: SavedPlanTarget | null;
  expenses: ReadonlyMap<string, SavedPlanTarget>;
};

type TargetRow = { amount: number; version: number };
type ExpenseTargetRow = TargetRow & {
  expense_id: string;
  updated_at: string;
  expenses: { event_id: string };
};

const EMPTY_PLAN: PlanState = { event: null, expenses: new Map() };

type SaveResult = "saved" | "verified" | "unconfirmed" | "rejected";

function targetFor(plan: PlanState, key: string) {
  return key === "event" ? plan.event : (plan.expenses.get(key.slice("expense:".length)) ?? null);
}

const queryKey = (userId: string | null, eventId: string | null) =>
  ["financial-plans", userId ?? "anonymous", eventId ?? "none"] as const;

export function useFinancialPlans(
  eventId: string,
  access: "edit" | "view" | "paused",
  enabled = true,
) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  const canEdit = enabled && access === "edit";
  // Pause writes during a subscription check. Only confirmed access changes end a draft.
  const editable = enabled && access !== "view";
  const session = useMemo(
    () => ({ eventId, userId, editable, pending: new Set<string>() }),
    [eventId, userId, editable],
  );
  const activeSession = useRef<typeof session | null>(null);
  useLayoutEffect(() => {
    activeSession.current = session;
    return () => {
      activeSession.current = null;
    };
  }, [session]);
  const isCurrent = useCallback(() => activeSession.current === session, [session]);

  const query = useQuery<PlanState, Error>({
    queryKey: queryKey(userId, eventId),
    enabled: enabled && !!eventId && !!userId,
    retry: false,
    networkMode: "always",
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      const [{ data: eventRow, error: eventError }, expenseRows] = await Promise.all([
        withRequestDeadline(
          (request) =>
            supabase
              .from("event_budget_plans")
              .select("event_id,amount,version,updated_at")
              .eq("event_id", eventId)
              .abortSignal(request)
              .maybeSingle(),
          signal,
        ),
        loadCompleteFinanceRows<{
          id: string;
          amount: number;
          version: number;
          updatedAt: string;
          eventId: string;
        }>(async (from, to) => {
          const { data, count, error } = await withRequestDeadline(
            (request) =>
              supabase
                .from("expense_budget_targets")
                .select("expense_id,amount,version,updated_at,expenses!inner(event_id)", {
                  count: "exact",
                })
                .eq("expenses.event_id", eventId)
                .order("expense_id", { ascending: true })
                .range(from, to)
                .abortSignal(request),
            signal,
          );
          return {
            data:
              (data as ExpenseTargetRow[] | null)?.map((row) => ({
                id: row.expense_id,
                updatedAt: row.updated_at,
                amount: row.amount,
                version: row.version,
                eventId: row.expenses.event_id,
              })) ?? null,
            count,
            error,
          };
        }),
      ]);
      if (eventError) throw eventError;
      if (eventRow && eventRow.event_id !== eventId) throw new Error("יעד האירוע אינו תואם");
      if (expenseRows.some((row) => row.eventId !== eventId))
        throw new Error("יעד הוצאה אינו תואם לאירוע");
      return {
        event: eventRow
          ? { amount: eventRow.amount, version: eventRow.version, updatedAt: eventRow.updated_at }
          : null,
        expenses: new Map(
          expenseRows.map((row) => [
            row.id,
            { amount: row.amount, version: row.version, updatedAt: row.updatedAt },
          ]),
        ),
      };
    },
  });

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKey(userId, eventId) });
  }, [eventId, queryClient, userId]);

  const syncBudget = useCallback(() => {
    for (const key of [
      ["budget-health-source", eventId, userId],
      ["scenario-baseline", userId, eventId, "budget"],
    ]) {
      const filter = { queryKey: key };
      // A first read with no cached data can predate a save. Invalidation alone reuses it.
      if (queryClient.isFetching(filter)) void queryClient.cancelQueries(filter);
      void queryClient.invalidateQueries(filter);
    }
  }, [eventId, queryClient, userId]);

  const lastTarget = useRef<{
    eventId: string;
    userId: string;
    amount: number | null | undefined;
  } | null>(null);
  useEffect(() => {
    const last = lastTarget.current;
    if (!enabled || !userId || (!query.data && !query.error)) return;
    // A failed read leaves the amount unknown. The first recovery must also update
    // the dashboard, even if there was no previously loaded plan to compare with.
    const amount = query.error ? undefined : (query.data?.event?.amount ?? null);
    lastTarget.current = { eventId, userId, amount };
    if (
      amount !== undefined &&
      last?.eventId === eventId &&
      last.userId === userId &&
      last.amount !== amount
    )
      syncBudget();
  }, [enabled, eventId, userId, query.data, query.error, syncBudget]);

  const { refetch } = query;

  const save = useCallback(
    async (
      key: string,
      amount: number | null,
      base: SavedPlanTarget | null,
      write: (signal: AbortSignal) => Promise<SavedPlanTarget | null | "rejected" | "unconfirmed">,
    ): Promise<SaveResult> => {
      if (!canEdit || !userId || !eventId || !query.data || query.error || !isCurrent())
        return "rejected";
      if (session.pending.has(key)) return "rejected";
      session.pending.add(key);
      try {
        const cacheKey = queryKey(userId, eventId);
        const before = queryClient.getQueryState(cacheKey)?.dataUpdateCount;
        const row = await withRequestDeadline(write).catch(() => "unconfirmed" as const);
        if (!isCurrent()) return "rejected";
        if (row === "rejected") {
          void refresh();
          return "rejected";
        }
        // Two absent rows have no revision to compare. A read during INSERT could
        // already reflect a partner deleting it. Verify without replaying the write.
        const duringInsert =
          base === null && queryClient.getQueryState(cacheKey)?.dataUpdateCount !== before;
        if (row === "unconfirmed" || duringInsert) {
          const latest = await refetch({ throwOnError: true }).catch(() => null);
          if (!isCurrent()) return "unconfirmed";
          if (!latest?.isSuccess) {
            if (key === "event") syncBudget();
            return "unconfirmed";
          }
          const stored = targetFor(latest.data, key);
          if (row !== "unconfirmed") return samePlanRevision(stored, row) ? "saved" : "unconfirmed";
          return verifiedPlanChange(base, amount, stored) ? "verified" : "unconfirmed";
        }
        await queryClient.cancelQueries({ queryKey: cacheKey, exact: true }).catch(() => undefined);
        if (!isCurrent()) return "rejected";
        const current = queryClient.getQueryData<PlanState>(cacheKey);
        if (!current || !samePlanRevision(targetFor(current, key), base)) {
          // A newer read may already include another editor's change.
          void refresh();
          return current && samePlanRevision(targetFor(current, key), row)
            ? "saved"
            : "unconfirmed";
        }
        queryClient.setQueryData<PlanState>(cacheKey, (previous) => {
          const state = previous ?? EMPTY_PLAN;
          if (key === "event") return { ...state, event: row };
          const expenses = new Map(state.expenses);
          const expenseId = key.slice("expense:".length);
          if (row) expenses.set(expenseId, row);
          else expenses.delete(expenseId);
          return { ...state, expenses };
        });
        void refresh().catch(() => undefined);
        return "saved";
      } finally {
        session.pending.delete(key);
      }
    },
    [
      isCurrent,
      session,
      canEdit,
      eventId,
      query.data,
      query.error,
      queryClient,
      refresh,
      refetch,
      syncBudget,
      userId,
    ],
  );

  const saveEvent = useCallback(
    (amount: number | null, current: SavedPlanTarget | null): Promise<SaveResult> => {
      if (amount === (current?.amount ?? null)) return Promise.resolve("rejected");
      return save("event", amount, current, async (signal) => {
        if (amount === null) {
          const { data, error, status } = await supabase
            .from("event_budget_plans")
            .delete()
            .eq("event_id", eventId)
            .eq("version", current!.version)
            .eq("updated_at", current!.updatedAt)
            .select("event_id")
            .abortSignal(signal)
            .maybeSingle();
          if (status === 0 || status >= 500) return "unconfirmed";
          if (error || data?.event_id !== eventId) return "rejected";
          return null;
        }
        const request = current
          ? supabase
              .from("event_budget_plans")
              .update({ amount })
              .eq("event_id", eventId)
              .eq("version", current.version)
              .eq("updated_at", current.updatedAt)
          : supabase.from("event_budget_plans").insert({ event_id: eventId, amount });
        const { data, error, status } = await request
          .select("event_id,amount,version,updated_at")
          .abortSignal(signal)
          .maybeSingle();
        if (status === 0 || status >= 500) return "unconfirmed";
        if (error || data?.event_id !== eventId || data.amount !== amount) return "rejected";
        return { amount: data.amount, version: data.version, updatedAt: data.updated_at };
      });
    },
    [eventId, save],
  );

  const saveExpense = useCallback(
    (
      expenseId: string,
      amount: number | null,
      current: SavedPlanTarget | null,
    ): Promise<SaveResult> => {
      if (amount === (current?.amount ?? null)) return Promise.resolve("rejected");
      return save(`expense:${expenseId}`, amount, current, async (signal) => {
        if (amount === null) {
          const { data, error, status } = await supabase
            .from("expense_budget_targets")
            .delete()
            .eq("expense_id", expenseId)
            .eq("version", current!.version)
            .eq("updated_at", current!.updatedAt)
            .select("expense_id")
            .abortSignal(signal)
            .maybeSingle();
          if (status === 0 || status >= 500) return "unconfirmed";
          if (error || data?.expense_id !== expenseId) return "rejected";
          return null;
        }
        const request = current
          ? supabase
              .from("expense_budget_targets")
              .update({ amount })
              .eq("expense_id", expenseId)
              .eq("version", current.version)
              .eq("updated_at", current.updatedAt)
          : supabase.from("expense_budget_targets").insert({ expense_id: expenseId, amount });
        const { data, error, status } = await request
          .select("expense_id,amount,version,updated_at")
          .abortSignal(signal)
          .maybeSingle();
        if (status === 0 || status >= 500) return "unconfirmed";
        if (error || data?.expense_id !== expenseId || data.amount !== amount) return "rejected";
        return { amount: data.amount, version: data.version, updatedAt: data.updated_at };
      });
    },
    [save],
  );

  return {
    isCurrent,
    canEdit,
    plan: query.data ?? EMPTY_PLAN,
    loading: query.isLoading && !query.data,
    refreshing: query.isFetching && !!query.data,
    error: query.error,
    refresh,
    saveEvent,
    saveExpense,
  };
}
