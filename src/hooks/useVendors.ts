import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import {
  canMergeVendorChanges,
  matchesVendorFields,
  type VendorFields,
  type VendorInsert,
  type VendorRow,
} from "@/lib/vendors";
import { newSecureUuid } from "@/lib/secure-uuid";
import { allOverviewRows, checkEventRows } from "@/lib/dashboard-overview";

type UseVendorsOptions = {
  canView: boolean;
  canEdit: boolean;
};

type VendorLifecycleContext = {
  eventId: string;
  userId: string | null;
  version: number;
};

const EMPTY_VENDORS: VendorRow[] = [];
const VENDOR_SELECT =
  "id,event_id,business_name,contact_name,category,phone,whatsapp_phone,email,website,instagram,initial_quote,status,is_required,notes,created_at,updated_at";

function readVendor(eventId: string, id: string) {
  return supabase
    .from("vendors")
    .select(VENDOR_SELECT)
    .eq("event_id", eventId)
    .eq("id", id)
    .maybeSingle();
}

export const vendorsQueryKey = (
  userId: string | null | undefined,
  eventId: string | null | undefined,
) => ["vendors", userId ?? "anonymous", eventId ?? "none"] as const;

export function useVendors(
  eventId: string | null | undefined,
  { canView, canEdit }: UseVendorsOptions,
) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  const lifecycleRef = useRef({
    eventId: eventId ?? null,
    mounted: true,
    userId,
    version: 0,
  });
  const pendingRef = useRef(new Set<string>());
  const pendingCreate = useRef<{ version: number; id: string } | null>(null);
  const discardCreate = useCallback(() => {
    pendingCreate.current = null;
  }, []);
  const [pendingKeys, setPendingKeys] = useState<Set<string>>(new Set());

  if (
    lifecycleRef.current.eventId !== (eventId ?? null) ||
    lifecycleRef.current.userId !== userId
  ) {
    lifecycleRef.current = {
      eventId: eventId ?? null,
      mounted: true,
      userId,
      version: lifecycleRef.current.version + 1,
    };
  }

  useEffect(() => {
    lifecycleRef.current.mounted = true;
    return () => {
      lifecycleRef.current.mounted = false;
      lifecycleRef.current.version += 1;
    };
  }, []);

  const createLifecycleContext = useCallback(
    (requestEventId: string): VendorLifecycleContext => ({
      eventId: requestEventId,
      userId,
      version: lifecycleRef.current.version,
    }),
    [userId],
  );

  const isLifecycleActive = useCallback(
    (context: VendorLifecycleContext) =>
      lifecycleRef.current.mounted &&
      lifecycleRef.current.eventId === context.eventId &&
      lifecycleRef.current.userId === context.userId &&
      lifecycleRef.current.version === context.version,
    [],
  );

  const scopedPendingKey = useCallback((key: string, context?: VendorLifecycleContext) => {
    const version = context?.version ?? lifecycleRef.current.version;
    return `${version}:${key}`;
  }, []);

  const query = useQuery<VendorRow[], Error>({
    queryKey: vendorsQueryKey(userId, eventId),
    enabled: !!userId && !!eventId && canView,
    refetchOnWindowFocus: true,
    // Reads belong to the shared query, not the component that started them.
    // Returning [] on unmount would cache an empty list for the next observer.
    queryFn: async ({ signal }) => {
      if (!eventId || !userId || !canView) throw new Error("אין הרשאה לצפייה בספקים");
      const data = await allOverviewRows<VendorRow>((from, to) =>
        supabase
          .from("vendors")
          .select(VENDOR_SELECT, { count: "exact" })
          .eq("event_id", eventId)
          .order("business_name", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
          .abortSignal(signal),
      );
      checkEventRows(eventId, data);
      return data;
    },
  });

  const hasData = !!query.data;

  const refresh = useCallback(async () => {
    if (!userId || !eventId || !canView) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: vendorsQueryKey(userId, eventId) }),
      queryClient.invalidateQueries({
        queryKey: ["dashboard-overview", userId, eventId, "vendors"],
      }),
    ]);
  }, [canView, eventId, queryClient, userId]);

  const guardedMutation = useCallback(
    async <T>(
      key: string,
      context: VendorLifecycleContext,
      action: () => Promise<T>,
    ): Promise<T | null> => {
      const pendingKey = scopedPendingKey(key, context);
      if (pendingRef.current.has(pendingKey)) return null;
      pendingRef.current.add(pendingKey);
      if (lifecycleRef.current.mounted) setPendingKeys(new Set(pendingRef.current));
      try {
        return await action();
      } finally {
        pendingRef.current.delete(pendingKey);
        if (lifecycleRef.current.mounted) setPendingKeys(new Set(pendingRef.current));
      }
    },
    [scopedPendingKey],
  );

  const addVendor = useCallback(
    async (payload: Omit<VendorInsert, "event_id">): Promise<boolean> => {
      if (!eventId || !canEdit) {
        toast.error("אין הרשאה לניהול ספקים");
        return false;
      }
      const requestEventId = eventId;
      const requestContext = createLifecycleContext(requestEventId);
      const result = await guardedMutation("add", requestContext, async () => {
        const active = () => isLifecycleActive(requestContext);
        const prior =
          pendingCreate.current?.version === requestContext.version ? pendingCreate.current : null;
        let data: VendorRow | null = null;
        try {
          const id = prior?.id ?? newSecureUuid();
          // A retry is scoped to this open form. Never match by name or phone.
          if (prior) {
            const checked = await readVendor(requestEventId, id);
            if (!active()) return false;
            if (checked.error) throw checked.error;
            data = checked.data;
          }
          if (!data) {
            pendingCreate.current = { version: requestContext.version, id };
            const inserted = await supabase
              .from("vendors")
              .insert({ ...payload, event_id: requestEventId, id })
              .select(VENDOR_SELECT)
              .single();
            if (!active()) return false;
            data = inserted.data;
            if (
              !data &&
              (inserted.status === 0 ||
                inserted.status >= 500 ||
                inserted.status === 408 ||
                inserted.error?.code === "23505")
            ) {
              const checked = await readVendor(requestEventId, id);
              if (!active()) return false;
              data = checked.data;
              if (!data) throw Error("Unverified vendor");
            }
          }
          if (!data || data.id !== id || data.event_id !== requestEventId) {
            toast.error("הוספת הספק נכשלה");
            return false;
          }
          if (!matchesVendorFields(data, payload)) {
            toast.warning("הספק נשמר עם פרטים אחרים. סגרו את הטופס ובדקו את הרשומה לפני עריכה.");
            await safeRefresh(refresh, requestContext, isLifecycleActive);
            return false;
          }
        } catch {
          if (active()) toast.error("לא ניתן לאמת את שמירת הספק. נסו שוב באותו טופס.");
          return false;
        }
        pendingCreate.current = null;
        const saved = data;
        queryClient.setQueryData<VendorRow[]>(
          vendorsQueryKey(userId, requestEventId),
          (current = EMPTY_VENDORS) =>
            [...current.filter((row) => row.id !== saved.id), saved].sort((a, b) =>
              a.business_name.localeCompare(b.business_name, "he"),
            ),
        );
        try {
          await refresh();
          if (!isLifecycleActive(requestContext)) return false;
        } catch {
          if (!isLifecycleActive(requestContext)) return false;
          toast.warning("הספק נוסף, אבל הרענון נכשל. נסו לרענן ידנית.");
        }
        if (!isLifecycleActive(requestContext)) return false;
        toast.success("הספק נוסף");
        return true;
      });
      return result === true;
    },
    [
      canEdit,
      createLifecycleContext,
      eventId,
      guardedMutation,
      isLifecycleActive,
      queryClient,
      refresh,
      userId,
    ],
  );

  const updateVendor = useCallback(
    async (original: VendorRow, patch: Partial<VendorFields>): Promise<boolean> => {
      if (!eventId || !canEdit || eventId !== original.event_id) {
        toast.error("אין הרשאה לניהול ספקים");
        return false;
      }
      const { id } = original;
      const requestEventId = eventId;
      const requestContext = createLifecycleContext(requestEventId);
      const result = await guardedMutation(`update:${id}`, requestContext, async () => {
        const save = (version: string) =>
          supabase
            .from("vendors")
            .update(patch)
            .eq("id", id)
            .eq("event_id", requestEventId)
            .eq("updated_at", version)
            .select(VENDOR_SELECT)
            .maybeSingle();
        let result = await save(original.updated_at);
        if (!isLifecycleActive(requestContext)) return false;
        // Only a successful zero-row response proves that no write occurred.
        // Rebase once when another editor changed strictly disjoint fields.
        if (!result.data && !result.error) {
          const latest = await readVendor(requestEventId, id);
          if (!isLifecycleActive(requestContext)) return false;
          if (
            latest.data &&
            latest.data.updated_at !== original.updated_at &&
            canMergeVendorChanges(original, latest.data, patch)
          ) {
            result = await save(latest.data.updated_at);
          }
        }
        if (!isLifecycleActive(requestContext)) return false;
        const { data, error } = result;
        if (
          error ||
          !data ||
          data.id !== id ||
          data.event_id !== requestEventId ||
          !matchesVendorFields(data, patch)
        ) {
          toast.error(
            error
              ? "שמירת הספק נכשלה"
              : "הספק השתנה או אינו זמין. סגרו את הטופס ופתחו את הפרטים העדכניים לפני שמירה.",
          );
          await safeRefresh(refresh, requestContext, isLifecycleActive);
          return false;
        }
        queryClient.setQueryData<VendorRow[]>(
          vendorsQueryKey(userId, requestEventId),
          (current = EMPTY_VENDORS) =>
            current
              .map((vendor) => (vendor.id === id ? (data as VendorRow) : vendor))
              .sort((a, b) => a.business_name.localeCompare(b.business_name, "he")),
        );
        try {
          await refresh();
          if (!isLifecycleActive(requestContext)) return false;
        } catch {
          if (!isLifecycleActive(requestContext)) return false;
          toast.warning("הספק נשמר, אבל הרענון נכשל. נסו לרענן ידנית.");
        }
        if (!isLifecycleActive(requestContext)) return false;
        toast.success("הספק נשמר");
        return true;
      });
      return result === true;
    },
    [
      canEdit,
      createLifecycleContext,
      eventId,
      guardedMutation,
      isLifecycleActive,
      queryClient,
      refresh,
      userId,
    ],
  );

  const deleteVendor = useCallback(
    async (target: VendorRow): Promise<boolean> => {
      if (!eventId || !canEdit || eventId !== target.event_id) {
        toast.error("אין הרשאה לניהול ספקים");
        return false;
      }
      const { id } = target;
      const requestEventId = eventId;
      const requestContext = createLifecycleContext(requestEventId);
      const result = await guardedMutation(`delete:${id}`, requestContext, async () => {
        const { data, error } = await supabase
          .from("vendors")
          .delete()
          .eq("id", id)
          .eq("event_id", requestEventId)
          .eq("updated_at", target.updated_at)
          .select("id")
          .maybeSingle();
        if (!isLifecycleActive(requestContext)) return false;
        if (error || data?.id !== id) {
          toast.error(
            error
              ? "מחיקת הספק נכשלה"
              : "הספק השתנה או אינו זמין. בדקו את הפרטים העדכניים לפני מחיקה.",
          );
          await safeRefresh(refresh, requestContext, isLifecycleActive);
          return false;
        }
        queryClient.setQueryData<VendorRow[]>(
          vendorsQueryKey(userId, requestEventId),
          (current = EMPTY_VENDORS) => current.filter((vendor) => vendor.id !== id),
        );
        try {
          await refresh();
          if (!isLifecycleActive(requestContext)) return false;
        } catch {
          if (!isLifecycleActive(requestContext)) return false;
          toast.warning("הספק נמחק, אבל הרענון נכשל. נסו לרענן ידנית.");
        }
        if (!isLifecycleActive(requestContext)) return false;
        toast.success("הספק נמחק וההוצאות המקושרות נשמרו");
        return true;
      });
      return result === true;
    },
    [
      canEdit,
      createLifecycleContext,
      eventId,
      guardedMutation,
      isLifecycleActive,
      queryClient,
      refresh,
      userId,
    ],
  );

  const isPending = useCallback(
    (key: string) => pendingKeys.has(scopedPendingKey(key)),
    [pendingKeys, scopedPendingKey],
  );
  const currentPendingPrefix = `${lifecycleRef.current.version}:`;
  const currentPendingSize = Array.from(pendingKeys).filter((key) =>
    key.startsWith(currentPendingPrefix),
  ).length;

  return useMemo(
    () => ({
      vendors: canView ? (query.data ?? EMPTY_VENDORS) : EMPTY_VENDORS,
      loading: query.isLoading && !hasData,
      refreshing: query.isFetching && hasData,
      error: query.error && !hasData ? query.error : null,
      refresh,
      addVendor,
      discardCreate,
      updateVendor,
      deleteVendor,
      isPending,
      mutationPending: currentPendingSize > 0,
    }),
    [
      addVendor,
      discardCreate,
      canView,
      currentPendingSize,
      deleteVendor,
      hasData,
      isPending,
      query.data,
      query.error,
      query.isFetching,
      query.isLoading,
      refresh,
      updateVendor,
    ],
  );
}

async function safeRefresh(
  refresh: () => Promise<void>,
  context: VendorLifecycleContext,
  isLifecycleActive: (context: VendorLifecycleContext) => boolean,
) {
  try {
    await refresh();
  } catch {
    // Keep the user's draft/dialog state; the caller already reports the write failure.
  }
  return isLifecycleActive(context);
}
