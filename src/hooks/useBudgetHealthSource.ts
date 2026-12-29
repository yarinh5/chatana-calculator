import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { waitForGuestSettingsSave } from "@/hooks/useGuestSettings";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import type { CommittedExpenseRow } from "@/lib/expense-pricing";

/** Shared by the health score and budget notices. A stored zero is a real target. */
export function useBudgetHealthSource(
  eventId: string | null,
  userId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["budget-health-source", eventId, userId],
    enabled: !!eventId && !!userId && enabled,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      if (!eventId) throw new Error("Missing event");
      const { data: plan, error: planError } = await supabase
        .from("event_budget_plans")
        .select("amount")
        .eq("event_id", eventId)
        .maybeSingle();
      if (planError) throw new Error("לא ניתן לטעון את מסגרת התקציב השמורה");
      const planAmount = plan?.amount ?? null;
      if (planAmount === null || planAmount < 0) {
        return { planAmount, expenses: [], settings: null };
      }
      let expenses: CommittedExpenseRow[];
      try {
        expenses = await loadCompleteFinanceRows((from, to) =>
          supabase
            .from("expenses")
            .select("id,price,meal_price", { count: "exact" })
            .eq("event_id", eventId)
            .order("id")
            .range(from, to),
        );
      } catch {
        throw new Error("לא ניתן לטעון רשימת הוצאות מלאה להשוואת התקציב");
      }
      if (!expenses.some((expense) => expense.meal_price !== null)) {
        return { planAmount, expenses, settings: null };
      }
      await waitForGuestSettingsSave(userId, eventId);
      const { data: settings, error: settingsError } = await supabase
        .from("guest_settings")
        .select("attendance_rate,reserve")
        .eq("event_id", eventId)
        .maybeSingle();
      if (settingsError) throw new Error("לא ניתן לטעון את שיעור ההגעה והרזרבה השמורים");
      return { planAmount, expenses, settings };
    },
  });
}
