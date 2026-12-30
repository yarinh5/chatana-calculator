import { useState } from "react";
import type {
  PaymentTimeline as PaymentTimelineData,
  PaymentTimelineMonth,
} from "@/lib/payment-timeline";
import { formatDate } from "@/lib/payments";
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
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={formatILS(value)}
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

function MonthEntries({
  row,
  asOf,
  expenseNames,
  onOpenExpense,
}: {
  row: PaymentTimelineMonth;
  asOf: string;
  expenseNames: ReadonlyMap<string, string>;
  onOpenExpense: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="mt-3 border-t border-border"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer py-3 text-sm font-medium text-foreground underline underline-offset-4">
        פירוט החודש
      </summary>
      {open && (
        <ul className="divide-y divide-border">
          {row.entries.map((entry) => {
            const overdue = entry.kind === "due" && entry.date < asOf;
            const label =
              entry.kind === "paid"
                ? "שולם"
                : entry.kind === "future"
                  ? "רישום עתידי"
                  : overdue
                    ? "באיחור"
                    : "פתוח לתשלום";
            return (
              <li key={entry.kind + ":" + entry.id}>
                <button
                  type="button"
                  className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg px-1 py-3 text-start text-sm hover:bg-secondary focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => onOpenExpense(entry.expenseId)}
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    <span className="block font-medium underline underline-offset-4">
                      {expenseNames.get(entry.expenseId) ?? "הוצאה"}
                    </span>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      <span className={overdue ? "font-medium text-destructive" : undefined}>
                        {label}
                      </span>
                      {" · "}
                      {entry.type}
                      {" · "}
                      <bdi>{formatDate(entry.date)}</bdi>
                    </span>
                  </span>
                  <bdi dir="rtl" className="font-medium tabular-nums">
                    {formatILS(entry.amount)}
                  </bdi>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}

/** Read-only monthly view. Caller must supply a fully loaded, permission-checked projection. */
export function PaymentTimeline({
  timeline,
  expenseNames,
  onOpenExpense,
  loading = false,
  error = false,
}: {
  timeline: PaymentTimelineData | null;
  expenseNames: ReadonlyMap<string, string>;
  onOpenExpense: (id: string) => void;
  loading?: boolean;
  error?: boolean;
}) {
  const max =
    timeline?.months.reduce((peak, row) => Math.max(peak, row.paid, row.openDue, row.future), 0) ??
    0;
  return (
    <section
      dir="rtl"
      aria-label="ציר זמן תשלומים"
      className="mt-6 rounded-2xl bg-card p-4 ring-1 ring-border"
    >
      <h3 className="font-display text-lg text-foreground">ציר זמן תשלומים</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        רישום עתידי יקטין את היתרה ביום התשלום לפי שעון ישראל. הוא עשוי להתייחס לאותו חיוב פתוח,
        ולכן הסכומים מוצגים בנפרד.
      </p>

      {loading && !error ? (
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
            <>
              {timeline.months.length > 1 && (
                <p className="mt-4 border-t border-border pt-3 text-xs text-muted-foreground">
                  הפסים בכל החודשים מוצגים באותו קנה מידה. השינוי בתשלומים מחושב בין חודשים רצופים
                  שהסתיימו.
                </p>
              )}
              <ul className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2">
                {timeline.months.map((row) => (
                  <li key={row.month} className="min-w-0 rounded-xl border border-border px-3 pt-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <h4 className="font-semibold">{monthLabel(row.month)}</h4>
                      {row.paidToDate !== null && (
                        <p className="text-xs text-muted-foreground">
                          שולם במצטבר{" "}
                          <bdi dir="rtl" className="font-medium tabular-nums text-foreground">
                            {formatILS(row.paidToDate)}
                          </bdi>
                        </p>
                      )}
                    </div>
                    <div className="mt-3 space-y-3">
                      {row.paidToDate !== null && (
                        <AmountBar
                          label={`שולם · ${row.paidCount} ${row.paidCount === 1 ? "תשלום" : "תשלומים"}`}
                          value={row.paid}
                          max={max}
                          color="bg-emerald-500"
                        />
                      )}
                      {row.paidChange !== null && (
                        <p className="text-xs text-muted-foreground">
                          {row.paidChange === 0 ? (
                            "שולם אותו סכום כמו בחודש הקודם"
                          ) : (
                            <>
                              שולם{" "}
                              <bdi dir="rtl" className="font-medium tabular-nums">
                                {formatILS(Math.abs(row.paidChange))}
                              </bdi>{" "}
                              {row.paidChange > 0 ? "יותר מהחודש הקודם" : "פחות מהחודש הקודם"}
                            </>
                          )}
                        </p>
                      )}
                      {row.futureCount > 0 && (
                        <AmountBar
                          label={`רישומים עתידיים · ${row.futureCount}`}
                          value={row.future}
                          max={max}
                          color="bg-primary"
                        />
                      )}
                      {row.openDueCount > 0 && (
                        <AmountBar
                          label={`פתוח לתשלום · ${row.openDueCount} ${row.openDueCount === 1 ? "חיוב" : "חיובים"}`}
                          value={row.openDue}
                          max={max}
                          color="bg-gold"
                        />
                      )}
                    </div>
                    <MonthEntries
                      row={row}
                      asOf={timeline.asOf}
                      expenseNames={expenseNames}
                      onOpenExpense={onOpenExpense}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}

          {timeline.undatedRemaining > 0 && (
            <p className="mt-4 rounded-xl border border-amber-400/40 bg-amber-50 p-3 text-sm text-amber-900">
              יתרה ללא מועד תשלום שמור{" "}
              <strong className="tabular-nums">{formatILS(timeline.undatedRemaining)}</strong>
            </p>
          )}
          {timeline.totalOverpaid > 0 && (
            <p className="mt-3 text-sm text-destructive">
              שולם ביתר{" "}
              <strong className="tabular-nums">{formatILS(timeline.totalOverpaid)}</strong>. סכום זה
              אינו מקזז חיובים פתוחים של הוצאות אחרות.
            </p>
          )}
        </>
      )}
    </section>
  );
}
