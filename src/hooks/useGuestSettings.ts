import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";

export type GuestSettings = Pick<
  Database["public"]["Tables"]["guest_settings"]["Row"],
  "total_invited" | "attendance_rate" | "reserve" | "avg_envelope_price"
>;
type Changes = Partial<GuestSettings>;
type Draft = { scope: string; changes: Changes; status: "saving" | "failed" };
const fields = "total_invited,attendance_rate,reserve,avg_envelope_price";

// A route can mount while the previous calculator's final PATCH is still in flight.
// Track only outstanding requests, never settings belonging to another account.
const writes = new Map<string, Promise<void>>();
export function waitForGuestSettingsSave(userId: string | null, eventId: string) {
  return writes.get(`${userId}:${eventId}`);
}

const retryKey = (scope: string) => ["guest-settings-retry", scope];

// Observe the current workspace's in-memory error even if the user has already
// left the calculator. This query never makes a network request.
export function useGuestSettingsWarning(eventId: string | null) {
  const { user } = useAuth();
  const retry = useQuery<Changes | null, Error, boolean>({
    queryKey: retryKey(`${user?.id}:${eventId}`),
    enabled: false,
    queryFn: () => null,
    select: (patch) => !!patch,
  });
  return !!user && !!eventId && retry.data === true;
}

export function useGuestSettings(eventId: string, canView: boolean, canEdit: boolean) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const scope = `${userId}:${eventId}`;
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft | null>(null);
  const controls = useRef<{
    edit: (changes: Changes) => void;
    retry: () => void;
    discard: () => void;
    allow: (enabled: boolean) => void;
  } | null>(null);
  const saved = useQuery({
    queryKey: ["calculator-guest-settings", scope],
    enabled: canView && !!userId,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () => {
      await waitForGuestSettingsSave(userId, eventId);
      const { data, error } = await supabase
        .from("guest_settings")
        .select(fields)
        .eq("event_id", eventId)
        .maybeSingle();
      if (error) throw new Error("שגיאה בטעינת הגדרות אורחים");
      return data;
    },
  });

  // Only an editor with an actual saved row can schedule a change. Keep an
  // unsuccessful patch in memory for a return to this user's event, not on disk.
  const ready = canView && !!saved.data && !saved.error;
  const editable = canEdit && ready;
  useLayoutEffect(() => {
    if (!userId || !ready) return;
    const failedKey = retryKey(scope);
    let failed = { ...client.getQueryData<Changes>(failedKey) };
    let pending: Changes = {};
    let sending: Changes | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attached = true;
    let allowed = false;

    function publish() {
      if (!attached) return;
      const changes = { ...failed, ...sending, ...pending };
      const status = sending || Object.keys(pending).length ? "saving" : "failed";
      setDraft(Object.keys(changes).length ? { scope, changes, status } : null);
    }

    async function persist() {
      while (Object.keys(pending).length) {
        const patch = pending;
        sending = patch;
        pending = {};
        try {
          const {
            data: { session },
          } = await supabase.auth.getSession();
          if (!allowed || session?.user.id !== userId) throw new Error("Editing unavailable");
          const { data, error } = await supabase
            .from("guest_settings")
            .update(patch)
            .eq("event_id", eventId)
            .select(`event_id,${fields}`)
            .single();
          if (error || data?.event_id !== eventId) throw new Error("Settings not saved");
          for (const key of Object.keys(patch) as (keyof GuestSettings)[]) delete failed[key];
          if (attached) {
            const key = ["calculator-guest-settings", scope];
            await client.cancelQueries({ queryKey: key, exact: true });
            if (attached) client.setQueryData(key, data);
          }
          void client.invalidateQueries({ queryKey: ["budget-health-source", eventId, userId] });
          void client.invalidateQueries({
            queryKey: ["scenario-baseline", userId, eventId, "settings"],
          });
        } catch {
          // A later edit to another field must not replay the failed patch.
          failed = { ...failed, ...patch };
        }
        if (Object.keys(failed).length) client.setQueryData(failedKey, { ...failed });
        else if (client.getQueryData(failedKey)) client.setQueryData(failedKey, null);
        sending = null;
        publish();
      }
    }

    function flush() {
      clearTimeout(timer);
      timer = undefined;
      if (sending || !Object.keys(pending).length) return;
      const request = persist().finally(() => writes.delete(scope));
      writes.set(scope, request);
    }

    publish();
    controls.current = {
      allow(enabled) {
        allowed = enabled;
        if (!allowed && timer) {
          clearTimeout(timer);
          timer = undefined;
          failed = { ...failed, ...pending };
          pending = {};
          client.setQueryData(failedKey, { ...failed });
          publish();
        }
      },
      edit(changes) {
        if (!allowed) return;
        pending = { ...pending, ...changes };
        publish();
        if (!sending) {
          clearTimeout(timer);
          timer = setTimeout(flush, 500);
        }
      },
      retry() {
        if (!allowed || sending || timer) return;
        pending = { ...failed };
        publish();
        flush();
      },
      discard() {
        if (sending || timer) return;
        failed = {};
        client.setQueryData(failedKey, null);
        publish();
        void client.invalidateQueries({ queryKey: ["calculator-guest-settings", scope] });
      },
    };
    return () => {
      controls.current = null;
      attached = false;
      if (timer) flush();
    };
  }, [client, ready, eventId, scope, userId]);

  useLayoutEffect(() => {
    controls.current?.allow(editable);
  }, [editable, scope]);

  const current = editable && draft?.scope === scope ? draft : null;
  useEffect(() => {
    if (!current) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [current]);

  return {
    settings: canView && saved.data ? { ...saved.data, ...current?.changes } : null,
    loading: canView && !!userId && saved.isPending,
    error: canView && (!userId || !!saved.error),
    reload: saved.refetch,
    status: current?.status,
    edit: (changes: Changes) => controls.current?.edit(changes),
    retry: () => controls.current?.retry(),
    discard: () => controls.current?.discard(),
  };
}
