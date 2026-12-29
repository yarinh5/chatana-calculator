import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  allOverviewRows,
  summarizeVendorReadiness,
  type VendorOverviewRow,
} from "@/lib/dashboard-overview";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import { summarizeGifts } from "@/lib/gifts";

type OverviewPermissions = {
  vendors: boolean;
  gifts: boolean;
};

export function useDashboardOverview(
  eventId: string | null,
  userId: string | null,
  permissions: OverviewPermissions,
) {
  const vendors = useQuery({
    queryKey: ["dashboard-overview", userId, eventId, "vendors"],
    enabled: !!eventId && !!userId && permissions.vendors,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      if (!eventId) throw new Error("Missing event");
      const rows = await allOverviewRows<VendorOverviewRow>((from, to) =>
        supabase
          .from("vendors")
          .select("id,event_id,status,is_required", { count: "exact" })
          .eq("event_id", eventId)
          .order("id")
          .range(from, to)
          .abortSignal(signal),
      );
      return summarizeVendorReadiness(eventId, rows);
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

  return { vendors, gifts };
}
