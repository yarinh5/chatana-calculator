import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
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

type ContactMark = "contact" | "reminder";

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
  const settingsRequest = useRef<symbol | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const pendingContactRef = useRef(new Map<string, ContactMark>());
  const [pendingContacts, setPendingContacts] = useState<ReadonlyMap<string, ContactMark>>(
    new Map(),
  );
  useLayoutEffect(() => {
    setSavingSettings(false);
    setPendingContacts((current) => (current.size ? new Map() : current));
    return () => {
      settingsRequest.current = null;
      pendingContactRef.current = new Map();
    };
  }, [eventId, userId]);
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
      if (typeof data?.rsvp_collect_dietary !== "boolean") throw Error("RSVP_SETTINGS_UNAVAILABLE");
      return data;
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
    async (row: RsvpRow, type: ContactMark) => {
      const guestId = row.guest_id;
      const pending = pendingContactRef.current;
      // A reminder also records contact, so the two actions share a lock per group.
      if (!eventId || !userId || rowsQuery.error || pending.has(guestId)) return false;
      pending.set(guestId, type);
      setPendingContacts(new Map(pending));
      try {
        const response = await withRequestDeadline((signal) =>
          supabase
            .rpc("mark_guest_rsvp_contact", {
              _contact_type: type,
              _guest_id: guestId,
            })
            .abortSignal(signal),
        ).catch(() => null);
        if (pending !== pendingContactRef.current) return false;

        const result = response?.data?.[0];
        const field = type === "reminder" ? "last_reminder_at" : "last_contact_at";
        const acknowledged =
          !response?.error &&
          response?.data?.length === 1 &&
          result?.guest_id === guestId &&
          !!result[field];
        const list = await refetchRows().catch(() => null);
        if (pending !== pendingContactRef.current) return false;

        if (response?.error && response.status >= 400 && response.status < 500) {
          toast.error("לא ניתן לשמור את הסימון לקבוצה זו.");
          return false;
        }
        if (!list?.isSuccess || list.fetchStatus !== "idle") {
          toast.warning(
            acknowledged
              ? "הסימון נשמר. רעננו את הרשימה כדי לראות את העדכון."
              : "לא ניתן לאמת את הסימון. רעננו את הרשימה לפני סימון נוסף.",
          );
          return acknowledged;
        }
        const current = list.data.find((item) => item.guest_id === guestId);
        if (!acknowledged) {
          // Another organizer may have recorded the same action. Report only
          // the visible state, without attributing it or replaying the write.
          if (current?.[field] && current[field] !== row[field]) {
            toast.info(
              type === "reminder"
                ? "ברשימה מופיע מועד תזכורת מעודכן."
                : "ברשימה מופיע מועד יצירת קשר מעודכן.",
            );
          } else {
            toast.warning("לא ניתן לאמת את הסימון. בדקו את מועד הפנייה ברשימה.");
          }
          return false;
        }
        if (current?.[field] !== result[field]) {
          toast.warning("הסימון השתנה בינתיים. בדקו את המועד העדכני ברשימה.");
          return false;
        }
        toast.success(type === "reminder" ? "מועד התזכורת נשמר" : "מועד יצירת הקשר נשמר");
        return true;
      } finally {
        if (pending === pendingContactRef.current) {
          pending.delete(guestId);
          setPendingContacts(new Map(pending));
        }
      }
    },
    [eventId, userId, rowsQuery.error, refetchRows],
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
      if (
        !eventId ||
        !userId ||
        settingsRequest.current ||
        !settingsQuery.isSuccess ||
        settingsQuery.isFetching
      )
        return false;
      const request = Symbol();
      settingsRequest.current = request;
      setSavingSettings(true);
      try {
        const response = await withRequestDeadline((signal) =>
          supabase
            .rpc("set_workspace_rsvp_settings", {
              _event_id: eventId,
              _rsvp_collect_dietary: collectDietary,
            })
            .abortSignal(signal),
        ).catch(() => null);
        if (settingsRequest.current !== request) return false;
        const current = await refetchSettings().catch(() => null);
        if (settingsRequest.current !== request) return false;
        if (response?.error && response.status >= 400 && response.status < 500) {
          toast.error("שמירת הגדרות RSVP נכשלה");
          return false;
        }
        if (!current?.isSuccess || current.fetchStatus !== "idle") return false;
        const confirmed =
          !response?.error &&
          response?.data?.length === 1 &&
          response.data[0]?.rsvp_collect_dietary === collectDietary;
        if (current.data.rsvp_collect_dietary !== collectDietary) {
          toast.warning(
            confirmed
              ? "ההגדרה השתנתה בינתיים. מוצגת הבחירה העדכנית."
              : "לא ניתן לאמת את השמירה. בדקו את הבחירה העדכנית.",
          );
          return false;
        }
        if (confirmed) toast.success("ההגדרות נשמרו");
        else
          toast.info(
            collectDietary ? "איסוף הערות תזונה פעיל כעת." : "איסוף הערות תזונה כבוי כעת.",
          );
        return true;
      } finally {
        if (settingsRequest.current === request) {
          settingsRequest.current = null;
          setSavingSettings(false);
        }
      }
    },
    [eventId, userId, settingsQuery.isSuccess, settingsQuery.isFetching, refetchSettings],
  );

  const rows = rowsQuery.data ?? EMPTY_RSVP_ROWS;
  const hasRowsData = !!rowsQuery.data;
  const rowsLoadedHere = rowsQuery.isFetchedAfterMount && rowsQuery.isSuccess;
  const hasSettingsData = !!settingsQuery.data;
  const fatalError =
    (rowsQuery.error && !hasRowsData) || (settingsQuery.error && !hasSettingsData)
      ? (rowsQuery.error ?? settingsQuery.error)
      : null;

  return useMemo(
    () => ({
      rows,
      settings: settingsQuery.data ?? { rsvp_collect_dietary: false },
      settingsUnavailable: settingsQuery.isError,
      settingsBusy: savingSettings || settingsQuery.isFetching,
      retrySettings: refetchSettings,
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
      pendingContacts,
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
      markContact,
      pendingContacts,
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
      savingSettings,
      refetchSettings,
      settingsQuery.isError,
      settingsQuery.data,
      settingsQuery.isFetching,
      settingsQuery.isLoading,
      updateSettings,
    ],
  );
}
