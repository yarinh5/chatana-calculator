import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { allOverviewRows } from "@/lib/dashboard-overview";
import { withRequestDeadline } from "@/lib/request-deadline";

// Generated RPC args omit nullable gift fields, including the initial version.
type RpcError = { code?: string; message: string };
type RpcResult = { data: unknown; error: RpcError | null; count: number | null; status: number };
type RpcCall = PromiseLike<RpcResult> & {
  abortSignal: (signal: AbortSignal) => RpcCall;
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

async function submitGift(
  name: "save_guest_gift" | "delete_guest_gift",
  args: Record<string, unknown>,
) {
  try {
    return await giftClient.rpc(name, args);
  } catch {
    // A rejected request may already have committed. Never replay a gift write.
    return null;
  }
}

function matchesDraft(row: GuestGift, eventId: string, draft: GiftDraft, version: number) {
  return (
    row.id === draft.id &&
    row.event_id === eventId &&
    row.guest_id === draft.guestId &&
    row.version === version &&
    row.member_id === draft.memberId &&
    row.amount === draft.amount &&
    row.payment_method === draft.paymentMethod &&
    row.received_on === draft.receivedOn &&
    row.check_due_on === draft.checkDueOn &&
    row.deposit_status === draft.depositStatus &&
    row.deposited_on === draft.depositedOn &&
    row.notes === draft.notes
  );
}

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

  const readLedger = useCallback(
    async (background?: AbortSignal): Promise<GuestGift[] | null> => {
      const version = versionRef.current;
      const request = ++requestRef.current;
      if (!eventId) {
        setLoading(false);
        return null;
      }
      if (!background) setRefreshing(true);
      const current = () =>
        !background?.aborted && version === versionRef.current && request === requestRef.current;
      try {
        const rows = await allOverviewRows<GuestGift>(async (from, to) => {
          const query = giftClient
            .rpc("list_guest_gifts", { _event_id: eventId }, { count: "exact" })
            .order("id", { ascending: true });
          const response = await withRequestDeadline(
            (signal) => query.abortSignal(signal).range(from, to),
            background,
          );
          if (!current()) throw new Error("Gift request is no longer active");
          if (!Array.isArray(response.data)) throw new Error("Invalid gift response");
          return {
            data: response.data as GuestGift[],
            error: response.error,
            count: response.count,
          };
        }, PAGE_SIZE);
        if (
          rows.some(
            (row, index) =>
              row.event_id !== eventId || !row.id || (index > 0 && row.id <= rows[index - 1].id),
          )
        ) {
          throw new Error("Invalid gift event or page order");
        }
        if (!current()) return null;
        setEntries(rows);
        setLoadedEventId(eventId);
        setError(null);
        return rows;
      } catch {
        if (!current()) return null;
        setError("לא הצלחנו לטעון את פירוט המתנות. נסו שוב.");
        return null;
      } finally {
        if (current()) {
          // A fast read can batch both refreshing updates. Refresh the cash view even
          // then, and even if a successful write was followed by a failed ledger read.
          setLedgerRevision(request);
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [eventId],
  );

  // A guest save can finish after this ledger was hidden or the workspace changed.
  // An obsolete refresh must not issue a read or supersede the current request.
  const activeLedger = useRef<typeof readLedger | null>(null);
  useLayoutEffect(() => {
    activeLedger.current = readLedger;
    return () => {
      activeLedger.current = null;
    };
  }, [readLedger]);

  const refresh = useCallback(
    async (background?: AbortSignal) =>
      activeLedger.current === readLedger && (await readLedger(background)) !== null,
    [readLedger],
  );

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
      const receipt = await submitGift("save_guest_gift", {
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
      const rows = await readLedger();
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      if (receipt?.error && receipt.status >= 400 && receipt.status < 500) {
        return { ok: false, message: giftError(receipt.error) };
      }
      const nextVersion = (draft.expectedVersion ?? 0) + 1;
      const data = receipt?.data;
      const acknowledged =
        !receipt?.error &&
        Array.isArray(data) &&
        data.length === 1 &&
        data[0]?.id === draft.id &&
        data[0]?.version === nextVersion;
      // The same refresh updates cash and verifies the entire draft, even when
      // another editor won the expected version with a different note or payee.
      if (rows?.some((row) => matchesDraft(row, eventId, draft, nextVersion)))
        return { ok: true, warning: null };
      if (acknowledged && !rows)
        return { ok: true, warning: "המתנה נשמרה, אבל הרשימה לא התעדכנה. רעננו אותה." };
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
      const receipt = await submitGift("delete_guest_gift", {
        _event_id: eventId,
        _gift_id: gift.id,
        _expected_version: gift.version,
      });
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      const rows = await readLedger();
      if (version !== versionRef.current) return { ok: false, message: "סביבת העבודה התחלפה." };
      if (receipt?.error && receipt.status >= 400 && receipt.status < 500) {
        return { ok: false, message: giftError(receipt.error) };
      }
      // Absence alone doesn't prove our DELETE won a race with another editor.
      if (receipt?.error || receipt?.data !== true || rows?.some((row) => row.id === gift.id)) {
        return { ok: false, message: "לא ניתן לאמת שהמתנה נמחקה. בדקו את רשימת המתנות." };
      }
      return {
        ok: true,
        warning: rows ? null : "המתנה נמחקה, אבל הרשימה לא התעדכנה. רעננו אותה.",
      };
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
