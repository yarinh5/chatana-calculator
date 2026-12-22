import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { validatePriceCatalog } from "@/lib/market-catalog";

export const marketCatalogKey = ["published-market-catalog"] as const;

export async function readMarketCatalog(scope: { _event_id: string } | { _revision: number }) {
  const { data, error } = await supabase.rpc("get_market_catalog", scope).maybeSingle();
  if (error) throw new Error("טעינת המחירון שפורסם נכשלה.");
  if (!data) return null;
  const catalog = validatePriceCatalog(data.catalog);
  if (catalog.format !== "range-v2") throw new Error("גרסת המחירון אינה נתמכת.");
  return catalog;
}

export function useMarketCatalog(eventId: string | null) {
  const { user } = useAuth();
  const enabled = !!user && !!eventId;
  const query = useQuery({
    queryKey: [...marketCatalogKey, user?.id, eventId],
    enabled,
    retry: false,
    queryFn: () => readMarketCatalog({ _event_id: eventId! }),
  });
  return {
    catalog: enabled && !query.error ? (query.data ?? null) : null,
    loading: enabled && query.isLoading,
    error: query.error,
    refresh: async () => {
      if (enabled) await query.refetch();
    },
  };
}
