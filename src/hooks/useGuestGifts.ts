import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { allOverviewRows } from "@/lib/dashboard-overview";

// These RPCs are introduced by the Phase 9 migration. Generated Supabase types
// will replace this narrow adapter after that migration is applied to Wedding.
type RpcError = { code?: string; message: string };
type RpcResult = { data: unknown; error: RpcError | null; count: number | null };
type RpcCall = PromiseLike<RpcResult> & {
  range: (from: number, to: number) => PromiseLike<RpcResult>;
  order: (column: string, options: { ascending: boolean }) => RpcCall;
};
const giftClient = supabase as unknown as {
  rpc: (name: string, args: Record<string, unknown>, options?: { count: "exact" }) => RpcCall;
};

export type GuestGift = {
  id: string;
  event_id: string;
  guest_id: string;
  member_id: string | null;
  legacy_slot: boolean;
  amount: number;
  payment_method: string | null;
  received_on: string | null;
  check_due_on: string | null;
  deposit_status: "not_applicable" | "pending" | "deposited";
  deposited_on: string | null;
  notes: string | null;
  version: number;
};

export type GiftDraft = {
  id: string;
  guestId: string;
  memberId: string | null;
  expectedVersion: number | null;
  amount: number;
  paymentMethod: string | null;
  receivedOn: string | null;
  checkDueOn: string | null;
  depositStatus: GuestGift["deposit_status"];
  depositedOn: string | null;
  notes: string | null;
};

export type GiftMutationResult =
  { ok: true; warning: string | null } | { ok: false; message: string };

const PAGE_SIZE = 500;

function giftError(error: RpcError | null): string {
  if (error?.code === "PT409") return "המתנה השתנתה במקום אחר. רעננו את הרשימה ונסו שוב.";
  if (error?.code === "23505") return "ייתכן שהמתנה כבר נשמרה. בדקו אותה ברשימה לפני ניסיון נוסף.";
  if (error?.code === "42501") return "אין הרשאה לעריכת מתנות בסביבת העבודה הזו.";
  return "המתנה לא נשמרה. בדקו את הפרטים ונסו שוב.";
}

export function useGuestGifts(eventId: string | null) {
  const [entries, setEntries] = useState<GuestGift[]>([]);
  const [loadedEventId, setLoadedEventId] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!eventId);
  const [refreshing, setRefreshing] = useState(false);
  const [ledgerRevision, setLedgerRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const versionRef = useRef(0);
  const requestRef = useRef(0);
  const pendingRef = useRef(false);

  useLayoutEffect(() => {
    versionRef.current += 1;
    pendingRef.current = false;
    setEntries([]);
    setLoadedEventId(null);
    setRefreshing(false);
    setError(null);
    setLoading(!!eventId);
    return () => {
      versionRef.current += 1;
    };
  }, [eventId]);

  const refresh = useCallback(async (): Promise<boolean> => {
    const version = versionRef.current;
    const request = ++requestRef.current;
    if (!eventId) {
      setLoading(false);
      return false;
    }
    setRefreshing(true);
    try {
      const rows = await allOverviewRows<GuestGift>(async (from, to) => {
        const response = await giftClient
          .rpc("list_guest_gifts", { _event_id: eventId }, { count: "exact" })
          .order("id", { ascending: true })
          .range(from, to);
        if (version !== versionRef.current || request !== requestRef.current) {
          throw new Error("Gift request is no longer active");
        }
        if (!Array.isArray(response.data)) throw new Error("Invalid gift response");
        return { data: response.data as GuestGift[], error: response.error, count: response.count };
      }, PAGE_SIZE);
      if (rows.some((row, index) => !row.id || (index > 0 && row.id <= rows[index - 1].id))) {
        throw new Error("Gift pages are not in a stable unique id order");
      }
      if (version !== versionRef.current || request !== requestRef.current) return false;
      setEntries(rows);
      setLoadedEventId(eventId);
      setError(null);
      return true;
    } catch {
      if (version !== versionRef.current || request !== requestRef.current) return false;
      setError("לא הצלחנו לטעון את פירוט המתנות. נסו שוב.");
      return false;
    } finally {
      if (version === versionRef.current && request === requestRef.current) {
        // A fast read can batch both refreshing updates. Refresh the cash view even
        // then, and even if a successful write was followed by a failed ledger read.
        setLedgerRevision(request);
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [eventId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const save = async (draft: GiftDraft): Promise<GiftMutationResult> => {
    const version = versionRef.current;
    if (!eventId || loadedEventId !== eventId || error || pendingRef.current) {
      return { ok: false, message: "הפירוט לא נטען במלואו. רעננו אותו לפני עריכה." };
    }
    pendingRef.current = true;
    try {
      const { error: rpcError } = await giftClient.rpc("save_guest_gift", {
        _event_id: eventId,
        _gift_id: draft.id,
        _guest_id: draft.guestId,
        _expected_version: draft.expectedVersion,
        _member_id: draft.memberId,
        _amount: draft.amount,
        _payment_method: draft.paymentMethod,
        _received_on: draft.receivedOn,
        _check_due_on: draft.checkDueOn,
        _deposit_status: draft.depositStatus,
        _deposited_on: draft.depositedOn,
        _notes: draft.notes,
      });
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      if (rpcError) {
        await refresh();
        return { ok: false, message: giftError(rpcError) };
      }
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      const fresh = await refresh();
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      return {
        ok: true,
        warning: fresh ? null : "המתנה נשמרה, אבל הרשימה לא התעדכנה. רעננו אותה.",
      };
    } catch {
      if (version === versionRef.current) await refresh();
      return {
        ok: false,
        message:
          "לא ניתן לאמת שהמתנה נשמרה. בדקו ברשימה לפני ניסיון נוסף; אותו מזהה נשמר לטופס הזה.",
      };
    } finally {
      if (version === versionRef.current) pendingRef.current = false;
    }
  };

  const remove = async (gift: GuestGift): Promise<GiftMutationResult> => {
    const version = versionRef.current;
    if (!eventId || loadedEventId !== eventId || error || pendingRef.current) {
      return { ok: false, message: "הפירוט לא נטען במלואו. רעננו אותו לפני מחיקה." };
    }
    pendingRef.current = true;
    try {
      const { data, error: rpcError } = await giftClient.rpc("delete_guest_gift", {
        _event_id: eventId,
        _gift_id: gift.id,
        _expected_version: gift.version,
      });
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      if (rpcError || data !== true) {
        await refresh();
        return { ok: false, message: giftError(rpcError) };
      }
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      const fresh = await refresh();
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      return {
        ok: true,
        warning: fresh ? null : "המתנה נמחקה, אבל הרשימה לא התעדכנה. רעננו אותה.",
      };
    } catch {
      if (version === versionRef.current) await refresh();
      return { ok: false, message: "לא ניתן לאמת שהמתנה נמחקה. רעננו לפני ניסיון נוסף." };
    } finally {
      if (version === versionRef.current) pendingRef.current = false;
    }
  };

  return {
    entries,
    loadedEventId,
    ledgerRevision,
    loading,
    refreshing,
    error,
    refresh,
    save,
    remove,
  };
}
