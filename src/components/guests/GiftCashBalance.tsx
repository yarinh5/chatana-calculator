import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useIsraelToday } from "@/hooks/useIsraelToday";
import { supabase } from "@/integrations/supabase/client";
import { giftCashBalance } from "@/lib/gift-balance";
import { formatGiftAmount } from "@/lib/gifts";

type Props = { eventId: string; userId: string; canViewPayments: boolean; ledgerRevision: number };

function Figure({ label, amount, tone = "" }: { label: string; amount: number; tone?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className={`break-words font-semibold tabular-nums ${tone}`}>
        <bdi>{formatGiftAmount(amount)}</bdi>
      </dd>
    </div>
  );
}

export function GiftCashBalance({ eventId, userId, canViewPayments, ledgerRevision }: Props) {
  const today = useIsraelToday();
  const query = useQuery({
    queryKey: ["event-gift-balance", userId, eventId, today, canViewPayments, ledgerRevision],
    queryFn: async ({ signal }) => {
      const { data, error } = await supabase
        .rpc("get_event_gift_balance", { _event_id: eventId })
        .abortSignal(signal)
        .single();
      if (error || !data) throw new Error("Gift balance unavailable");
      return giftCashBalance(data, eventId, canViewPayments);
    },
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
  });
  const balance = query.isError ? null : query.data;
  const payments = balance?.payments;
  return (
    <section
      dir="rtl"
      aria-label="תוצאה כספית בפועל"
      className="rounded-2xl bg-card px-4 pb-4 pt-2 shadow-sm ring-1 ring-border sm:px-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h2 className="font-display text-base text-foreground">תוצאה כספית בפועל</h2>
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
          className="flex min-h-11 items-center gap-1.5 rounded-lg px-1 text-sm font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          <RefreshCw
            size={15}
            aria-hidden="true"
            className={query.isFetching ? "motion-safe:animate-spin" : undefined}
          />
          {query.isError ? "נסו שוב" : "רענון הסיכום"}
        </button>
      </div>
      {query.isError ? (
        <p role="alert" className="text-sm text-destructive">
          לא הצלחנו לטעון את הסיכום הכספי. נסו שוב.
        </p>
      ) : !balance ? (
        <p role="status" className="text-sm text-muted-foreground">
          טוענים את הסיכום הכספי…
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            נכון ל־<bdi>{balance.asOf.split("-").reverse().join("/")}</bdi> לפי הרישומים באירוע
            {payments ? " ולפני תשלומים עתידיים" : ""}.
          </p>
          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
            <Figure label="מתנות שנכללו עד היום" amount={balance.received} />
            <Figure label="צ׳קים שטרם הופקדו" amount={balance.pendingChecks} />
            <Figure label="מתנות למועד עתידי" amount={balance.futureGifts} />
            {payments && (
              <>
                <Figure label="שולם לספקים עד היום" amount={payments.paid} />
                <Figure label="תשלומים למועד עתידי" amount={payments.future} />
                <Figure
                  label={
                    payments.net > 0
                      ? "רווח על בסיס מזומן"
                      : payments.net < 0
                        ? "הפסד על בסיס מזומן"
                        : "איזון על בסיס מזומן"
                  }
                  amount={Math.abs(payments.net)}
                  tone={
                    payments.net > 0
                      ? "text-success"
                      : payments.net < 0
                        ? "text-destructive"
                        : "text-foreground"
                  }
                />
              </>
            )}
          </dl>
          <div className="mt-3 space-y-1 border-t border-border pt-2 text-sm text-muted-foreground">
            {balance.recorded === 0 && <p>עדיין לא נרשמו מתנות.</p>}
            {balance.undated > 0 && (
              <p>
                הסכום כולל <bdi>{formatGiftAmount(balance.undated)}</bdi> שנרשמו ללא תאריך קבלה.
              </p>
            )}
            <p>צ׳קים נכללים לאחר סימון הפקדה והגעה למועד הפירעון. יש לוודא את הזיכוי בבנק.</p>
            {payments && (
              <p>
                התוצאה מחושבת לפי מתנות שנכללו עד היום בניכוי תשלומים שנרשמו עד היום. הסכום עשוי
                להשתנות עם השלמת התשלומים.
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
