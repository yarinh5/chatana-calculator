import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import type { PaymentMovement } from "@/lib/payments";
import type { ExpensePaymentNoticeSource } from "@/lib/payment-notices";

const noticeKey = (userId: string | null, eventId: string | null) =>
  ["payment-notice-source", userId, eventId] as const;

type Revisions = readonly { id: string; updatedAt: string }[];

function sameRevisions(previous: Revisions, current: Revisions) {
  return (
    previous === current ||
    (previous.length === current.length &&
      previous.every(
        (row, index) => row.id === current[index].id && row.updatedAt === current[index].updatedAt,
      ))
  );
}

// Calculator snapshots include both confirmed edits and changes from other editors.
// Refresh the smaller notice projection without copying payment notes into its cache.
export function useSyncPaymentNotices(
  eventId: string | null,
  userId: string | null,
  expenses: Revisions | null,
  payments: Revisions | null,
) {
  const client = useQueryClient();
  const previous = useRef<{
    eventId: string;
    userId: string;
    expenses: Revisions;
    payments: Revisions;
  } | null>(null);
  useEffect(() => {
    const last = previous.current;
    if (!eventId || !userId) {
      previous.current = null;
      return;
    }
    // Reset replaces the expense query. Keep the last verified snapshot across
    // that loading gap so a confirmed empty list is still detected as a change.
    if (!expenses || !payments) return;
    previous.current = { eventId, userId, expenses, payments };
    if (
      !last ||
      last.eventId !== eventId ||
      last.userId !== userId ||
      (sameRevisions(last.expenses, expenses) && sameRevisions(last.payments, payments))
    )
      return;

    const filter = { queryKey: noticeKey(userId, eventId), exact: true };
    // Even the first pending read may predate the payment. Discard it before refetching.
    if (client.isFetching(filter)) void client.cancelQueries(filter);
    void client.invalidateQueries(filter);
  }, [client, eventId, userId, expenses, payments]);
}

export function usePaymentNoticeSource(
  eventId: string | null,
  userId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: noticeKey(userId, eventId),
    enabled: !!eventId && !!userId && enabled,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      if (!eventId) throw new Error("Missing event");
      const [expenseRows, paymentRows] = await Promise.all([
        loadCompleteFinanceRows((from, to) =>
          supabase
            .from("expenses")
            .select(
              "id,name,price,meal_price,requires_deposit,deposit_percent,deposit_date,balance_date",
              { count: "exact" },
            )
            .eq("event_id", eventId)
            .order("id")
            .range(from, to)
            .abortSignal(signal),
        ),
        loadCompleteFinanceRows((from, to) =>
          supabase
            .from("expense_payments")
            .select("id,expense_id,amount,payment_date,payment_type,expenses!inner(event_id)", {
              count: "exact",
            })
            .eq("expenses.event_id", eventId)
            .order("id")
            .range(from, to)
            .abortSignal(signal),
        ),
      ]);
      const payments: PaymentMovement[] = paymentRows.map((row) => ({
        id: row.id,
        expenseId: row.expense_id,
        amount: Number(row.amount),
        paymentDate: row.payment_date,
        paymentType: row.payment_type,
      }));
      return { expenses: expenseRows as ExpensePaymentNoticeSource[], payments };
    },
  });
}
