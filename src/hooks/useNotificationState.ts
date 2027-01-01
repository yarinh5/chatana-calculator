import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { allOverviewRows } from "@/lib/dashboard-overview";
import { DEFAULT_ENABLED_NOTICE_CATEGORIES, type NoticeCategory } from "@/lib/notifications";

type ReadRow = { event_id: string; user_id: string; notice_id: string };
type PreferenceRow = {
  event_id: string;
  user_id: string;
  category: string;
  enabled: boolean;
};
type NotificationState = {
  readIds: ReadonlySet<string>;
  enabledCategories: ReadonlySet<NoticeCategory>;
};

const CATEGORIES: ReadonlySet<string> = new Set(DEFAULT_ENABLED_NOTICE_CATEGORIES);
const EMPTY_STATE: NotificationState = {
  readIds: new Set(),
  enabledCategories: new Set(),
};

async function loadNotificationState(eventId: string, userId: string): Promise<NotificationState> {
  const [readRows, preferenceRows] = await Promise.all([
    allOverviewRows<ReadRow>((from, to) =>
      supabase
        .from("notification_read_state")
        .select("event_id,user_id,notice_id", { count: "exact" })
        .eq("event_id", eventId)
        .eq("user_id", userId)
        .order("notice_id", { ascending: true })
        .range(from, to),
    ),
    allOverviewRows<PreferenceRow>((from, to) =>
      supabase
        .from("notification_preferences")
        .select("event_id,user_id,category,enabled", { count: "exact" })
        .eq("event_id", eventId)
        .eq("user_id", userId)
        .order("category", { ascending: true })
        .range(from, to),
    ),
  ]);
  if (
    readRows.some(
      (row, index) =>
        row.event_id !== eventId ||
        row.user_id !== userId ||
        !row.notice_id ||
        (index > 0 && row.notice_id <= readRows[index - 1].notice_id),
    ) ||
    preferenceRows.some(
      (row, index) =>
        row.event_id !== eventId ||
        row.user_id !== userId ||
        !CATEGORIES.has(row.category) ||
        typeof row.enabled !== "boolean" ||
        (index > 0 && row.category <= preferenceRows[index - 1].category),
    )
  ) {
    throw new Error("Notification state is inconsistent");
  }
  const enabledCategories = new Set<NoticeCategory>(DEFAULT_ENABLED_NOTICE_CATEGORIES);
  for (const row of preferenceRows) {
    const category = row.category as NoticeCategory;
    if (row.enabled) enabledCategories.add(category);
    else enabledCategories.delete(category);
  }
  return { readIds: new Set(readRows.map((row) => row.notice_id)), enabledCategories };
}

export function useNotificationState(
  userId: string | null,
  eventId: string | null,
  canWrite: boolean,
) {
  const enabled = !!userId && !!eventId;
  const [saving, setSaving] = useState(false);
  const query = useQuery<NotificationState, Error>({
    queryKey: ["notification-state", userId, eventId],
    enabled,
    // Writes verify their own readback. Don't expose an intermediate batch as final.
    refetchInterval: enabled && !saving ? 60_000 : false,
    refetchOnWindowFocus: !saving,
    refetchOnReconnect: !saving,
    queryFn: () => {
      if (!userId || !eventId) throw new Error("Missing notification workspace");
      return loadNotificationState(eventId, userId);
    },
  });
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const snapshot = enabled ? query.data : undefined;
  const ready = !!snapshot && !query.error;
  const writable = ready && canWrite && !query.isFetching && !pending.current;
  const mutateAndVerify = async (
    write: () => Promise<{ error: { message: string } | null }>,
    verify: (state: NotificationState) => boolean,
  ): Promise<boolean> => {
    if (!ready || !canWrite || query.isFetching || pending.current) return false;
    pending.current = true;
    setSaving(true);
    try {
      try {
        const result = await write();
        if (result.error) throw result.error;
      } catch {
        // A lost response may follow a committed write. Read back the desired state.
      }
      const refreshed = await query.refetch();
      return !refreshed.error && !!refreshed.data && verify(refreshed.data);
    } catch {
      return false;
    } finally {
      pending.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const markRead = async (noticeIds: readonly string[]): Promise<boolean> => {
    if (!userId || !eventId || !noticeIds.length) return false;
    const ids = [...new Set(noticeIds)];
    return mutateAndVerify(
      async () => {
        for (let offset = 0; offset < ids.length; offset += 200) {
          const { error } = await supabase.from("notification_read_state").upsert(
            ids.slice(offset, offset + 200).map((noticeId) => ({
              event_id: eventId,
              user_id: userId,
              notice_id: noticeId,
            })),
            { onConflict: "event_id,user_id,notice_id", ignoreDuplicates: true },
          );
          if (error) return { error };
        }
        return { error: null };
      },
      (state) => ids.every((id) => state.readIds.has(id)),
    );
  };

  const markUnread = async (noticeId: string): Promise<boolean> => {
    if (!userId || !eventId) return false;
    return mutateAndVerify(
      async () =>
        supabase
          .from("notification_read_state")
          .delete()
          .eq("event_id", eventId)
          .eq("user_id", userId)
          .eq("notice_id", noticeId),
      (state) => !state.readIds.has(noticeId),
    );
  };

  const setCategoryEnabled = async (
    category: NoticeCategory,
    categoryEnabled: boolean,
  ): Promise<boolean> => {
    if (!userId || !eventId) return false;
    return mutateAndVerify(
      async () =>
        supabase
          .from("notification_preferences")
          .upsert(
            { event_id: eventId, user_id: userId, category, enabled: categoryEnabled },
            { onConflict: "event_id,user_id,category" },
          ),
      (state) => state.enabledCategories.has(category) === categoryEnabled,
    );
  };

  return {
    readIds: snapshot?.readIds ?? EMPTY_STATE.readIds,
    enabledCategories: snapshot?.enabledCategories ?? EMPTY_STATE.enabledCategories,
    hasSnapshot: !!snapshot,
    ready,
    loading: enabled && query.isPending,
    refreshing: enabled && query.isFetching && !query.isPending,
    error: enabled && !!query.error,
    saving,
    canWrite: writable,
    refresh: query.refetch,
    markRead,
    markUnread,
    setCategoryEnabled,
  };
}
