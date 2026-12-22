import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { allOverviewRows } from "@/lib/dashboard-overview";
import { summarizeDocumentRequirements } from "@/lib/document-requirements";

export function useDocumentRequirements(
  userId: string | null,
  eventId: string | null,
  canView: boolean,
) {
  const enabled = !!userId && !!eventId && canView;
  const query = useQuery({
    queryKey: ["vendor-contracts", userId, eventId],
    enabled,
    refetchOnWindowFocus: true,
    refetchOnMount: "always",
    queryFn: async ({ signal }) => {
      if (!eventId || !userId || !canView) throw new Error("אין הרשאה לצפייה בחוזי הספקים.");
      const [vendors, contracts] = await Promise.all([
        allOverviewRows((from, to) =>
          supabase
            .from("vendors")
            .select("id,event_id,status", { count: "exact" })
            .eq("event_id", eventId)
            .eq("status", "booked")
            .order("id")
            .range(from, to)
            .abortSignal(signal),
        ),
        allOverviewRows((from, to) =>
          supabase
            .rpc("list_event_documents", { _event_id: eventId }, { count: "exact" })
            .select("id,event_id,vendor_id,state,category")
            .eq("state", "ready")
            .eq("category", "contract")
            .not("vendor_id", "is", null)
            .order("id")
            .range(from, to)
            .abortSignal(signal),
        ),
      ]);
      return summarizeDocumentRequirements(eventId, vendors, contracts);
    },
  });

  return {
    summary: enabled && !query.error ? query.data : undefined,
    loading: enabled && query.isPending,
    refreshing: enabled && query.isRefetching,
    error: enabled ? query.error : null,
    refresh: query.refetch,
  };
}
