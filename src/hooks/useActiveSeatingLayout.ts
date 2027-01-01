import { useCallback } from "react";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { Json } from "@/integrations/supabase/types";
import {
  parseSeatingLayouts,
  parseSeatingSave,
  type SavedSeatingLayout,
} from "@/lib/seating-persistence";
import {
  addReceptionPlaces,
  matchesReceptionSave,
  type ReceptionAssignment,
} from "@/lib/reception-assignment";
import { newSecureUuid } from "@/lib/secure-uuid";
import { withRequestDeadline } from "@/lib/request-deadline";

export type AssignReceptionPlaces = (
  request: ReceptionAssignment,
) => Promise<"saved" | "saved_stale" | "conflict" | "unverified" | "forbidden">;

const keyFor = (userId: string | null, eventId: string | null) =>
  ["active-seating-layout", userId ?? "anonymous", eventId ?? "none"] as const;

export function useActiveSeatingLayout(
  eventId: string | null,
  userId: string | null,
  enabled: boolean,
) {
  const client = useQueryClient();
  const active = enabled && !!eventId && !!userId;
  const query = useQuery<SavedSeatingLayout[], Error>({
    queryKey: keyFor(userId, eventId),
    enabled: active,
    // End an offline verification now instead of pausing the open seating dialog.
    networkMode: "always",
    retry: false,
    refetchOnReconnect: true,
    queryFn: async ({ signal }) => {
      if (!active || !eventId) throw new Error("אין אירוע פעיל");
      if (!onlineManager.isOnline()) throw new Error("אין חיבור לרשת");
      const { data, error } = await withRequestDeadline(
        (request) =>
          supabase
            .rpc("list_seating_layouts", { _event_id: eventId })
            .eq("is_active", true)
            .abortSignal(request),
        signal,
      );
      if (error) throw error;
      return parseSeatingLayouts(data, eventId);
    },
    refetchOnWindowFocus: true,
    refetchInterval: active ? 60_000 : false,
  });

  // An empty, verified room (null) differs from an unavailable read (undefined).
  const refreshLayout = useCallback(async () => {
    if (!active) return undefined;
    try {
      const result = await query.refetch();
      if (!result.isSuccess || result.fetchStatus !== "idle") return undefined;
      return result.data.find((layout) => layout.isActive) ?? null;
    } catch {
      return undefined;
    }
  }, [active, query]);
  const refresh = useCallback(async () => (await refreshLayout()) !== undefined, [refreshLayout]);

  // A pending refresh can still have the previous plan in the cache.
  const available = active && query.fetchStatus === "idle" && query.isSuccess && !!query.data;
  const activeLayout = available ? (query.data?.find((row) => row.isActive) ?? null) : null;

  const assignPlaces: AssignReceptionPlaces = async (request) => {
    if (
      !activeLayout ||
      !eventId ||
      !userId ||
      activeLayout.eventId !== eventId ||
      activeLayout.id !== request.layoutId ||
      activeLayout.version !== request.version
    ) {
      return "conflict";
    }
    const id = newSecureUuid();
    const plan = addReceptionPlaces(activeLayout, request, id);
    let acknowledged = false;
    let conflict = false;
    let forbidden = false;
    try {
      const { data, error } = await withRequestDeadline((signal) =>
        supabase
          .rpc("save_seating_layout", {
            _event_id: eventId,
            _layout_id: activeLayout.id,
            _name: activeLayout.name,
            _expected_version: activeLayout.version,
            _plan: JSON.parse(JSON.stringify(plan)) as Json,
            _activate: false,
          })
          .abortSignal(signal),
      );
      if (error) {
        conflict = error.code === "PT409" || error.message === "SEATING_LAYOUT_NOT_FOUND";
        forbidden = error.code === "42501";
      } else {
        const saved = parseSeatingSave(data);
        acknowledged = saved.id === activeLayout.id && saved.version === activeLayout.version + 1;
      }
    } catch {
      // A dropped response can follow a committed write. Never replay a seating edit automatically.
    }

    // Refetch this event only, even if the operator switched workspaces while saving.
    const key = keyFor(userId, eventId);
    try {
      await client.invalidateQueries({ queryKey: key, exact: true }, { throwOnError: true });
    } catch {
      // An acknowledged edit remains committed even if the current plan cannot be displayed.
    }
    const state = client.getQueryState<SavedSeatingLayout[]>(key);
    const current =
      state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated
        ? state.data?.find((layout) => layout.isActive)
        : undefined;
    if (forbidden) return "forbidden";
    if (matchesReceptionSave(current, request, id)) return "saved";
    if (acknowledged) return "saved_stale";
    if (
      conflict ||
      (current && (current.id !== request.layoutId || current.version !== request.version))
    )
      return "conflict";
    return "unverified";
  };

  return {
    available,
    loading: active && query.isPending,
    refreshing: active && query.isRefetching,
    error: active ? query.error : null,
    activeLayout,
    assignPlaces,
    refresh,
    refreshLayout,
  };
}
