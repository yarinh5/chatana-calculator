import { Link } from "react-router-dom";
import { formatGiftAmount, type GiftSummary } from "@/lib/gifts";

export function GiftChart({
  summary,
  loading,
  error,
  refreshing,
}: {
  summary: GiftSummary | undefined;
  loading: boolean;
  error: boolean;
  refreshing: boolean;
}) {
  return (
    <section
      className="min-w-0 rounded-xl border border-border bg-card p-4 text-xs"
      aria-label="מתנות שנשמרו"
      dir="rtl"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-foreground">מתנות שנרשמו</h3>
        <Link to="/guests" className="text-rose underline">
          לרשימת המוזמנים
        </Link>
      </div>
      {!summary && loading && <p className="mt-3 text-muted-foreground">טוענים מתנות שמורות…</p>}
      {!summary && error && (
        <p role="alert" className="mt-3 text-destructive">
          לא ניתן לטעון את נתוני המתנות.
        </p>
      )}
      {summary && (
        <>
          <p className="mt-2 text-sm font-semibold tabular-nums text-foreground">
            {formatGiftAmount(summary.total)} · {summary.giftedGroups}{" "}
            {summary.giftedGroups === 1 ? "קבוצה עם מתנה" : "קבוצות עם מתנה"}
          </p>
          {summary.total > 0 ? (
            <div className="mt-3 space-y-3" aria-label="מתנות לפי אמצעי תשלום">
              {summary.byPaymentMethod.map((item) => (
                <div key={item.label}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 break-words">{item.label}</span>
                    <span className="tabular-nums">
                      {formatGiftAmount(item.total)} · {item.groups}{" "}
                      {item.groups === 1 ? "קבוצה" : "קבוצות"}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={`מתנות לפי אמצעי תשלום: ${item.label}`}
                    aria-valuemin={0}
                    aria-valuemax={summary.total}
                    aria-valuenow={item.total}
                    className="mt-1 h-2 overflow-hidden rounded-full bg-secondary"
                  >
                    <div
                      className="h-full rounded-full bg-rose"
                      style={{ width: `${Math.min(100, (item.total / summary.total) * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="mt-2 text-muted-foreground">
              {summary.invalidGiftRows > 0
                ? "אין מתנות תקינות שניתן לסכם כרגע."
                : "עדיין לא נרשמו מתנות בקבוצות ההזמנה."}
            </p>
          )}
          {summary.invalidGiftRows > 0 && (
            <p role="status" className="mt-3 text-amber-700">
              {summary.invalidGiftRows} רשומות עם סכום לא תקין לא נכללו בסיכום.
            </p>
          )}
          {error && (
            <p role="status" className="mt-2 text-amber-700">
              הרענון נכשל; מוצגים הנתונים האחרונים שנטענו.
            </p>
          )}
          {!error && refreshing && <p className="mt-2 text-muted-foreground">מעדכן נתונים…</p>}
        </>
      )}
    </section>
  );
}
