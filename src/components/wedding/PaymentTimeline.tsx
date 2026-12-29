import type { PaymentTimeline as PaymentTimelineData } from "@/lib/payment-timeline";
import { formatILS } from "@/lib/wedding-data";

function monthLabel(value: string): string {
  const [year, month] = value.split("-").map(Number);
  return new Intl.DateTimeFormat("he-IL", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

function AmountBar({
  label,
  value,
  max,
  color,
}: {
  label: string;
  value: number;
  max: number;
  color: string;
}) {
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <strong className="tabular-nums text-foreground">{formatILS(value)}</strong>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
        className="mt-1 h-2 overflow-hidden rounded-full bg-secondary"
      >
        <div
          className={`h-full rounded-full ${color}`}
          style={{ width: `${(value / max) * 100}%` }}
        />
      </div>
    </div>
  );
}

/** Read-only monthly view. Caller must supply a fully loaded, permission-checked projection. */
export function PaymentTimeline({
  timeline,
  loading = false,
  error = false,
}: {
  timeline: PaymentTimelineData | null;
  loading?: boolean;
  error?: boolean;
}) {
  return (
    <section
      dir="rtl"
      aria-label="ציר זמן תשלומים"
      className="mt-6 rounded-2xl bg-card p-4 ring-1 ring-border"
    >
      <h3 className="font-display text-lg text-foreground">ציר זמן תשלומים</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        רישום עתידי יקטין את היתרה רק ביום התשלום לפי שעון ישראל. החיובים הפתוחים מוצגים לפי מועדי
        המקדמה והיתרה, עד גובה החוב לכל הוצאה.
      </p>

      {loading ? (
        <p role="status" className="mt-4 text-sm text-muted-foreground">
          טוענים תשלומים…
        </p>
      ) : error || timeline === null ? (
        <p role="alert" className="mt-4 text-sm text-muted-foreground">
          לא ניתן להציג את ציר הזמן עד שנתוני ההוצאות והתשלומים ייטענו במלואם.
        </p>
      ) : (
        <>
          <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">שולם בפועל</dt>
              <dd className="font-semibold tabular-nums">{formatILS(timeline.totalPaid)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">רישומים עתידיים</dt>
              <dd className="font-semibold tabular-nums">{formatILS(timeline.totalFuture)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">חיובים עם מועד</dt>
              <dd className="font-semibold tabular-nums">{formatILS(timeline.totalScheduled)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">יתרה פתוחה כוללת</dt>
              <dd className="font-semibold tabular-nums">{formatILS(timeline.totalRemaining)}</dd>
            </div>
          </dl>

          {timeline.months.length === 0 ? (
            <p className="mt-4 text-sm text-muted-foreground">
              אין תשלומים או חיובים מתוארכים להצגה.
            </p>
          ) : (
            <ul className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2">
              {timeline.months.map((row) => {
                const max = Math.max(1, row.paid, row.openDue, row.future);
                return (
                  <li key={row.month} className="min-w-0 rounded-xl border border-border p-3">
                    <h4 className="font-semibold">{monthLabel(row.month)}</h4>
                    <div className="mt-3 space-y-3">
                      <AmountBar
                        label={`שולם · ${row.paidCount} ${row.paidCount === 1 ? "תשלום" : "תשלומים"}`}
                        value={row.paid}
                        max={max}
                        color="bg-emerald-500"
                      />
                      {row.futureCount > 0 && (
                        <AmountBar
                          label={`רישומים עתידיים · ${row.futureCount}`}
                          value={row.future}
                          max={max}
                          color="bg-primary"
                        />
                      )}
                      <AmountBar
                        label={`פתוח לתשלום · ${row.openDueCount} ${row.openDueCount === 1 ? "חיוב" : "חיובים"}`}
                        value={row.openDue}
                        max={max}
                        color="bg-gold"
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {timeline.undatedRemaining > 0 && (
            <p className="mt-4 rounded-xl border border-amber-400/40 bg-amber-50 p-3 text-sm text-amber-900">
              יתרה ללא מועד תשלום שמור:{" "}
              <strong className="tabular-nums">{formatILS(timeline.undatedRemaining)}</strong>
            </p>
          )}
          {timeline.totalOverpaid > 0 && (
            <p className="mt-3 text-sm text-destructive">
              שולם ביתר:{" "}
              <strong className="tabular-nums">{formatILS(timeline.totalOverpaid)}</strong>. סכום זה
              אינו מקזז חיובים פתוחים של הוצאות אחרות.
            </p>
          )}
        </>
      )}
    </section>
  );
}
