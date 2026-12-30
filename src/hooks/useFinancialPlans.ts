import { useCallback, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";

export type SavedPlanTarget = { amount: number; version: number; updatedAt?: string };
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

export function useFinancialPlans(eventId: string, canEdit: boolean, enabled = true) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  const lifecycle = useRef({ eventId, userId, version: 0, mounted: true });
  const pending = useRef(new Set<string>());
  if (lifecycle.current.eventId !== eventId || lifecycle.current.userId !== userId) {
    lifecycle.current = {
      eventId,
      userId,
      version: lifecycle.current.version + 1,
      mounted: true,
    };
  }

  useEffect(() => {
    lifecycle.current.mounted = true;
    return () => {
      lifecycle.current.mounted = false;
      lifecycle.current.version += 1;
    };
  }, []);

  const active = useCallback(
    (version: number) =>
      lifecycle.current.mounted &&
      lifecycle.current.version === version &&
      lifecycle.current.eventId === eventId &&
      lifecycle.current.userId === userId,
    [eventId, userId],
  );

  const query = useQuery<PlanState, Error>({
    queryKey: queryKey(userId, eventId),
    enabled: enabled && !!eventId && !!userId,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      const [{ data: eventRow, error: eventError }, expenseRows] = await Promise.all([
        supabase
          .from("event_budget_plans")
          .select("event_id,amount,version")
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
        event: eventRow ? { amount: eventRow.amount, version: eventRow.version } : null,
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
      if (!canEdit || !userId || !eventId || !query.data) return false;
      if (pending.current.has(key)) return false;
      const version = lifecycle.current.version;
      pending.current.add(key);
      try {
        const row = await write();
        if (!active(version) || (amount !== null && !row)) return false;
        await queryClient
          .cancelQueries({ queryKey: queryKey(userId, eventId), exact: true })
          .catch(() => undefined);
        if (!active(version)) return false;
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
        if (active(version)) void refresh().catch(() => undefined);
        return false;
      } finally {
        pending.current.delete(key);
      }
    },
    [active, canEdit, eventId, query.data, queryClient, refresh, userId],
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
          : supabase.from("event_budget_plans").insert({ event_id: eventId, amount });
        const { data, error } = await request.select("event_id,amount,version").maybeSingle();
        if (error || !data || data.event_id !== eventId)
          throw error ?? new Error("היעד השתנה או שאין הרשאה לשמור אותו");
        return { amount: data.amount, version: data.version };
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
    plan: query.data ?? EMPTY_PLAN,
    loading: query.isLoading && !query.data,
    refreshing: query.isFetching && !!query.data,
    error: query.error && !query.data ? query.error : null,
    refresh,
    saveEvent,
    saveExpense,
  };
}
