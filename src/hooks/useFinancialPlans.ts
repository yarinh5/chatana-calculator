import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import type { SavedPlanTarget } from "@/lib/financial-plan-draft";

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
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      const [{ data: eventRow, error: eventError }, expenseRows] = await Promise.all([
        supabase
          .from("event_budget_plans")
          .select("event_id,amount,version,updated_at")
          .eq("event_id", eventId)
          .maybeSingle(),
        loadCompleteFinanceRows<{
          id: string;
          amount: number;
          version: number;
          updatedAt: string;
          eventId: string;
        }>(async (from, to) => {
          const { data, count, error } = await supabase
            .from("expense_budget_targets")
            .select("expense_id,amount,version,updated_at,expenses!inner(event_id)", {
              count: "exact",
            })
            .eq("expenses.event_id", eventId)
            .order("expense_id", { ascending: true })
            .range(from, to);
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

  const save = useCallback(
    async (
      key: string,
      amount: number | null,
      write: () => Promise<SavedPlanTarget | null>,
    ): Promise<boolean> => {
      if (!canEdit || !userId || !eventId || !query.data || !isCurrent()) return false;
      if (session.pending.has(key)) return false;
      session.pending.add(key);
      try {
        const row = await write();
        if (!isCurrent() || (amount !== null && !row)) return false;
        await queryClient
          .cancelQueries({ queryKey: queryKey(userId, eventId), exact: true })
          .catch(() => undefined);
        if (!isCurrent()) return false;
        queryClient.setQueryData<PlanState>(queryKey(userId, eventId), (previous) => {
          const state = previous ?? EMPTY_PLAN;
          if (key === "event") return { ...state, event: row };
          const expenses = new Map(state.expenses);
          const expenseId = key.slice("expense:".length);
          if (row) expenses.set(expenseId, row);
          else expenses.delete(expenseId);
          return { ...state, expenses };
        });
        if (key === "event") {
          void queryClient
            .invalidateQueries({ queryKey: ["budget-health-source", eventId] })
            .catch(() => undefined);
          void queryClient
            .invalidateQueries({ queryKey: ["scenario-baseline", userId, eventId, "budget"] })
            .catch(() => undefined);
        }
        void refresh().catch(() => undefined);
        return true;
      } catch {
        if (isCurrent()) void refresh().catch(() => undefined);
        return false;
      } finally {
        session.pending.delete(key);
      }
    },
    [isCurrent, session, canEdit, eventId, query.data, queryClient, refresh, userId],
  );

  const saveEvent = useCallback(
    (amount: number | null, current: SavedPlanTarget | null): Promise<boolean> => {
      if (amount === (current?.amount ?? null)) return Promise.resolve(false);
      return save("event", amount, async () => {
        if (amount === null) {
          const { data, error } = await supabase
            .from("event_budget_plans")
            .delete()
            .eq("event_id", eventId)
            .eq("version", current!.version)
            .eq("updated_at", current!.updatedAt)
            .select("event_id")
            .maybeSingle();
          if (error || !data) throw error ?? new Error("היעד השתנה או שאין הרשאה למחוק אותו");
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
        const { data, error } = await request
          .select("event_id,amount,version,updated_at")
          .maybeSingle();
        if (error || !data || data.event_id !== eventId)
          throw error ?? new Error("היעד השתנה או שאין הרשאה לשמור אותו");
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
    ): Promise<boolean> => {
      if (amount === (current?.amount ?? null)) return Promise.resolve(false);
      return save(`expense:${expenseId}`, amount, async () => {
        if (amount === null) {
          const { data, error } = await supabase
            .from("expense_budget_targets")
            .delete()
            .eq("expense_id", expenseId)
            .eq("version", current!.version)
            .eq("updated_at", current!.updatedAt)
            .select("expense_id")
            .maybeSingle();
          if (error || !data) throw error ?? new Error("היעד השתנה או שאין הרשאה למחוק אותו");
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
        const { data, error } = await request
          .select("expense_id,amount,version,updated_at")
          .maybeSingle();
        if (error || !data || data.expense_id !== expenseId)
          throw error ?? new Error("היעד השתנה או שאין הרשאה לשמור אותו");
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
    error: query.error && !query.data ? query.error : null,
    refresh,
    saveEvent,
    saveExpense,
  };
}
