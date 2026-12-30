import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { calculateRsvpStats, expectedRsvpReply, type RsvpRow, type RsvpStatus } from "@/lib/rsvp";
import { loadCompleteRsvpRows } from "@/lib/rsvp-pagination";

type RsvpSettings = {
  rsvp_collect_dietary: boolean;
};

const rowsKey = (eventId: string | null | undefined, userId: string | undefined) =>
  ["rsvp", eventId, "rows", userId] as const;
const settingsKey = (eventId: string | null | undefined, userId: string | undefined) =>
  ["rsvp", eventId, "settings", userId] as const;
const EMPTY_RSVP_ROWS: RsvpRow[] = [];

export function useRsvp(eventId: string | null | undefined) {
  const userId = useAuth().user?.id;
  const queryClient = useQueryClient();
  const pendingContactRef = useRef(new Set<string>());
  const [pendingContactKeys, setPendingContactKeys] = useState<Set<string>>(new Set());

  const rowsQuery = useQuery<RsvpRow[], Error>({
    queryKey: rowsKey(eventId, userId),
    enabled: !!eventId && !!userId,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!eventId) return [];
      return loadCompleteRsvpRows<RsvpRow>((from, to) =>
        supabase
          .rpc("list_workspace_rsvps", { _event_id: eventId }, { count: "exact" })
          .order("guest_id", { ascending: true })
          .range(from, to),
      );
    },
  });

  const settingsQuery = useQuery<RsvpSettings, Error>({
    queryKey: settingsKey(eventId, userId),
    enabled: !!eventId && !!userId,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) return { rsvp_collect_dietary: false };
      const { data, error } = await supabase
        .rpc("get_workspace_rsvp_settings", { _event_id: eventId })
        .maybeSingle();
      if (error) throw error;
      return { rsvp_collect_dietary: data?.rsvp_collect_dietary ?? false };
    },
  });

  const invalidate = useCallback(async () => {
    if (!eventId) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: rowsKey(eventId, userId) }),
      queryClient.invalidateQueries({ queryKey: settingsKey(eventId, userId) }),
    ]);
  }, [eventId, userId, queryClient]);

  const { refetch: refetchRows } = rowsQuery;
  const { refetch: refetchSettings } = settingsQuery;
  const refresh = useCallback(async () => {
    if (!eventId || !userId) return false;
    const [list] = await Promise.all([refetchRows(), refetchSettings()]);
    return list.isSuccess && list.fetchStatus === "idle";
  }, [eventId, userId, refetchRows, refetchSettings]);

  const reloadReply = useCallback(
    async (guestId: string) => {
      if (!eventId || !userId) return null;
      const [list, settings] = await Promise.all([rowsQuery.refetch(), settingsQuery.refetch()]);
      if (
        !list.isSuccess ||
        !settings.isSuccess ||
        list.fetchStatus !== "idle" ||
        settings.fetchStatus !== "idle"
      )
        return null;
      const row = list.data.find((item) => item.guest_id === guestId);
      return row ? { row, collectDietary: settings.data.rsvp_collect_dietary } : null;
    },
    [eventId, userId, rowsQuery, settingsQuery],
  );

  const setState = useCallback(
    async (args: {
      row: RsvpRow;
      collectDietary: boolean;
      status: RsvpStatus;
      confirmedCount: number | null;
      note?: string | null;
      dietaryNotes?: string | null;
    }) => {
      const { data, error } = await supabase.rpc("set_guest_rsvp_state_if_current", {
        _expected: expectedRsvpReply(args.row, args.collectDietary),
        _confirmed_count: args.confirmedCount ?? undefined,
        _dietary_notes: args.collectDietary ? (args.dietaryNotes ?? undefined) : undefined,
        _guest_id: args.row.guest_id,
        _note: args.note ?? undefined,
        _status: args.status,
      });
      if (error?.message === "RSVP_REPLY_CHANGED") return "conflict" as const;
      if (error || data?.length !== 1 || data[0].guest_id !== args.row.guest_id) {
        toast.error("עדכון אישור ההגעה נכשל");
        await refresh();
        return "failed" as const;
      }
      await invalidate();
      toast.success("אישור ההגעה עודכן");
      return "saved" as const;
    },
    [invalidate, refresh],
  );

  const markContact = useCallback(
    async (guestId: string) =>
      guardedMarkContactMutation(
        guestId,
        "contact",
        pendingContactRef,
        setPendingContactKeys,
        invalidate,
        refresh,
      ),
    [invalidate, refresh],
  );

  const markReminder = useCallback(
    async (guestId: string) =>
      guardedMarkContactMutation(
        guestId,
        "reminder",
        pendingContactRef,
        setPendingContactKeys,
        invalidate,
        refresh,
      ),
    [invalidate, refresh],
  );

  const issueLink = useCallback(
    async (guestId: string) => {
      const { data, error } = await supabase.rpc("issue_guest_rsvp_link", { _guest_id: guestId });
      const row = data?.[0];
      if (
        error ||
        data?.length !== 1 ||
        !row?.token ||
        row.guest_id !== guestId ||
        !row.expires_at
      ) {
        await refresh();
        throw new Error("Unable to verify issued RSVP link");
      }
      await invalidate();
      return row;
    },
    [invalidate, refresh],
  );

  const revokeLink = useCallback(
    async (guestId: string) => {
      const { data, error } = await supabase.rpc("revoke_guest_rsvp_link", {
        _guest_id: guestId,
      });
      if (error || data !== true) {
        await refresh();
        return false;
      }
      await invalidate();
      return true;
    },
    [invalidate, refresh],
  );

  const updateSettings = useCallback(
    async (collectDietary: boolean) => {
      if (!eventId) return false;
      const { data, error } = await supabase.rpc("set_workspace_rsvp_settings", {
        _event_id: eventId,
        _rsvp_collect_dietary: collectDietary,
      });
      if (error || !data?.[0]) {
        toast.error("שמירת הגדרות RSVP נכשלה");
        await refresh();
        return false;
      }
      await invalidate();
      toast.success("ההגדרות נשמרו");
      return true;
    },
    [eventId, invalidate, refresh],
  );

  const rows = rowsQuery.data ?? EMPTY_RSVP_ROWS;
  const hasRowsData = !!rowsQuery.data;
  const rowsLoadedHere = rowsQuery.isFetchedAfterMount && rowsQuery.isSuccess;
  const hasSettingsData = !!settingsQuery.data;
  const fatalError =
    (rowsQuery.error && !hasRowsData) || (settingsQuery.error && !hasSettingsData)
      ? (rowsQuery.error ?? settingsQuery.error)
      : null;
  const isContactPending = useCallback(
    (guestId: string, type: "contact" | "reminder") =>
      pendingContactKeys.has(contactActionKey(guestId, type)),
    [pendingContactKeys],
  );

  return useMemo(
    () => ({
      rows,
      settings: settingsQuery.data ?? { rsvp_collect_dietary: false },
      stats: calculateRsvpStats(rows),
      loading:
        (rowsQuery.isLoading && !hasRowsData) || (settingsQuery.isLoading && !hasSettingsData),
      refreshing:
        (rowsQuery.isFetching && hasRowsData) || (settingsQuery.isFetching && hasSettingsData),
      error: fatalError,
      rowsRefreshError: rowsQuery.error,
      // A pre-import cache is not enough. A successful list from this mount can
      // stay on screen during a refresh, but actions must await the new result.
      rowsLoadedHere,
      rowsVerified: rowsLoadedHere && rowsQuery.fetchStatus === "idle",
      refresh,
      reloadReply,
      setState,
      markContact,
      markReminder,
      isContactPending,
      issueLink,
      revokeLink,
      updateSettings,
    }),
    [
      fatalError,
      hasRowsData,
      hasSettingsData,
      issueLink,
      isContactPending,
      markContact,
      markReminder,
      refresh,
      reloadReply,
      revokeLink,
      rows,
      rowsQuery.isFetching,
      rowsQuery.isLoading,
      rowsLoadedHere,
      rowsQuery.fetchStatus,
      rowsQuery.error,
      setState,
      settingsQuery.data,
      settingsQuery.isFetching,
      settingsQuery.isLoading,
      updateSettings,
    ],
  );
}

function contactActionKey(guestId: string, type: "contact" | "reminder") {
  return `${type}:${guestId}`;
}

async function guardedMarkContactMutation(
  guestId: string,
  type: "contact" | "reminder",
  pendingRef: MutableRefObject<Set<string>>,
  setPendingKeys: Dispatch<SetStateAction<Set<string>>>,
  invalidate: () => Promise<void>,
  refresh: () => Promise<boolean>,
) {
  const key = contactActionKey(guestId, type);
  if (pendingRef.current.has(key)) return false;
  pendingRef.current.add(key);
  setPendingKeys(new Set(pendingRef.current));
  try {
    const { data, error } = await supabase.rpc("mark_guest_rsvp_contact", {
      _contact_type: type,
      _guest_id: guestId,
    });
    if (error || !data?.[0]) {
      toast.error("סימון יצירת הקשר נכשל");
      await refresh();
      return false;
    }
    await invalidate();
    toast.success(type === "reminder" ? "סומן תזכורת" : "סומן שנוצר קשר");
    return true;
  } catch {
    toast.error("סימון יצירת הקשר נכשל");
    await refresh();
    return false;
  } finally {
    pendingRef.current.delete(key);
    setPendingKeys(new Set(pendingRef.current));
  }
}
