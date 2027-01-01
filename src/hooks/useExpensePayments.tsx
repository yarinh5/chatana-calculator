import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { withRequestDeadline } from "@/lib/request-deadline";
import { isPaymentDate, matchesPayment, type Payment, type StoredPayment } from "@/lib/payments";
import { loadCompleteFinanceRows, orderPaymentRows } from "@/lib/finance-pagination";

const paymentFields =
  "id,expense_id,amount,payment_date,payment_type,payment_method,note,updated_at";

type Row = {
  id: string;
  expense_id: string;
  amount: number | string | null;
  payment_date: string;
  payment_type: string;
  payment_method: string;
  note: string | null;
  updated_at: string;
};

type Snapshot = {
  version: number;
  rows: StoredPayment[];
  loaded: boolean;
  refreshing: boolean;
  error: string | null;
};

function isCurrentPayment(snapshot: Snapshot, version: number, target: StoredPayment) {
  return (
    snapshot.version === version &&
    snapshot.rows.some(
      (p) =>
        p.id === target.id && p.expenseId === target.expenseId && p.updatedAt === target.updatedAt,
    )
  );
}

function toPayment(r: Row): StoredPayment {
  if (!isPaymentDate(r.payment_date)) throw new Error("Invalid payment date");
  return {
    id: r.id,
    expenseId: r.expense_id,
    amount: Number(r.amount ?? 0),
    paymentDate: r.payment_date,
    paymentType: r.payment_type,
    paymentMethod: r.payment_method,
    note: r.note,
    updatedAt: r.updated_at,
  };
}

const emptySnapshot = (version: number, loaded = false): Snapshot => ({
  version,
  rows: [],
  loaded,
  refreshing: false,
  error: null,
});

export function useExpensePayments(eventId: string | null | undefined) {
  const currentEventId = eventId ?? null;
  const lifecycleRef = useRef({ eventId: currentEventId, version: 0, mounted: true });
  if (lifecycleRef.current.eventId !== currentEventId) {
    lifecycleRef.current = {
      eventId: currentEventId,
      version: lifecycleRef.current.version + 1,
      mounted: true,
    };
  }
  const [snapshot, setSnapshot] = useState<Snapshot>(() => emptySnapshot(0, !currentEventId));
  const snapshotRef = useRef(snapshot);
  const requestRef = useRef(0);
  const pendingRef = useRef(new Set<string>());

  useEffect(() => {
    lifecycleRef.current.mounted = true;
    return () => {
      lifecycleRef.current.mounted = false;
      lifecycleRef.current.version += 1;
    };
  }, []);

  const isActive = useCallback(
    (version: number, requestEventId: string | null) =>
      lifecycleRef.current.mounted &&
      lifecycleRef.current.version === version &&
      lifecycleRef.current.eventId === requestEventId,
    [],
  );

  const commit = useCallback(
    (version: number, requestEventId: string | null, update: (current: Snapshot) => Snapshot) => {
      if (!isActive(version, requestEventId)) return;
      const current =
        snapshotRef.current.version === version
          ? snapshotRef.current
          : emptySnapshot(version, !requestEventId);
      const next = update(current);
      snapshotRef.current = next;
      setSnapshot(next);
    },
    [isActive],
  );

  const reload = useCallback(async (): Promise<boolean> => {
    const version = lifecycleRef.current.version;
    if (!isActive(version, currentEventId)) return false;
    const request = ++requestRef.current;
    if (!currentEventId) {
      commit(version, null, () => emptySnapshot(version, true));
      return true;
    }
    commit(version, currentEventId, (current) => ({
      ...current,
      refreshing: current.loaded,
      // The displayed balance is still stale until the retry succeeds.
      error: current.loaded ? current.error : null,
    }));
    try {
      const rows = await loadCompleteFinanceRows<Row>((from, to) =>
        withRequestDeadline((signal) =>
          supabase
            .from("expense_payments")
            .select(`${paymentFields},expenses!inner(event_id)`, { count: "exact" })
            .eq("expenses.event_id", currentEventId)
            .order("id", { ascending: true })
            .range(from, to)
            .abortSignal(signal),
        ),
      );
      if (!isActive(version, currentEventId) || request !== requestRef.current) return false;
      commit(version, currentEventId, () => ({
        version,
        rows: orderPaymentRows(rows).map(toPayment),
        loaded: true,
        refreshing: false,
        error: null,
      }));
      return true;
    } catch {
      if (!isActive(version, currentEventId) || request !== requestRef.current) return false;
      commit(version, currentEventId, (current) => ({
        ...current,
        refreshing: false,
        error: "לא הצלחנו לטעון את נתוני התשלומים.",
      }));
      return false;
    }
  }, [commit, currentEventId, isActive]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!currentEventId) return;
    const version = lifecycleRef.current.version;
    const sync = () => {
      if (isActive(version, currentEventId)) void reload();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") sync();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", sync);
    // REST may still work on networks that block WebSockets. A channel join
    // alone doesn't confirm that Postgres changes are being delivered.
    let listening = false;
    const fallback = window.setInterval(() => {
      const { loaded, refreshing, error } = snapshotRef.current;
      if (!navigator.onLine || refreshing || (!loaded && !error)) return;
      if (!listening || error) onVisible();
    }, 60_000);
    const channel = supabase
      .channel(`expense_payments_${currentEventId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "expense_payments" }, sync)
      .on("system", {}, ({ extension, status }) => {
        // Catch writes missed before the first subscription or during a disconnect.
        if (extension !== "postgres_changes") return;
        listening = status === "ok";
        if (listening) sync();
      })
      .subscribe((status) => {
        if (status !== "SUBSCRIBED") listening = false;
      });
    return () => {
      window.clearInterval(fallback);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", sync);
      void supabase.removeChannel(channel);
    };
  }, [currentEventId, isActive, reload]);

  const current =
    snapshot.version === lifecycleRef.current.version
      ? snapshot
      : emptySnapshot(lifecycleRef.current.version, !currentEventId);
  const payments = current.rows;
  const byExpense = useMemo(() => {
    const map = new Map<string, StoredPayment[]>();
    for (const payment of payments) {
      const list = map.get(payment.expenseId) ?? [];
      list.push(payment);
      map.set(payment.expenseId, list);
    }
    return map;
  }, [payments]);

  const mutate = useCallback(
    async (
      key: string,
      action: (version: number, requestEventId: string) => Promise<boolean>,
    ): Promise<boolean> => {
      const version = lifecycleRef.current.version;
      const requestEventId = currentEventId;
      if (!requestEventId || !isActive(version, requestEventId)) return false;
      const scopedKey = `${version}:${key}`;
      if (pendingRef.current.has(scopedKey)) return false;
      pendingRef.current.add(scopedKey);
      try {
        return await action(version, requestEventId);
      } catch {
        if (isActive(version, requestEventId)) {
          toast.error("פעולת התשלום נכשלה");
          void reload();
        }
        return false;
      } finally {
        pendingRef.current.delete(scopedKey);
      }
    },
    [currentEventId, isActive, reload],
  );

  // Realtime can finish a read before the mutation response, or start one with
  // an older snapshot while the mutation is in flight. Never append a second copy.
  const applyWrite = useCallback(
    (version: number, event: string, change: (rows: StoredPayment[]) => StoredPayment[]) => {
      const refresh = snapshotRef.current.refreshing || !!snapshotRef.current.error;
      ++requestRef.current;
      commit(version, event, (current) => ({
        ...current,
        rows: change(current.rows),
        refreshing: false,
      }));
      if (refresh) void reload();
    },
    [commit, reload],
  );

  const addPayment = useCallback(
    (payment: Payment): Promise<boolean> =>
      mutate(`add:${payment.expenseId}`, async (version, requestEventId) => {
        const originalRows = snapshotRef.current.rows;
        const result = await withRequestDeadline((signal) =>
          supabase
            .from("expense_payments")
            .insert({
              id: payment.id,
              expense_id: payment.expenseId,
              amount: payment.amount,
              payment_date: payment.paymentDate,
              payment_type: payment.paymentType,
              payment_method: payment.paymentMethod,
              note: payment.note,
            })
            .select(paymentFields)
            .abortSignal(signal)
            .single(),
        ).catch(() => null);
        if (!isActive(version, requestEventId)) return false;
        let row = result?.data;
        if (
          !result ||
          result.status === 0 ||
          result.status >= 500 ||
          result.error?.code === "23505"
        ) {
          // A lost response or replay can refer to a committed payment. Read it
          // through the user's RLS rather than overwriting a collaborator's edit.
          const verified = await withRequestDeadline((signal) =>
            supabase
              .from("expense_payments")
              .select(paymentFields)
              .eq("id", payment.id)
              .eq("expense_id", payment.expenseId)
              .abortSignal(signal)
              .maybeSingle(),
          ).catch(() => null);
          if (!isActive(version, requestEventId)) return false;
          row = verified?.data;
        }
        const saved = row && toPayment(row);
        if (!saved || !matchesPayment(saved, payment)) {
          void reload();
          return false;
        }
        // A read completed during this POST may predate the insert or include a
        // subsequent deletion. Resolve that ambiguity without replaying the write.
        const latest = snapshotRef.current;
        if (!latest.rows.some((p) => p.id === saved.id)) {
          if (latest.rows !== originalRows || latest.refreshing || latest.error) {
            const refreshed = await reload();
            if (!isActive(version, requestEventId)) return false;
            if (!refreshed) {
              toast.warning("התשלום נרשם. רעננו את הרשימה כדי לבדוק את המצב העדכני.");
              return true;
            }
            if (!snapshotRef.current.rows.some((p) => p.id === saved.id)) {
              toast.info("התשלום נרשם אך כבר אינו מופיע ברשימה המעודכנת.");
              return true;
            }
          } else {
            applyWrite(version, requestEventId, (rows) => [...rows, saved]);
          }
        }
        toast.success("התשלום נוסף");
        return true;
      }),
    [applyWrite, isActive, mutate, reload],
  );

  const updatePayment = useCallback(
    (target: StoredPayment, patch: Omit<Payment, "id" | "expenseId">): Promise<boolean> =>
      mutate(`payment:${target.id}`, async (version, requestEventId) => {
        const { id, expenseId, updatedAt } = target;
        if (!isCurrentPayment(snapshotRef.current, version, target)) return false;
        const result = await withRequestDeadline((signal) =>
          supabase
            .from("expense_payments")
            .update({
              amount: patch.amount,
              payment_date: patch.paymentDate,
              payment_type: patch.paymentType,
              payment_method: patch.paymentMethod,
              note: patch.note,
            })
            .eq("id", id)
            .eq("expense_id", expenseId)
            .eq("updated_at", updatedAt)
            .select(paymentFields)
            .abortSignal(signal)
            .single(),
        ).catch(() => null);
        if (!isActive(version, requestEventId)) return false;
        const requested = { id, expenseId, ...patch };
        if (!result || result.status === 0 || result.status >= 500) {
          // The PATCH may have committed. Only a fresh revision with every requested
          // field can confirm the outcome, even if the submitted values were unchanged.
          const refreshed = await reload();
          if (!refreshed || !isActive(version, requestEventId)) return false;
          const current = snapshotRef.current.rows.find((row) => row.id === id);
          if (
            !current?.updatedAt ||
            current.updatedAt === updatedAt ||
            !matchesPayment(current, requested)
          )
            return false;
          toast.success("פרטי התשלום אומתו בהיסטוריה");
          return true;
        }
        const { data, error } = result;
        const saved = data && toPayment(data);
        if (error || !saved || !matchesPayment(saved, requested)) {
          void reload();
          return false;
        }
        applyWrite(version, requestEventId, (rows) =>
          rows.map((row) => (row.id === id && row.updatedAt === updatedAt ? saved : row)),
        );
        toast.success("התשלום עודכן");
        return true;
      }),
    [applyWrite, isActive, mutate, reload],
  );

  const deletePayment = useCallback(
    (target: StoredPayment): Promise<boolean> =>
      mutate(`payment:${target.id}`, async (version, requestEventId) => {
        const { id, expenseId, updatedAt } = target;
        if (!isCurrentPayment(snapshotRef.current, version, target)) return false;
        const result = await withRequestDeadline((signal) =>
          supabase
            .from("expense_payments")
            .delete()
            .eq("id", id)
            .eq("expense_id", expenseId)
            .eq("updated_at", updatedAt)
            .select("id")
            .abortSignal(signal)
            .single(),
        ).catch(() => null);
        if (!isActive(version, requestEventId)) return false;
        if (!result || result.error || result.data?.id !== id) {
          void reload();
          return false;
        }
        applyWrite(version, requestEventId, (rows) => rows.filter((row) => row.id !== id));
        toast.success("התשלום נמחק");
        return true;
      }),
    [applyWrite, isActive, mutate, reload],
  );

  return {
    payments,
    byExpense,
    loading: !!currentEventId && !current.loaded && !current.error,
    refreshing: current.refreshing,
    error: current.error,
    hasLoaded: current.loaded,
    reload,
    addPayment,
    updatePayment,
    deletePayment,
  };
}
