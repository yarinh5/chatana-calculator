import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import { withRequestDeadline } from "@/lib/request-deadline";
import { contactSearch } from "@/lib/contact-import";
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
export type ReceptionConflicts = ReadonlyMap<string, { reason: "changed" | "unconfirmed" }>;
export type GuestImportResult = {
  status: "complete" | "incomplete" | "stale" | "busy" | "denied";
  savedCount: number;
};

export type GuestAddResult = "saved" | "rejected" | "unconfirmed" | "stale";

async function createGuestRow(eventId: string, guest: NewGuest) {
  try {
    const { data, error, status } = await supabase.rpc("create_workspace_guest", {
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
    // This RPC inserts on every call. A lost acknowledgement is not a rejection.
    if (error) {
      const rejected =
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        /^(?:[A-Z0-9]{5}|PGRST[0-9]+)$/.test(error.code);
      return { status: rejected ? "rejected" : "unconfirmed" } as const;
    }
    const row = Array.isArray(data) && data.length === 1 ? data[0] : null;
    if (
      !row?.id ||
      row.event_id !== eventId ||
      row.full_name !== guest.full_name.trim() ||
      row.group_size !== (guest.group_size ?? 1)
    ) {
      return { status: "unconfirmed" } as const;
    }
    return { status: "saved", guest: rowToGuest(row) } as const;
  } catch {
    return { status: "unconfirmed" } as const;
  }
}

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
  const receptionPending = useRef(new Map<string, number>());
  const deletePending = useRef(new Map<string, number>());
  const [receptionConflicts, setReceptionConflicts] = useState<ReceptionConflicts>(new Map());

  useLayoutEffect(() => {
    contextVersion.current += 1;
    return () => {
      contextVersion.current += 1;
    };
  }, [eventId]);

  const loadGuests = useCallback(
    async (reviewConflicts = false, background?: AbortSignal): Promise<boolean> => {
      const requestId = ++loadSeq.current;
      const version = contextVersion.current;
      if (!eventId) {
        setGuests([]);
        setError(null);
        setLoading(false);
        setRefreshing(false);
        return false;
      }
      if (!background) setRefreshing(true);
      const current = () =>
        !background?.aborted && requestId === loadSeq.current && version === contextVersion.current;
      try {
        const rows = await loadCompleteGuestRows<WorkspaceGuestRow>((from, to) => {
          if (!current()) throw new Error("Guest request is no longer active");
          const query = supabase
            .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
            .order("id")
            .range(from, to);
          // Foreground refreshes also gate completion of a contact import.
          return withRequestDeadline((signal) => query.abortSignal(signal), background);
        });
        if (!current()) return false;
        setGuests(rows.map(rowToGuest));
        // Background reloads from categories, import and the ledger must not unlock older drafts.
        if (reviewConflicts) setReceptionConflicts(new Map());
        setError(null);
        return true;
      } catch {
        if (!current()) return false;
        if (!background) toast.error("שגיאה בטעינת רשימת המוזמנים");
        setError("שגיאה בטעינת רשימת המוזמנים");
        return false;
      } finally {
        if (current() && !background) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [eventId],
  );

  useEffect(() => {
    setGuests([]);
    setReceptionConflicts(new Map());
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
    const matchesContact = contactSearch(term);
    return guests
      .filter(
        (g) =>
          !term ||
          matchesContact(g.full_name, g.phone ? [g.phone] : []) ||
          [
            g.phone,
            g.group_category,
            g.relationship,
            g.pickup_location,
            extraSearchByGuestId[g.id],
          ].some((value) => value?.includes(term)),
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

  function discardPendingGuestRead() {
    // A superseded read skips its finally block's state update. Finish its
    // loading state here, without dismissing conflicts that still need review.
    loadSeq.current += 1;
    setRefreshing(false);
  }

  function applyGuestSave(submitted: Guest, confirmed: Guest, version: number) {
    discardPendingGuestRead();
    setGuests((previous) => {
      if (version !== contextVersion.current) return previous;
      return previous.map((row) => {
        if (row.id !== submitted.id) return row;
        // A list refresh may already include another operator's subsequent write.
        // Even at the same revision, a newer read can have narrower permissions.
        let next = row.updated_at === submitted.updated_at ? confirmed : row;
        if (row.can_view_gifts === false || confirmed.can_view_gifts === false) {
          next = { ...next, can_view_gifts: false, gift_amount: 0, payment_method: null };
        }
        if (row.can_view_attendance === false || confirmed.can_view_attendance === false) {
          next = { ...next, can_view_attendance: false, arrived: null, arrived_count: null };
        }
        return next;
      });
    });
  }

  const addGuest = async (guest: NewGuest): Promise<GuestAddResult> => {
    if (!eventId || guard() || error) return "rejected";
    const version = contextVersion.current;
    const result = await createGuestRow(eventId, guest);
    if (version !== contextVersion.current) return "stale";
    if (result.status !== "saved") return result.status;
    const created = result.guest;
    discardPendingGuestRead();
    setGuests((previous) => {
      if (version !== contextVersion.current) return previous;
      return [...previous.filter((row) => row.id !== created.id), created];
    });
    setError(null);
    setLoading(false);
    toast.success("האורח נוסף");
    return "saved";
  };

  // An interrupted write may already have committed. Only an unchanged revision
  // permits another manual attempt without review. Never advance a draft here.
  async function checkReceptionRevision(guest: Guest, version: number) {
    const check = { reason: "unconfirmed" } as const;
    setReceptionConflicts((previous) => new Map(previous).set(guest.id, check));
    try {
      const { data, error } = await withRequestDeadline((signal) =>
        supabase
          .rpc("list_workspace_guests", { _event_id: guest.event_id })
          .select("id,event_id,updated_at")
          .eq("id", guest.id)
          .abortSignal(signal)
          .single(),
      );
      if (
        version !== contextVersion.current ||
        error ||
        data?.id !== guest.id ||
        data.event_id !== guest.event_id ||
        data.updated_at !== guest.updated_at
      )
        return;
      setReceptionConflicts((previous) => {
        if (previous.get(guest.id) !== check) return previous;
        const next = new Map(previous);
        next.delete(guest.id);
        return next;
      });
    } catch {
      // The operator can review the group through an explicit list refresh.
    }
  }

  const updateReception = async (
    guest: Guest,
    updates: Partial<Guest>,
    version: number,
    onCommitted?: (revision: string) => void,
  ): Promise<boolean> => {
    const { id } = guest;
    if (
      !eventId ||
      guest.event_id !== eventId ||
      !guest.updated_at ||
      receptionConflicts.has(id) ||
      receptionPending.current.get(id) === version
    )
      return false;

    const arrival = updates.arrived !== undefined || updates.arrived_count !== undefined;
    const gift = updates.gift_amount !== undefined || updates.payment_method !== undefined;
    if (arrival === gift) return false;
    const count = updates.arrived_count;
    if (
      arrival &&
      (count == null ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count > guest.group_size ||
        (updates.arrived !== undefined && updates.arrived !== count > 0))
    )
      return false;
    if (gift && updates.gift_amount == null) return false;

    receptionPending.current.set(id, version);
    try {
      const { data, error } = await withRequestDeadline((signal) =>
        supabase
          .rpc("set_workspace_guest_reception", {
            _event_id: eventId,
            _guest_id: id,
            // The raw DB value preserves the fractional seconds used by the row lock.
            _expected_updated_at: guest.updated_at,
            ...(arrival
              ? { _arrived_count: count ?? undefined }
              : {
                  _gift_amount: updates.gift_amount ?? undefined,
                  _payment_method: updates.payment_method ?? undefined,
                }),
          })
          .abortSignal(signal)
          .single(),
      );
      if (version !== contextVersion.current) return false;
      if (error?.code === "PT409") {
        setReceptionConflicts((previous) => new Map(previous).set(id, { reason: "changed" }));
        if (error.message === "GIFT_DETAILS_EXIST") {
          toast.error("למתנה יש פרטים נוספים. ערכו אותה באזור מתנות מפורטות.");
        }
        return false;
      }
      if (error || !data || data.id !== id || data.event_id !== eventId || !data.updated_at)
        throw error ?? new Error("Guest mismatch");
      const updated = rowToGuest(data);
      applyGuestSave(guest, updated, version);
      onCommitted?.(updated.updated_at);
      return true;
    } catch {
      // Leave other groups usable even if the verification also stalls.
      if (version === contextVersion.current) void checkReceptionRevision(guest, version);
      return false;
    } finally {
      if (receptionPending.current.get(id) === version) receptionPending.current.delete(id);
    }
  };

  const updateGuest = async (
    id: string,
    updates: Partial<Guest>,
    onCommitted?: (revision: string) => void,
  ): Promise<boolean> => {
    if (!eventId || guard()) return false;
    const version = contextVersion.current;
    const current = guests.find((g) => g.id === id);
    if (!current) return false;
    if (
      updates.arrived !== undefined ||
      updates.arrived_count !== undefined ||
      updates.gift_amount !== undefined ||
      updates.payment_method !== undefined
    ) {
      return updateReception(current, updates, version, onCommitted);
    }
    if (!updates.updated_at || updates.updated_at !== current.updated_at) return false;
    const next = { ...current, ...updates };
    try {
      const { data, error } = await supabase
        .rpc("save_workspace_guest_details", {
          _event_id: eventId,
          _expected_updated_at: updates.updated_at,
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
        })
        .single();
      if (version !== contextVersion.current) return false;
      if (error || !data || data.id !== id || data.event_id !== eventId || !data.updated_at)
        throw error ?? new Error("Guest mismatch");
      const updated = rowToGuest(data);
      applyGuestSave(current, updated, version);
      onCommitted?.(updated.updated_at);
      return true;
    } catch {
      if (version !== contextVersion.current) return false;
      await loadGuests();
      return false;
    }
  };

  const deleteGuest = async (id: string): Promise<boolean> => {
    if (!eventId || guard()) return false;
    const version = contextVersion.current;
    if (deletePending.current.get(id) === version) return false;
    deletePending.current.set(id, version);
    try {
      const { data, error } = await supabase.rpc("delete_workspace_guest", { _guest_id: id });
      if (version !== contextVersion.current) return false;
      if (error?.code === "42501") {
        toast.error("אין הרשאה למחיקה הזו");
        return false;
      }
      if (error || data !== true) throw new Error("Guest deletion not confirmed");

      discardPendingGuestRead();
      setGuests((prev) =>
        version === contextVersion.current ? prev.filter((guest) => guest.id !== id) : prev,
      );
      return true;
    } catch {
      if (version !== contextVersion.current) return false;
      toast.error("המחיקה נכשלה");
      await loadGuests();
      return false;
    } finally {
      if (deletePending.current.get(id) === version) deletePending.current.delete(id);
    }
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
      discardPendingGuestRead();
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
        const result = await createGuestRow(eventId, guest);
        if (version !== contextVersion.current)
          return { status: "stale", savedCount: created.length };
        if (result.status !== "saved") {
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
        created.push(result.guest);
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
    refreshReceptionGuests: () => loadGuests(true),
    receptionConflicts,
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
