import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import type { PaymentMovement } from "@/lib/payments";
import type { ExpensePaymentNoticeSource } from "@/lib/payment-notices";

export function usePaymentNoticeSource(
  eventId: string | null,
  userId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["payment-notice-source", userId, eventId],
    enabled: !!eventId && !!userId && enabled,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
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
            .range(from, to),
        ),
        loadCompleteFinanceRows((from, to) =>
          supabase
            .from("expense_payments")
            .select("id,expense_id,amount,payment_date,payment_type,expenses!inner(event_id)", {
              count: "exact",
            })
            .eq("expenses.event_id", eventId)
            .order("id")
            .range(from, to),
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
