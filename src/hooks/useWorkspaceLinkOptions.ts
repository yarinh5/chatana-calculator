import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";

export type WorkspaceExpenseOption = { id: string; name: string; label: string };
export type WorkspacePaymentOption = {
  id: string;
  expenseId: string;
  paymentDate: string;
  paymentType: string;
  label: string;
};

type WorkspaceLinkPermissions = {
  canViewExpenses: boolean;
  canViewPayments: boolean;
  isPremiumActive: boolean;
};

type LinkSource<T> = {
  options: T[] | null;
  available: boolean;
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
};

function paymentLabel(type: string, date: string, id: string): string {
  const [year, month, day] = date.split("-");
  return `${type} · ${day}/${month}/${year} · ${id.slice(0, 8)}`;
}

/** Event-scoped read-only options. RLS remains the authority; capabilities only gate queries and cache exposure. */
export function useWorkspaceLinkOptions(
  eventId: string | null,
  userId: string | null,
  permissions: WorkspaceLinkPermissions,
): {
  expenses: LinkSource<WorkspaceExpenseOption>;
  payments: LinkSource<WorkspacePaymentOption>;
} {
  const expensesAllowed = !!eventId && !!userId && permissions.canViewExpenses;
  const paymentsAllowed =
    expensesAllowed && permissions.canViewPayments && permissions.isPremiumActive;

  const expenseQuery = useQuery<WorkspaceExpenseOption[], Error>({
    queryKey: ["workspace-link-options", userId, eventId, "expenses"],
    enabled: expensesAllowed,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const rows = await loadCompleteFinanceRows((from, to) =>
        supabase
          .from("expenses")
          .select("id,name", { count: "exact" })
          .eq("event_id", eventId)
          .order("id")
          .range(from, to),
      );
      return rows.map((row) => ({ id: row.id, name: row.name, label: row.name }));
    },
  });

  const paymentQuery = useQuery<WorkspacePaymentOption[], Error>({
    queryKey: ["workspace-link-options", userId, eventId, "payments"],
    enabled: paymentsAllowed,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const rows = await loadCompleteFinanceRows((from, to) =>
        supabase
          .from("expense_payments")
          .select("id,expense_id,payment_date,payment_type,expenses!inner(event_id)", {
            count: "exact",
          })
          .eq("expenses.event_id", eventId)
          .order("id")
          .range(from, to),
      );
      return rows.map((row) => ({
        id: row.id,
        expenseId: row.expense_id,
        paymentDate: row.payment_date,
        paymentType: row.payment_type,
        label: paymentLabel(row.payment_type, row.payment_date, row.id),
      }));
    },
  });

  const source = <T>(query: UseQueryResult<T[], Error>, allowed: boolean): LinkSource<T> => ({
    options: allowed && !query.error ? (query.data ?? null) : null,
    available: allowed && !!query.data && !query.error,
    loading: allowed && query.isPending,
    refreshing: allowed && query.isFetching && !!query.data,
    error: allowed ? query.error : null,
    refresh: async () => {
      if (allowed) await query.refetch();
    },
  });

  return {
    expenses: source(expenseQuery, expensesAllowed),
    payments: source(paymentQuery, paymentsAllowed),
  };
}
