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
import {
  calculateRsvpStats,
  expectedRsvpReply,
  RSVP_DATE_CONFLICT,
  RSVP_LINK_CONFLICT,
  verifyRsvpReply,
  type RsvpReplyDraft,
  type RsvpRow,
} from "@/lib/rsvp";
import type { IssuedRsvpLink } from "@/lib/rsvp-campaign";
import { loadCompleteRsvpRows } from "@/lib/rsvp-pagination";
import { withRequestDeadline } from "@/lib/request-deadline";

type RsvpSettings = {
  rsvp_collect_dietary: boolean;
};

const rowsKey = (eventId: string | null | undefined, userId: string | undefined) =>
  ["rsvp", eventId, "rows", userId] as const;
const settingsKey = (eventId: string | null | undefined, userId: string | undefined) =>
  ["rsvp", eventId, "settings", userId] as const;
export const rsvpAudienceKey = (eventId: string, userId: string | undefined) =>
  ["rsvp", eventId, "campaign-audience", userId] as const;
// The campaign editor awaits these reads together. Don't pause an explicit
// retry while offline. Still refresh a stale list when connectivity returns.
export const rsvpReadOptions = {
  networkMode: "always",
  retry: false,
  refetchOnReconnect: true,
  refetchOnWindowFocus: true,
} as const;
const EMPTY_RSVP_ROWS: RsvpRow[] = [];

export function useRsvp(eventId: string | null | undefined) {
  const userId = useAuth().user?.id;
  const queryClient = useQueryClient();
  const pendingContactRef = useRef(new Set<string>());
  const [pendingContactKeys, setPendingContactKeys] = useState<Set<string>>(new Set());
  const [replacingLink, setReplacingLink] = useState<{ guestId: string; linkId: string } | null>(
    null,
  );

  const rowsQuery = useQuery<RsvpRow[], Error>({
    queryKey: rowsKey(eventId, userId),
    enabled: !!eventId && !!userId,
    ...rsvpReadOptions,
    refetchInterval: 60_000,
    queryFn: async ({ signal: parent }) => {
      if (!eventId) return [];
      return loadCompleteRsvpRows<RsvpRow>((from, to) => {
        const query = supabase
          .rpc("list_workspace_rsvps_with_link_id", { _event_id: eventId }, { count: "exact" })
          .order("guest_id", { ascending: true })
          .range(from, to);
        return withRequestDeadline((signal) => query.abortSignal(signal), parent);
      });
    },
  });

  const settingsQuery = useQuery<RsvpSettings, Error>({
    queryKey: settingsKey(eventId, userId),
    enabled: !!eventId && !!userId,
    ...rsvpReadOptions,
    queryFn: async ({ signal: parent }) => {
      if (!eventId) return { rsvp_collect_dietary: false };
      const { data, error } = await withRequestDeadline(
        (signal) =>
          supabase
            .rpc("get_workspace_rsvp_settings", { _event_id: eventId })
            .abortSignal(signal)
            .maybeSingle(),
        parent,
      );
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
    const [list] = await Promise.all([
      refetchRows(),
      refetchSettings(),
      // Only refresh sources used by an open editor. Each gates its own actions on failure.
      queryClient.refetchQueries({ queryKey: rsvpAudienceKey(eventId, userId), type: "active" }),
    ]);
    return list.isSuccess && list.fetchStatus === "idle";
  }, [eventId, userId, refetchRows, refetchSettings, queryClient]);

  const readReply = useCallback(
    async (guestId: string) => {
      if (!eventId || !userId) return null;
      const [list, settings] = await Promise.all([refetchRows(), refetchSettings()]);
      if (!list.isSuccess || list.fetchStatus !== "idle") return null;
      return {
        row: list.data.find((item) => item.guest_id === guestId),
        collectDietary:
          settings.isSuccess && settings.fetchStatus === "idle"
            ? settings.data.rsvp_collect_dietary
            : null,
      };
    },
    [eventId, userId, refetchRows, refetchSettings],
  );

  const reloadReply = useCallback(
    async (guestId: string) => {
      // Hydrating the editor and verifying uncertain writes require both reads.
      const latest = await readReply(guestId);
      if (!latest?.row || latest.collectDietary === null) return null;
      return { row: latest.row, collectDietary: latest.collectDietary };
    },
    [readReply],
  );

  const setState = useCallback(
    async (args: RsvpReplyDraft & { row: RsvpRow; collectDietary: boolean }) => {
      const before = expectedRsvpReply(args.row, args.collectDietary);
      const response = await withRequestDeadline((signal) =>
        supabase
          .rpc("set_guest_rsvp_state_if_current", {
            _expected: before,
            _confirmed_count: args.confirmedCount ?? undefined,
            _dietary_notes: args.collectDietary ? args.dietaryNotes : undefined,
            _guest_id: args.row.guest_id,
            _note: args.note,
            _status: args.status,
          })
          .abortSignal(signal),
      ).catch(() => null);
      if (!response) return "uncertain" as const;
      const { data, error, status } = response;
      if (error?.message === "RSVP_REPLY_CHANGED") return "conflict" as const;
      if (status === 0 || status >= 500) return "uncertain" as const;
      if (error || data?.length !== 1 || data[0].guest_id !== args.row.guest_id) {
        toast.error("עדכון אישור ההגעה נכשל");
        await refresh();
        return "failed" as const;
      }
      // The RPC only acknowledges the group ID. Check the same refresh used
      // for the list in case the guest replied before the acknowledgement arrived.
      const latest = await readReply(args.row.guest_id).catch(() => null);
      if (!latest) return "saved" as const;
      if (!latest.row) return "conflict" as const;
      // A settings outage must not hide a changed count. Use the previous
      // visibility for comparison only, never to populate the form.
      const current = expectedRsvpReply(latest.row, latest.collectDietary ?? args.collectDietary);
      if (verifyRsvpReply(before, args, current, "saved") === "conflict")
        return "conflict" as const;
      return "saved" as const;
    },
    [readReply, refresh],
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

  const changeLink = useCallback(
    async (guest: RsvpRow, action: "issue" | "revoke", eventWeddingDate?: string | null) => {
      // A confirmed replacement can invalidate the old link before we receive
      // the response. Retire just that revision in an open campaign preview.
      if (guest.active_link_id)
        setReplacingLink({ guestId: guest.guest_id, linkId: guest.active_link_id });
      const response = await withRequestDeadline((signal) =>
        supabase
          .rpc("change_guest_rsvp_link_if_current", {
            _guest_id: guest.guest_id,
            _action: action,
            _expected: {
              active_link_id: guest.active_link_id ?? null,
              guest_name: guest.guest_name ?? null,
              guest_phone: guest.guest_phone ?? null,
              ...(eventWeddingDate !== undefined ? { event_wedding_date: eventWeddingDate } : {}),
            },
          })
          .abortSignal(signal),
      ).catch(() => null);
      const data = response?.data;
      const error = response?.error;
      const row = data?.[0];
      if (
        error ||
        data?.length !== 1 ||
        row?.guest_id !== guest.guest_id ||
        (action === "issue"
          ? !row.token ||
            !row.expires_at ||
            !row.active_link_id ||
            row.active_link_id === guest.active_link_id
          : row.active_link_id !== null || row.token !== null || row.expires_at !== null)
      ) {
        if (error?.message === "RSVP_CAMPAIGN_DATE_CHANGED") throw new Error(RSVP_DATE_CONFLICT);
        await refresh();
        throw new Error(
          error?.message === "RSVP_LINK_CHANGED"
            ? RSVP_LINK_CONFLICT
            : "Unverified RSVP link change",
        );
      }
      await invalidate();
      return row;
    },
    [invalidate, refresh],
  );

  const issueLink = useCallback(
    async (guest: RsvpRow, eventWeddingDate?: string | null): Promise<IssuedRsvpLink> => {
      const result = await changeLink(guest, "issue", eventWeddingDate);
      return {
        issuedForGuestId: guest.guest_id,
        guestName: guest.guest_name,
        phone: guest.guest_phone,
        linkId: result.active_link_id,
        url: `${window.location.origin}/rsvp/${encodeURIComponent(result.token)}`,
        expiresAt: result.expires_at,
      };
    },
    [changeLink],
  );
  const revokeLink = useCallback(
    async (guest: RsvpRow) => {
      await changeLink(guest, "revoke");
    },
    [changeLink],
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
      replacingLink,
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
      replacingLink,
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
