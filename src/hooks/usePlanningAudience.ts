import { useMemo } from "react";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useActiveSeatingLayout } from "@/hooks/useActiveSeatingLayout";
import { summarizeInvitationGroups } from "@/lib/dashboard-overview";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import { loadCompleteRsvpRows } from "@/lib/rsvp-pagination";
import { withRequestDeadline } from "@/lib/request-deadline";
import { calculateRsvpStats } from "@/lib/rsvp";
import { summarizeActiveSeating } from "@/lib/seating-overview";
import { recordedArrivals } from "@/lib/wedding-day";

// Reception only needs these four RSVP fields, never notes or contact details.
export function usePlanningRsvp(eventId: string | null, userId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["planning-audience", userId, eventId, "rsvp"],
    enabled: !!eventId && !!userId && enabled,
    networkMode: "always",
    retry: false,
    refetchOnReconnect: true,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async ({ signal: parent }) => {
      if (!eventId) throw new Error("Missing event");
      if (!onlineManager.isOnline()) throw new Error("אין חיבור לרשת");
      const rows = await loadCompleteRsvpRows((from, to) => {
        const page = supabase
          .rpc("list_workspace_rsvps", { _event_id: eventId }, { count: "exact" })
          .select("guest_id,group_size,status,confirmed_count")
          .order("guest_id")
          .range(from, to);
        return withRequestDeadline((signal) => page.abortSignal(signal), parent);
      });
      return { rows, summary: calculateRsvpStats(rows) };
    },
  });
}

// Both pages use the same authorized, paginated snapshots. No names or contact
// details are required for seating totals, meal estimates or RSVP reminders.
export function usePlanningGuests(
  eventId: string | null,
  userId: string | null,
  enabled: boolean,
  attendance: boolean,
) {
  const guests = useQuery({
    queryKey: ["planning-audience", userId, eventId, "guests", attendance],
    enabled: !!eventId && !!userId && enabled,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      if (!eventId) throw new Error("Missing event");
      const page = (from: number, to: number) =>
        supabase
          .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
          .order("id")
          .range(from, to)
          .abortSignal(signal);
      if (attendance) {
        const rows = await loadCompleteGuestRows((from, to) =>
          page(from, to).select("id,group_size,arrived,arrived_count,can_view_attendance"),
        );
        return {
          rows,
          summary: summarizeInvitationGroups(rows),
          arrivedCount: recordedArrivals(rows),
        };
      }
      const rows = await loadCompleteGuestRows((from, to) =>
        page(from, to).select("id,group_size"),
      );
      return { rows, summary: summarizeInvitationGroups(rows), arrivedCount: null };
    },
  });

  return {
    rows: enabled ? guests.data?.rows : undefined,
    counts: {
      data: enabled ? guests.data?.summary : undefined,
      arrivedCount: enabled && attendance ? (guests.data?.arrivedCount ?? null) : null,
      error: guests.error,
      isFetching: guests.isFetching,
      isPending: guests.isPending,
      refetch: guests.refetch,
    },
  };
}

export function usePlanningAudience(
  eventId: string | null,
  userId: string | null,
  permissions: { guests: boolean; rsvp: boolean; seating: boolean; attendance: boolean },
) {
  const { rows, counts: guests } = usePlanningGuests(
    eventId,
    userId,
    permissions.guests,
    permissions.attendance,
  );
  const rsvp = usePlanningRsvp(eventId, userId, permissions.rsvp);

  const enabled = !!eventId && !!userId && permissions.seating && permissions.guests;
  const layout = useActiveSeatingLayout(eventId, userId, enabled);
  const loading =
    enabled && (layout.loading || guests.isPending || (permissions.rsvp && rsvp.isPending));
  const refreshing =
    enabled &&
    !loading &&
    (layout.refreshing || guests.isFetching || (permissions.rsvp && rsvp.isFetching));
  const sourceFailed = !!(layout.error || guests.error || (permissions.rsvp && rsvp.error));
  const projection = useMemo(() => {
    if (!enabled || loading || refreshing) return { data: undefined, error: null };
    if (sourceFailed || !layout.available || !rows || (permissions.rsvp && !rsvp.data))
      return { data: undefined, error: new Error("טעינת נתוני ההושבה נכשלה.") };
    if (!layout.activeLayout) return { data: null, error: null };
    try {
      const data = summarizeActiveSeating(
        layout.activeLayout,
        rows,
        permissions.rsvp ? rsvp.data!.rows : null,
      );
      return { data, error: null };
    } catch {
      return {
        data: undefined,
        error: new Error("הסקיצה, המוזמנים או אישורי ההגעה אינם תואמים. נסו לרענן."),
      };
    }
  }, [
    enabled,
    loading,
    refreshing,
    sourceFailed,
    layout.available,
    layout.activeLayout,
    rows,
    rsvp.data,
    permissions.rsvp,
  ]);

  return {
    guests,
    rsvp: {
      data: permissions.rsvp ? rsvp.data?.summary : undefined,
      error: rsvp.error,
      isFetching: rsvp.isFetching,
      isPending: rsvp.isPending,
    },
    seating: {
      ...projection,
      enabled,
      loading,
      refreshing,
      refresh: () =>
        enabled &&
        Promise.all([
          layout.refresh(),
          guests.refetch(),
          ...(permissions.rsvp ? [rsvp.refetch()] : []),
        ]),
    },
  };
}
