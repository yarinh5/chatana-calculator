import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { parseSeatingLayouts, type SavedSeatingLayout } from "@/lib/seating-persistence";

const keyFor = (userId: string | null, eventId: string | null) =>
  ["active-seating-layout", userId ?? "anonymous", eventId ?? "none"] as const;

export function useActiveSeatingLayout(
  eventId: string | null,
  userId: string | null,
  enabled: boolean,
) {
  const active = enabled && !!eventId && !!userId;
  const query = useQuery<SavedSeatingLayout[], Error>({
    queryKey: keyFor(userId, eventId),
    enabled: active,
    queryFn: async ({ signal }) => {
      if (!active || !eventId) throw new Error("אין אירוע פעיל");
      const { data, error } = await supabase
        .rpc("list_seating_layouts", { _event_id: eventId })
        .eq("is_active", true)
        .abortSignal(signal);
      if (error) throw error;
      return parseSeatingLayouts(data, eventId);
    },
    refetchOnWindowFocus: true,
    refetchInterval: active ? 60_000 : false,
  });

  const refresh = useCallback(async (): Promise<boolean> => {
    if (!active) return false;
    try {
      const result = await query.refetch();
      return !result.isError && result.data !== undefined;
    } catch {
      return false;
    }
  }, [active, query]);

  // A failed background refresh invalidates reception guidance even with cached data.
  const available = active && !query.isFetching && !query.isPending && !query.error && !!query.data;
  return {
    available,
    loading: active && query.isPending,
    refreshing: active && query.isRefetching,
    error: active ? query.error : null,
    activeLayout: available ? (query.data.find((row) => row.isActive) ?? null) : null,
    refresh,
  };
}
