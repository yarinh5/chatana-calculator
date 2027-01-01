import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { waitForGuestSettingsSave } from "@/hooks/useGuestSettings";
import { loadCompleteFinanceRows } from "@/lib/finance-pagination";
import type { CommittedExpenseRow } from "@/lib/expense-pricing";

/** Shared by health, budget and payment notices. Meal obligations don't require a target. */
export function useBudgetHealthSource(
  eventId: string | null,
  userId: string | null,
  {
    enabled,
    canViewGuests,
    paymentMeals,
  }: { enabled: boolean; canViewGuests: boolean; paymentMeals: boolean },
) {
  const needsForecast = canViewGuests && paymentMeals;
  return useQuery({
    queryKey: ["budget-health-source", eventId, userId, canViewGuests, needsForecast],
    enabled: !!eventId && !!userId && enabled,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      if (!eventId) throw new Error("Missing event");
      const { data: plan, error: planError } = await supabase
        .from("event_budget_plans")
        .select("amount")
        .eq("event_id", eventId)
        .abortSignal(signal)
        .maybeSingle();
      if (planError) throw new Error("לא ניתן לטעון את מסגרת התקציב השמורה");
      const planAmount = plan?.amount ?? null;
      let expenses: CommittedExpenseRow[] = [];
      if (planAmount !== null && planAmount >= 0) {
        try {
          expenses = await loadCompleteFinanceRows((from, to) =>
            supabase
              .from("expenses")
              .select("id,price,meal_price", { count: "exact" })
              .eq("event_id", eventId)
              .order("id")
              .range(from, to)
              .abortSignal(signal),
          );
        } catch {
          throw new Error("לא ניתן לטעון רשימת הוצאות מלאה להשוואת התקציב");
        }
      }
      if (
        !canViewGuests ||
        (!needsForecast && !expenses.some((expense) => expense.meal_price !== null))
      ) {
        return { planAmount, expenses, settings: null };
      }
      await waitForGuestSettingsSave(userId, eventId);
      const { data: settings, error: settingsError } = await supabase
        .from("guest_settings")
        .select("attendance_rate,reserve")
        .eq("event_id", eventId)
        .abortSignal(signal)
        .maybeSingle();
      if (settingsError) throw new Error("לא ניתן לטעון את שיעור ההגעה והרזרבה השמורים");
      return { planAmount, expenses, settings };
    },
  });
}
