import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";

export type GuestCategory = Database["public"]["Tables"]["guest_categories"]["Row"];

const keyFor = (userId: string | null, eventId: string | null) =>
  ["guest-categories", userId ?? "anonymous", eventId ?? "none"] as const;

function sorted(rows: readonly GuestCategory[]) {
  return [...rows].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
}

export function useGuestCategories(eventId: string | null, canManage: boolean) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();
  const context = useRef({ eventId, userId, version: 0, mounted: true });
  const pending = useRef<number | null>(null);
  const [saving, setSaving] = useState(false);
  if (context.current.eventId !== eventId || context.current.userId !== userId) {
    context.current = { eventId, userId, version: context.current.version + 1, mounted: true };
  }

  useEffect(() => {
    context.current.mounted = true;
    return () => {
      context.current.mounted = false;
      context.current.version += 1;
    };
  }, []);

  useEffect(() => {
    setSaving(false);
  }, [eventId, userId]);

  const active = (version: number) =>
    context.current.mounted &&
    context.current.version === version &&
    context.current.eventId === eventId &&
    context.current.userId === userId;

  const query = useQuery<GuestCategory[], Error>({
    queryKey: keyFor(userId, eventId),
    enabled: !!eventId && !!userId,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) return [];
      const rows = await loadCompleteGuestRows<GuestCategory>((from, to) =>
        supabase
          .from("guest_categories")
          .select("id,event_id,name,color,sort_order,created_at,updated_at", { count: "exact" })
          .eq("event_id", eventId)
          .order("id")
          .range(from, to),
      );
      if (rows.some((row) => row.event_id !== eventId)) throw new Error("קטגוריה שייכת לאירוע אחר");
      return sorted(rows);
    },
  });

  const refresh = useCallback(async () => {
    if (!eventId || !userId) return;
    await queryClient.invalidateQueries({ queryKey: keyFor(userId, eventId) });
  }, [eventId, queryClient, userId]);

  const mutate = async <T>(
    write: () => Promise<T>,
    apply: (rows: GuestCategory[], value: T) => GuestCategory[],
  ): Promise<T | null> => {
    if (!canManage || !eventId || !userId || !query.data) return null;
    const version = context.current.version;
    if (pending.current === version) return null;
    pending.current = version;
    setSaving(true);
    try {
      const value = await write();
      if (!active(version)) return null;
      await queryClient.cancelQueries({ queryKey: keyFor(userId, eventId), exact: true });
      if (!active(version)) return null;
      queryClient.setQueryData<GuestCategory[]>(keyFor(userId, eventId), (rows) =>
        sorted(apply(rows ?? query.data ?? [], value)),
      );
      void refresh().catch(() => undefined);
      return value;
    } catch {
      if (active(version)) void refresh().catch(() => undefined);
      return null;
    } finally {
      if (pending.current === version) pending.current = null;
      if (active(version)) setSaving(false);
    }
  };

  const create = async (name: string, color: string): Promise<GuestCategory | null> =>
    mutate(
      async () => {
        const { data, error } = await supabase
          .from("guest_categories")
          .insert({ event_id: eventId!, name, color, sort_order: query.data?.length ?? 0 })
          .select("id,event_id,name,color,sort_order,created_at,updated_at")
          .single();
        if (error || !data || data.event_id !== eventId)
          throw error ?? new Error("יצירת קטגוריה לא אושרה");
        return data;
      },
      (rows, value) => [...rows, value],
    );

  const rename = async (id: string, name: string): Promise<GuestCategory | null> =>
    mutate(
      async () => {
        const { data, error } = await supabase.rpc("rename_guest_category", {
          _category_id: id,
          _name: name,
        });
        const result = data?.[0];
        if (error || !result || result.event_id !== eventId || result.id !== id)
          throw error ?? new Error("שינוי שם הקטגוריה לא אושר");
        const existing = query.data!.find((row) => row.id === id);
        if (!existing) throw new Error("הקטגוריה אינה ברשימה הנוכחית");
        return { ...existing, ...result };
      },
      (rows, value) => rows.map((row) => (row.id === id ? value : row)),
    );

  const setAppearance = async (
    id: string,
    values: { color?: string; sort_order?: number },
  ): Promise<GuestCategory | null> =>
    mutate(
      async () => {
        const { data, error } = await supabase
          .from("guest_categories")
          .update(values)
          .eq("id", id)
          .eq("event_id", eventId!)
          .select("id,event_id,name,color,sort_order,created_at,updated_at")
          .single();
        if (error || !data || data.event_id !== eventId)
          throw error ?? new Error("עדכון הקטגוריה לא אושר");
        return data;
      },
      (rows, value) => rows.map((row) => (row.id === id ? value : row)),
    );

  const remove = async (id: string): Promise<number | null> =>
    mutate(
      async () => {
        const { data, error } = await supabase.rpc("delete_guest_category", {
          _category_id: id,
        });
        if (error || data === null) throw error ?? new Error("מחיקת הקטגוריה לא אושרה");
        return data;
      },
      (rows) => rows.filter((row) => row.id !== id),
    );

  const reorder = async (orderedIds: string[]): Promise<boolean> => {
    if (
      !query.data ||
      orderedIds.length !== query.data.length ||
      new Set(orderedIds).size !== orderedIds.length ||
      orderedIds.some((id) => !query.data!.some((row) => row.id === id))
    )
      return false;
    const result = await mutate(
      async () => {
        const { data, error } = await supabase.rpc("reorder_guest_categories", {
          _event_id: eventId!,
          _ordered_ids: orderedIds,
        });
        if (error || data !== orderedIds.length) throw error ?? new Error("סדר הקטגוריות לא נשמר");
        return data;
      },
      (rows) => rows.map((row) => ({ ...row, sort_order: orderedIds.indexOf(row.id) })),
    );
    return result !== null;
  };

  return {
    categories: query.data ?? [],
    loading: query.isLoading && !query.data,
    refreshing: query.isFetching && !!query.data,
    readFailed: query.isError,
    error: query.error && !query.data ? query.error : null,
    saving,
    refresh,
    create,
    rename,
    setAppearance,
    remove,
    reorder,
  };
}
