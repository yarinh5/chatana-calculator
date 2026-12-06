import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import type { GuestSide } from "@/lib/guest-domain";

export type { GuestSide } from "@/lib/guest-domain";
export type PaymentMethod = "מזומן" | "העברה" | "צ'ק" | "אפליקציה" | "לא ידוע";

export const PAYMENT_METHODS: PaymentMethod[] = ["מזומן", "העברה", "צ'ק", "אפליקציה", "לא ידוע"];

type GuestRow = Database["public"]["Tables"]["guests"]["Row"];
type GuestInsert = Database["public"]["Tables"]["guests"]["Insert"];
type WorkspaceGuestRow =
  Database["public"]["Functions"]["list_workspace_guests"]["Returns"][number];

export type Guest = Omit<GuestRow, "payment_method" | "side"> & {
  side: GuestSide | null;
  payment_method: PaymentMethod | null;
  can_view_gifts?: boolean;
  can_view_attendance?: boolean;
};

export type NewGuest = Omit<GuestInsert, "event_id" | "id" | "created_at" | "updated_at"> & {
  side?: GuestSide | null;
  payment_method?: PaymentMethod | null;
};

export type GuestFilter = "all" | "arrived" | "not_arrived" | "pending" | GuestSide;
export type GuestImportResult = {
  status: "complete" | "incomplete" | "stale" | "busy" | "denied";
  savedCount: number;
};

export function useGuests(
  eventId: string | null,
  readOnly = false,
  extraSearchByGuestId: Record<string, string> = {},
) {
  const [guests, setGuests] = useState<Guest[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [filter, setFilter] = useState<GuestFilter>("all");
  const loadSeq = useRef(0);
  const contextVersion = useRef(0);
  const importPendingVersion = useRef<number | null>(null);

  useLayoutEffect(() => {
    contextVersion.current += 1;
    return () => {
      contextVersion.current += 1;
    };
  }, [eventId]);

  const loadGuests = useCallback(async (): Promise<boolean> => {
    const requestId = ++loadSeq.current;
    const version = contextVersion.current;
    if (!eventId) {
      setGuests([]);
      setError(null);
      setLoading(false);
      setRefreshing(false);
      return false;
    }
    setRefreshing(true);
    try {
      const rows = await loadCompleteGuestRows<WorkspaceGuestRow>((from, to) => {
        if (requestId !== loadSeq.current || version !== contextVersion.current) {
          throw new Error("Guest request is no longer active");
        }
        return supabase
          .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
          .order("id")
          .range(from, to);
      });
      if (requestId !== loadSeq.current || version !== contextVersion.current) return false;
      setGuests(rows.map(rowToGuest));
      setError(null);
      return true;
    } catch {
      if (requestId !== loadSeq.current || version !== contextVersion.current) return false;
      toast.error("שגיאה בטעינת רשימת המוזמנים");
      setError("שגיאה בטעינת רשימת המוזמנים");
      return false;
    } finally {
      if (requestId === loadSeq.current && version === contextVersion.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [eventId]);

  useEffect(() => {
    setGuests([]);
    setError(null);
    setSearchTerm("");
    setFilter("all");
    if (!eventId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    loadGuests();
  }, [eventId, loadGuests]);

  const filteredGuests = useMemo(() => {
    const term = searchTerm.trim();
    return guests
      .filter((g) =>
        term
          ? [
              g.full_name,
              g.phone,
              g.group_category,
              g.relationship,
              g.pickup_location,
              extraSearchByGuestId[g.id],
            ]
              .filter(Boolean)
              .some((value) => String(value).includes(term))
          : true,
      )
      .filter((g) => {
        if (filter === "arrived") return g.arrived === true;
        if (filter === "not_arrived") return g.arrived === false;
        if (filter === "pending") return g.arrived === null;
        if (filter === "חתן" || filter === "כלה" || filter === "משותף") return g.side === filter;
        return true;
      });
  }, [extraSearchByGuestId, guests, searchTerm, filter]);

  const stats = useMemo(() => {
    const totalInvited = guests.reduce((s, g) => s + (g.group_size || 1), 0);
    const arrivedCount = guests
      .filter((g) => g.arrived)
      .reduce((s, g) => s + (g.arrived_count ?? g.group_size ?? 1), 0);
    return {
      totalInvited,
      arrivedCount,
      arrivedRate: totalInvited ? Math.round((arrivedCount / totalInvited) * 100) : 0,
      groups: guests.length,
    };
  }, [guests]);

  const guard = () => {
    if (readOnly) {
      toast.error("מצב צפייה בלבד");
      return true;
    }
    return false;
  };

  const addGuest = async (guest: NewGuest): Promise<boolean> => {
    if (!eventId || guard()) return false;
    const version = contextVersion.current;
    const { data, error } = await supabase.rpc("create_workspace_guest", {
      _email: guest.email ?? undefined,
      _event_id: eventId,
      _full_name: guest.full_name,
      _group_category: guest.group_category ?? undefined,
      _group_size: guest.group_size ?? 1,
      _needs_transport: guest.needs_transport ?? false,
      _notes: guest.notes ?? undefined,
      _phone: guest.phone ?? undefined,
      _pickup_location: guest.pickup_location ?? undefined,
      _relationship: guest.relationship ?? undefined,
      _side: guest.side ?? undefined,
    });
    const sameContext = version === contextVersion.current;
    if (error) {
      if (sameContext) {
        toast.error("הוספת האורח נכשלה");
        await loadGuests();
      }
      return false;
    }
    const created = (data ?? []).map(rowToGuest);
    if (!created.length) {
      if (sameContext) {
        toast.error("הוספת האורח נכשלה");
        await loadGuests();
      }
      return false;
    }
    if (sameContext) {
      // Any older list response could omit this insert. Keep the confirmed row
      // visible and discard those responses, including same-event refetches.
      loadSeq.current += 1;
      setGuests((previous) => {
        const createdIds = new Set(created.map((row) => row.id));
        return [...previous.filter((row) => !createdIds.has(row.id)), ...created];
      });
      setError(null);
      setLoading(false);
      toast.success("האורח נוסף");
    }
    return true;
  };

  const updateGuest = async (id: string, updates: Partial<Guest>): Promise<boolean> => {
    if (!eventId || guard()) return false;
    const version = contextVersion.current;
    const current = guests.find((g) => g.id === id);
    if (!current) return false;
    const next = { ...current, ...updates };
    setGuests((prev) => prev.map((g) => (g.id === id ? { ...g, ...updates } : g)));
    try {
      let updated: Guest | null = null;
      if (
        updates.full_name !== undefined ||
        updates.group_size !== undefined ||
        updates.phone !== undefined ||
        updates.email !== undefined ||
        updates.notes !== undefined ||
        updates.side !== undefined ||
        updates.group_category !== undefined ||
        updates.relationship !== undefined ||
        updates.needs_transport !== undefined ||
        updates.pickup_location !== undefined
      ) {
        const { data, error } = await supabase.rpc("update_workspace_guest_details", {
          _email: next.email ?? undefined,
          _full_name: next.full_name,
          _group_category: next.group_category ?? undefined,
          _group_size: next.group_size,
          _guest_id: id,
          _needs_transport: next.needs_transport,
          _notes: next.notes ?? undefined,
          _phone: next.phone ?? undefined,
          _pickup_location: next.pickup_location ?? undefined,
          _relationship: next.relationship ?? undefined,
          _side: next.side ?? undefined,
        });
        if (version !== contextVersion.current) return false;
        if (error) throw error;
        updated = rowToGuest((data ?? [])[0]);
      }
      if (updates.gift_amount !== undefined || updates.payment_method !== undefined) {
        const { data, error } = await supabase.rpc("update_workspace_guest_gift", {
          _gift_amount: next.gift_amount ?? 0,
          _guest_id: id,
          _payment_method: next.payment_method ?? undefined,
        });
        if (version !== contextVersion.current) return false;
        if (error) throw error;
        updated = rowToGuest((data ?? [])[0]);
      }
      if (updates.arrived !== undefined || updates.arrived_count !== undefined) {
        const { data, error } = await supabase.rpc("update_workspace_guest_attendance", {
          _arrived: next.arrived ?? false,
          _arrived_count: next.arrived_count ?? undefined,
          _guest_id: id,
        });
        if (version !== contextVersion.current) return false;
        if (error) throw error;
        updated = rowToGuest((data ?? [])[0]);
      }
      if (updated && version === contextVersion.current) {
        setGuests((prev) =>
          version === contextVersion.current ? prev.map((g) => (g.id === id ? updated : g)) : prev,
        );
      }
      return version === contextVersion.current;
    } catch (cause) {
      if (version !== contextVersion.current) return false;
      const giftConflict =
        typeof cause === "object" &&
        cause !== null &&
        "code" in cause &&
        cause.code === "PT409" &&
        "message" in cause &&
        cause.message === "GIFT_DETAILS_EXIST";
      toast.error(
        giftConflict
          ? "לקבוצה יש מתנות מפורטות. ערכו אותן באזור ׳מתנות מפורטות׳ בהמשך העמוד."
          : "העדכון נכשל",
      );
      await loadGuests();
      return false;
    }
  };

  const deleteGuest = async (id: string): Promise<boolean> => {
    if (!eventId || guard()) return false;
    const version = contextVersion.current;
    setGuests((prev) => prev.filter((g) => g.id !== id));
    const { data, error } = await supabase.rpc("delete_workspace_guest", { _guest_id: id });
    if (version !== contextVersion.current) return false;
    if (error) {
      toast.error("המחיקה נכשלה");
      await loadGuests();
      return false;
    }
    if (!data) {
      toast.error("המחיקה נכשלה");
      await loadGuests();
      return false;
    }
    return true;
  };

  const importGuests = async (list: NewGuest[]): Promise<GuestImportResult> => {
    if (!eventId || guard()) return { status: "denied", savedCount: 0 };
    if (list.length === 0) return { status: "incomplete", savedCount: 0 };
    const version = contextVersion.current;
    if (importPendingVersion.current === version) return { status: "busy", savedCount: 0 };
    importPendingVersion.current = version;
    const created: Guest[] = [];
    const publishConfirmed = () => {
      if (version !== contextVersion.current || created.length === 0) return;
      loadSeq.current += 1;
      setGuests((previous) => {
        if (version !== contextVersion.current) return previous;
        const confirmedIds = new Set(created.map((row) => row.id));
        return [...previous.filter((row) => !confirmedIds.has(row.id)), ...created];
      });
      setError(null);
      setLoading(false);
    };
    try {
      for (const guest of list) {
        if (version !== contextVersion.current)
          return { status: "stale", savedCount: created.length };
        try {
          const { data, error } = await supabase.rpc("create_workspace_guest", {
            _email: guest.email ?? undefined,
            _event_id: eventId,
            _full_name: guest.full_name,
            _group_category: guest.group_category ?? undefined,
            _group_size: guest.group_size ?? 1,
            _needs_transport: guest.needs_transport ?? false,
            _notes: guest.notes ?? undefined,
            _phone: guest.phone ?? undefined,
            _pickup_location: guest.pickup_location ?? undefined,
            _relationship: guest.relationship ?? undefined,
            _side: guest.side ?? undefined,
          });
          if (version !== contextVersion.current)
            return { status: "stale", savedCount: created.length };
          if (error || data?.length !== 1)
            throw error ?? new Error("Guest RPC did not return one row");
          created.push(rowToGuest(data[0]));
        } catch {
          if (version !== contextVersion.current)
            return { status: "stale", savedCount: created.length };
          toast.error(
            created.length
              ? `${created.length} קבוצות נשמרו; הייבוא נעצר לפני השלמת הרשימה`
              : "הייבוא נכשל לפני שאושרה שמירת קבוצה",
          );
          publishConfirmed();
          await loadGuests();
          if (version !== contextVersion.current)
            return { status: "stale", savedCount: created.length };
          return { status: "incomplete", savedCount: created.length };
        }
      }
      if (version !== contextVersion.current)
        return { status: "stale", savedCount: created.length };
      publishConfirmed();
      toast.success(`יובאו ${created.length} קבוצות מוזמנים`);
      return { status: "complete", savedCount: created.length };
    } finally {
      if (importPendingVersion.current === version) importPendingVersion.current = null;
    }
  };

  return {
    allGuests: guests,
    guests: filteredGuests,
    loading,
    refreshing,
    error,
    stats,
    searchTerm,
    setSearchTerm,
    filter,
    setFilter,
    addGuest,
    updateGuest,
    deleteGuest,
    importGuests,
    reload: loadGuests,
  };
}

function rowToGuest(row: WorkspaceGuestRow | undefined): Guest {
  if (!row) throw new Error("Guest RPC did not return a row");
  return {
    ...row,
    arrived: row.arrived ?? null,
    arrived_count: row.arrived_count ?? null,
    email: row.email ?? null,
    gift_amount: row.gift_amount ?? 0,
    group_category: row.group_category ?? null,
    needs_transport: row.needs_transport ?? false,
    notes: row.notes ?? null,
    payment_method: (row.payment_method ?? null) as PaymentMethod | null,
    phone: row.phone ?? null,
    pickup_location: row.pickup_location ?? null,
    relationship: row.relationship ?? null,
    side: (row.side ?? null) as GuestSide | null,
  };
}
