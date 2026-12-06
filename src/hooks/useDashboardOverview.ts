import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  allOverviewRows,
  summarizeInvitationGroups,
  summarizeVendorCounts,
} from "@/lib/dashboard-overview";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import { loadCompleteRsvpRows } from "@/lib/rsvp-pagination";
import { calculateRsvpStats } from "@/lib/rsvp";
import { summarizeGifts } from "@/lib/gifts";

type OverviewPermissions = {
  guests: boolean;
  rsvp: boolean;
  vendors: boolean;
  gifts: boolean;
  tasks: boolean;
};

export function useDashboardOverview(
  eventId: string | null,
  userId: string | null,
  permissions: OverviewPermissions,
) {
  const guests = useQuery({
    queryKey: ["dashboard-overview", userId, eventId, "guests"],
    enabled: !!eventId && !!userId && permissions.guests,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const rows = await loadCompleteGuestRows((from, to) =>
        supabase
          .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
          .select("id,group_size")
          .order("id")
          .range(from, to),
      );
      return summarizeInvitationGroups(rows);
    },
  });

  const rsvp = useQuery({
    queryKey: ["dashboard-overview", userId, eventId, "rsvp"],
    enabled: !!eventId && !!userId && permissions.rsvp,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const rows = await loadCompleteRsvpRows((from, to) =>
        supabase
          .rpc("list_workspace_rsvps", { _event_id: eventId }, { count: "exact" })
          .select("guest_id,group_size,status,confirmed_count")
          .order("guest_id")
          .range(from, to),
      );
      return calculateRsvpStats(rows);
    },
  });

  const vendors = useQuery({
    queryKey: ["dashboard-overview", userId, eventId, "vendors"],
    enabled: !!eventId && !!userId && permissions.vendors,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const counts = await Promise.all(
        ([null, "booked", "cancelled"] as const).map(async (status) => {
          let query = supabase
            .from("vendors")
            .select("id", { count: "exact", head: true })
            .eq("event_id", eventId);
          if (status !== null) query = query.eq("status", status);
          const { count, error } = await query;
          if (error || count === null) throw error ?? new Error("Vendor count unavailable");
          return count;
        }),
      );
      return summarizeVendorCounts(counts[0], counts[1], counts[2]);
    },
  });

  const gifts = useQuery({
    queryKey: ["dashboard-overview", userId, eventId, "gifts"],
    enabled: !!eventId && !!userId && permissions.gifts,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const rows = await loadCompleteGuestRows((from, to) =>
        supabase
          .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
          .select("id,gift_amount,group_size,side,payment_method")
          .order("id")
          .range(from, to),
      );
      return summarizeGifts(rows);
    },
  });

  const tasks = useQuery({
    queryKey: ["dashboard-overview", userId, eventId, "tasks"],
    enabled: !!eventId && !!userId && permissions.tasks,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      return allOverviewRows((from, to) =>
        supabase
          .rpc("list_workspace_tasks", { _event_id: eventId }, { count: "exact" })
          .select("id,status,due_date")
          .order("id")
          .range(from, to),
      );
    },
  });

  return { guests, rsvp, vendors, gifts, tasks };
}
