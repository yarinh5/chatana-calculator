import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";

export type GuestMember = Database["public"]["Tables"]["guest_members"]["Row"];
export type NewGuestMember = Omit<
  Database["public"]["Tables"]["guest_members"]["Insert"],
  "guest_id" | "id" | "created_at" | "updated_at"
>;
export type GuestMemberUpdate = Omit<
  Database["public"]["Tables"]["guest_members"]["Update"],
  "guest_id" | "id" | "created_at" | "updated_at"
>;

// Reception needs current identities, not dietary, age or accessibility details.
type ReceptionMember = Pick<GuestMember, "id" | "guest_id" | "full_name" | "updated_at">;

export function useReceptionMembers(eventId: string | null, userId: string | null) {
  const active = !!eventId && !!userId;
  const query = useQuery({
    queryKey: ["reception-members", userId, eventId],
    enabled: active,
    refetchInterval: active ? 60_000 : false,
    refetchOnWindowFocus: true,
    retry: false,
    gcTime: 0,
    queryFn: ({ signal }) => {
      if (!eventId || !userId) throw new Error("אין אירוע פעיל");
      return loadCompleteGuestRows<ReceptionMember>((from, to) =>
        supabase
          .rpc("list_workspace_guest_members", { _event_id: eventId }, { count: "exact" })
          .select("id,guest_id,full_name,updated_at")
          .order("id")
          .range(from, to)
          .abortSignal(signal),
      );
    },
  });
  const members = active && query.isSuccess && query.fetchStatus === "idle" ? query.data : null;
  const versions = useMemo(
    () => members && new Map(members.map((row) => [row.id, row.updated_at])),
    [members],
  );
  return {
    members,
    versions,
    refreshing: query.isFetching,
    unavailable: active && !members && !query.isFetching,
    refresh: async () => {
      if (!active) return false;
      const updated = await query.refetch();
      return updated.isSuccess && updated.fetchStatus === "idle";
    },
  };
}

export function useGuestMembers(eventId: string | null) {
  const [members, setMembers] = useState<GuestMember[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedEventId, setLoadedEventId] = useState<string | null>(null);
  const loadSeq = useRef(0);
  const contextVersion = useRef(0);

  const refresh = useCallback(async () => {
    const requestId = ++loadSeq.current;
    if (!eventId) {
      setMembers([]);
      setLoading(false);
      setError(null);
      setLoadedEventId(null);
      return false;
    }

    setLoading(true);
    setError(null);
    try {
      const rows = await loadCompleteGuestRows<GuestMember>((from, to) => {
        if (requestId !== loadSeq.current) throw new Error("Superseded member request");
        return supabase
          .rpc("list_workspace_guest_members", { _event_id: eventId }, { count: "exact" })
          .order("id")
          .range(from, to);
      });
      if (requestId !== loadSeq.current) return false;
      // Page by a unique key, then restore the RPC's display order.
      rows.sort(
        (a, b) =>
          a.position - b.position ||
          a.created_at.localeCompare(b.created_at) ||
          a.id.localeCompare(b.id),
      );
      setMembers(rows);
      setLoadedEventId(eventId);
      return true;
    } catch {
      if (requestId !== loadSeq.current) return false;
      setError("טעינת פירוט המוזמנים נכשלה");
      toast.error("טעינת פירוט המוזמנים נכשלה");
      return false;
    } finally {
      if (requestId === loadSeq.current) setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    setMembers([]);
    setError(null);
    void refresh();
    return () => {
      loadSeq.current += 1;
      contextVersion.current += 1;
    };
  }, [refresh]);

  const membersByGuest = useMemo(
    () =>
      members.reduce<Record<string, GuestMember[]>>((acc, member) => {
        acc[member.guest_id] = [...(acc[member.guest_id] ?? []), member];
        return acc;
      }, {}),
    [members],
  );

  const addMember = useCallback(
    async (guestId: string, values: NewGuestMember = {}) => {
      const nextPosition = (membersByGuest[guestId]?.length ?? 0) + 1;
      try {
        const { data, error: addError } = await supabase
          .from("guest_members")
          .insert({ ...values, guest_id: guestId, position: values.position ?? nextPosition })
          .select()
          .single();

        if (addError) throw addError;

        setMembers((prev) => [...prev, data as GuestMember]);
        return true;
      } catch {
        toast.error("הוספת משתתף נכשלה");
        await refresh();
        return false;
      }
    },
    [membersByGuest, refresh],
  );

  const updateMember = useCallback(
    async (id: string, updates: GuestMemberUpdate) => {
      try {
        const { data, error: updateError } = await supabase
          .from("guest_members")
          .update(updates)
          .eq("id", id)
          .select()
          .single();

        if (updateError) throw updateError;

        setMembers((prev) =>
          prev.map((member) => (member.id === id ? (data as GuestMember) : member)),
        );
        return true;
      } catch {
        toast.error("עדכון משתתף נכשל");
        await refresh();
        return false;
      }
    },
    [refresh],
  );

  const deleteMember = useCallback(
    async (id: string) => {
      const version = contextVersion.current;
      try {
        const { data, error: deleteError } = await supabase
          .from("guest_members")
          .delete()
          .eq("id", id)
          .select("id")
          .single();
        if (version !== contextVersion.current) return false;
        if (deleteError?.code === "42501") {
          toast.error("אין הרשאה למחיקה הזו");
          return false;
        }
        if (deleteError || data?.id !== id) throw new Error("Member deletion not confirmed");
        loadSeq.current += 1;
        setLoading(false);
        setMembers((prev) => prev.filter((member) => member.id !== id));
        return true;
      } catch {
        if (version !== contextVersion.current) return false;
        toast.error("מחיקת משתתף נכשלה");
        await refresh();
        return false;
      }
    },
    [refresh],
  );

  return {
    members,
    membersByGuest,
    loading,
    error,
    loadedEventId,
    refresh,
    addMember,
    updateMember,
    deleteMember,
  };
}
