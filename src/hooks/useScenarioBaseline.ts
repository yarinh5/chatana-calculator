import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { prefersGuestList } from "@/lib/guest-count-source";
import { supabase } from "@/integrations/supabase/client";
import { waitForGuestSettingsSave } from "@/hooks/useGuestSettings";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import {
  buildScenarioBaseline,
  type ScenarioExpense,
  type ScenarioGroup,
  type ScenarioSettings,
  type ScenarioSource,
} from "@/lib/scenario-baseline";

type Permissions = {
  budgetView: boolean;
  expensesView: boolean;
  guestsView: boolean;
  vendorsView: boolean;
  attendanceView: boolean;
};

function source<T>(
  enabled: boolean,
  query: { data: T | undefined; isPending: boolean; error: Error | null },
): ScenarioSource<T> {
  if (!enabled) return { status: "unavailable", reason: "אין הרשאת צפייה במקור הזה" };
  if (query.error) return { status: "unavailable", reason: "טעינת המקור נכשלה" };
  if (query.isPending || query.data === undefined)
    return { status: "unavailable", reason: "המקור עדיין נטען" };
  return { status: "ready", data: query.data };
}

/** Data is isolated by user, event and capability. Query keys prevent cross-workspace responses. */
export function useScenarioBaseline(
  userId: string | null,
  eventId: string | null,
  permissions: Permissions,
) {
  const queryClient = useQueryClient();
  const prefix = ["scenario-baseline", userId, eventId] as const;
  const canLoad = !!userId && !!eventId && permissions.budgetView;
  const settingsEnabled = canLoad;
  const expensesEnabled = canLoad && permissions.expensesView;
  // Use the same source the calculator selected on this device. Actual arrivals
  // remain independent of the forecast, even when planning with a manual count.
  const [preferList] = useState(prefersGuestList);
  const groupsEnabled =
    canLoad && permissions.guestsView && (preferList || permissions.attendanceView);

  const budget = useQuery<number | null, Error>({
    queryKey: [...prefix, "budget"],
    enabled: canLoad,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const { data, error } = await supabase
        .from("event_budget_plans")
        .select("event_id,amount")
        .eq("event_id", eventId)
        .maybeSingle();
      if (error) throw error;
      if (data && data.event_id !== eventId) throw new Error("Mismatched event budget");
      return data?.amount ?? null;
    },
  });

  const settings = useQuery<ScenarioSettings | null, Error>({
    queryKey: [...prefix, "settings"],
    enabled: settingsEnabled,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      await waitForGuestSettingsSave(userId, eventId);
      const { data, error } = await supabase
        .from("guest_settings")
        .select("total_invited,attendance_rate,reserve,avg_envelope_price")
        .eq("event_id", eventId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
  });

  const expenses = useQuery<ScenarioExpense[], Error>({
    queryKey: [
      ...prefix,
      "expenses",
      permissions.vendorsView ? "with-vendor-links" : "without-vendor-links",
    ],
    enabled: expensesEnabled,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      return loadCompleteFinanceRows<ScenarioExpense>(async (from, to) => {
        const result = permissions.vendorsView
          ? await supabase
              .from("expenses")
              .select("id,price,meal_price,vendor_id", { count: "exact" })
              .eq("event_id", eventId)
              .order("id")
              .range(from, to)
          : await supabase
              .from("expenses")
              .select("id,price,meal_price", { count: "exact" })
              .eq("event_id", eventId)
              .order("id")
              .range(from, to);
        return {
          count: result.count,
          error: result.error,
          data:
            result.data?.map((row) => ({
              id: row.id,
              price: row.price,
              meal_price: row.meal_price,
              ...(permissions.vendorsView && "vendor_id" in row
                ? {
                    vendor_id:
                      typeof row.vendor_id === "string" || row.vendor_id === null
                        ? row.vendor_id
                        : undefined,
                  }
                : {}),
            })) ?? null,
        };
      });
    },
  });

  const groups = useQuery<ScenarioGroup[], Error>({
    queryKey: [...prefix, "groups", permissions.attendanceView ? "with-attendance" : "counts-only"],
    enabled: groupsEnabled,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      if (permissions.attendanceView) {
        const rows = await loadCompleteGuestRows<{
          id: string;
          group_size: number | null;
          arrived: boolean | null;
          arrived_count: number | null;
          can_view_attendance: boolean;
        }>((from, to) =>
          supabase
            .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
            .select("id,group_size,arrived,arrived_count,can_view_attendance")
            .order("id")
            .range(from, to),
        );
        return rows.map(({ group_size, arrived, arrived_count, can_view_attendance }) => ({
          group_size,
          arrived,
          arrived_count,
          can_view_attendance,
        }));
      }
      const rows = await loadCompleteGuestRows<{ id: string; group_size: number | null }>(
        (from, to) =>
          supabase
            .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
            .select("id,group_size")
            .order("id")
            .range(from, to),
      );
      return rows.map(({ group_size }) => ({ group_size }));
    },
  });

  const baseline = buildScenarioBaseline({
    budget: source(canLoad, budget),
    settings: source(settingsEnabled, settings),
    expenses: source(expensesEnabled, expenses),
    groups: source(groupsEnabled, groups),
    attendanceAllowed: permissions.attendanceView,
    preferList,
    allowSettingsWhenGroupsUnavailable: !permissions.guestsView,
  });
  const loading = [
    canLoad && budget.isPending,
    settingsEnabled && settings.isPending,
    expensesEnabled && expenses.isPending,
    groupsEnabled && groups.isPending,
  ].some(Boolean);
  const refreshing =
    [budget.isFetching, settings.isFetching, expenses.isFetching, groups.isFetching].some(
      Boolean,
    ) && !loading;
  const errors = [
    canLoad && budget.error,
    settingsEnabled && settings.error,
    expensesEnabled && expenses.error,
    groupsEnabled && groups.error,
  ].filter(Boolean);
  const refresh = async () => {
    if (!canLoad) return;
    await queryClient.invalidateQueries({ queryKey: prefix });
  };

  return { baseline, loading, refreshing, error: errors.length > 0, refresh };
}
