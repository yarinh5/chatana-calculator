import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import {
  allOverviewRows,
  summarizeVendorReadiness,
  type VendorOverviewRow,
} from "@/lib/dashboard-overview";
import { summarizeGiftMethods, type MethodGift } from "@/lib/gift-methods";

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

  const gifts = useDashboardGifts(eventId, userId, permissions.gifts);
  return { vendors, gifts };
}

export function useDashboardGifts(eventId: string | null, userId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ["dashboard-overview", userId, eventId, "gift-methods"],
    retry: false,
    enabled: !!eventId && !!userId && enabled,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      if (!eventId) throw new Error("Missing event");
      const rows = await allOverviewRows<MethodGift>((from, to) =>
        supabase
          .rpc("list_guest_gifts", { _event_id: eventId }, { count: "exact" })
          .select("id,event_id,guest_id,amount,payment_method")
          .order("id")
          .range(from, to)
          .abortSignal(signal),
      );
      return summarizeGiftMethods(eventId, rows);
    },
  });
}
