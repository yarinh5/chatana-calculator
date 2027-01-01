import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import { withRequestDeadline } from "@/lib/request-deadline";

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
    // A paused refetch would keep reception and map verification waiting for reconnect.
    networkMode: "always",
    refetchOnReconnect: true,
    refetchInterval: active ? 60_000 : false,
    refetchOnWindowFocus: true,
    retry: false,
    gcTime: 0,
    queryFn: ({ signal: parent }) => {
      if (!eventId || !userId) throw new Error("אין אירוע פעיל");
      if (!onlineManager.isOnline()) throw new Error("אין חיבור לרשת");
      return loadCompleteGuestRows<ReceptionMember>((from, to) => {
        const page = supabase
          .rpc("list_workspace_guest_members", { _event_id: eventId }, { count: "exact" })
          .select("id,guest_id,full_name,updated_at")
          .order("id")
          .range(from, to);
        return withRequestDeadline((signal) => page.abortSignal(signal), parent);
      });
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

  const readMembers = useCallback(async () => {
    const requestId = ++loadSeq.current;
    if (!eventId) {
      setMembers([]);
      setLoading(false);
      setError(null);
      setLoadedEventId(null);
      return null;
    }

    setLoading(true);
    setError(null);
    try {
      const rows = await loadCompleteGuestRows<GuestMember>((from, to) => {
        if (requestId !== loadSeq.current) throw new Error("Superseded member request");
        return withRequestDeadline((signal) =>
          supabase
            .rpc("list_workspace_guest_members", { _event_id: eventId }, { count: "exact" })
            .order("id")
            .range(from, to)
            .abortSignal(signal),
        );
      });
      if (requestId !== loadSeq.current) return null;
      // Page by a unique key, then restore the RPC's display order.
      rows.sort(
        (a, b) =>
          a.position - b.position ||
          a.created_at.localeCompare(b.created_at) ||
          a.id.localeCompare(b.id),
      );
      setMembers(rows);
      setLoadedEventId(eventId);
      return rows;
    } catch {
      if (requestId !== loadSeq.current) return null;
      setError("טעינת פירוט המוזמנים נכשלה");
      toast.error("טעינת פירוט המוזמנים נכשלה");
      return null;
    } finally {
      if (requestId === loadSeq.current) setLoading(false);
    }
  }, [eventId]);

  const refresh = useCallback(async () => (await readMembers()) !== null, [readMembers]);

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
    async (guestId: string, values: NewGuestMember, id: string) => {
      const version = contextVersion.current;
      const nextPosition = (membersByGuest[guestId]?.length ?? 0) + 1;
      try {
        const { data, error } = await withRequestDeadline((signal) =>
          supabase
            .from("guest_members")
            .insert({ ...values, id, guest_id: guestId, position: values.position ?? nextPosition })
            .select()
            .abortSignal(signal)
            .single(),
        );
        if (version !== contextVersion.current) return false;
        if (error || data?.id !== id || data.guest_id !== guestId)
          throw Error("Unconfirmed member");
        loadSeq.current += 1;
        setLoading(false);
        setMembers((prev) => [...prev.filter((member) => member.id !== id), data]);
        return true;
      } catch {
        if (version !== contextVersion.current) return false;
        // A timeout can follow a committed INSERT. Never match by name or position.
        const current = await readMembers();
        if (version !== contextVersion.current) return false;
        if (current?.some((member) => member.id === id && member.guest_id === guestId)) return true;
        toast.error("לא התקבל אישור להוספת המשתתף. הפרטים נשמרו בטופס.");
        return false;
      }
    },
    [membersByGuest, readMembers],
  );

  const changeMember = useCallback(
    async (member: GuestMember, updates: GuestMemberUpdate | null) => {
      const version = contextVersion.current;
      const { id, guest_id, updated_at } = member;
      try {
        const { data, error } = await withRequestDeadline((signal) => {
          const table = supabase.from("guest_members");
          const mutation = updates === null ? table.delete() : table.update(updates);
          return mutation
            .eq("id", id)
            .eq("guest_id", guest_id)
            .eq("updated_at", updated_at)
            .select()
            .abortSignal(signal)
            .single();
        });
        if (version !== contextVersion.current) return false;
        if (error?.code === "42501") {
          toast.error(updates === null ? "אין הרשאה למחיקה הזו" : "אין הרשאה לעריכת המשתתף");
          return false;
        }
        if (error || data?.id !== id || data.guest_id !== guest_id)
          throw Error("Unconfirmed member");
        loadSeq.current += 1;
        setLoading(false);
        setMembers((prev) =>
          updates === null
            ? prev.filter((row) => row.id !== id)
            : prev.map((row) => (row.id === id ? data : row)),
        );
        return true;
      } catch {
        if (version !== contextVersion.current) return false;
        toast.error("לא התקבל אישור לשינוי. בדקו את הפרטים העדכניים של המשתתף.");
        await readMembers();
        return false;
      }
    },
    [readMembers],
  );

  return {
    members,
    membersByGuest,
    loading,
    error,
    loadedEventId,
    refresh,
    addMember,
    updateMember: (member: GuestMember, updates: GuestMemberUpdate) =>
      changeMember(member, updates),
    deleteMember: (member: GuestMember) => changeMember(member, null),
  };
}
