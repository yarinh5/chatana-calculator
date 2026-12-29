import type { FinancialAmounts, FinancialSnapshot } from "@/lib/financial-domain";
import { CATEGORIES, formatILS, type CategoryKey } from "@/lib/wedding-data";
import type { VendorRow } from "@/lib/vendors";

type GroupRow = { key: string; label: string; amounts: FinancialAmounts };

function formatMaybeAmount(value: number | null, emptyText = "לא זמין") {
  return value === null ? emptyText : formatILS(value);
}

function formatVariance(value: number | null) {
  if (value === null) return "טרם הוגדר";
  if (value < 0) return `חריגה מהיעד ${formatILS(-value)}`;
  if (value > 0) return `מתחת ליעד ${formatILS(value)}`;
  return "לפי היעד";
}

function BreakdownTable({ title, rows }: { title: string; rows: GroupRow[] }) {
  return (
    <div className="min-w-0 rounded-2xl bg-card p-4 ring-1 ring-border">
      <h4 className="font-semibold text-foreground">{title}</h4>
      {rows.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">אין הוצאות להצגה.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[640px] text-right text-sm">
            <thead className="border-b border-border text-xs text-muted-foreground">
              <tr>
                <th className="py-2">
                  {title === "לפי קטגוריה" ? "קטגוריה" : title === "לפי ספק" ? "ספק" : "הוצאה"}
                </th>
                <th>תכנון</th>
                <th>התחייבות</th>
                <th>שולם</th>
                <th>נותר</th>
                <th>פער מהיעד</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="border-b border-border/60 last:border-0">
                  <th scope="row" className="py-2 font-medium">
                    {row.label}
                  </th>
                  <td className="text-muted-foreground">
                    {formatMaybeAmount(row.amounts.planned, "טרם הוגדר")}
                  </td>
                  <td className="tabular-nums">{formatILS(row.amounts.committed)}</td>
                  <td className="tabular-nums">{formatMaybeAmount(row.amounts.paid)}</td>
                  <td className="tabular-nums">{formatMaybeAmount(row.amounts.remaining)}</td>
                  <td className="tabular-nums">{formatVariance(row.amounts.variance)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function PlanComparison({ planned, committed }: Pick<FinancialAmounts, "planned" | "committed">) {
  if (planned === null)
    return (
      <p className="mt-3 text-xs text-muted-foreground">
        להשוואה חזותית נדרש יעד לאירוע או יעד לכל הוצאה.
      </p>
    );
  const scale = Math.max(planned, committed);
  const rows = [
    { label: "תקציב מתוכנן", value: planned, color: "bg-gold" },
    {
      label: "עלות ההתחייבויות",
      value: committed,
      color: committed > planned ? "bg-destructive" : "bg-rose",
    },
  ];
  return (
    <figure
      aria-label="תכנון מול התחייבויות"
      className="mt-4 space-y-3 border-t border-border pt-3 text-sm"
    >
      <figcaption className="font-semibold">תכנון מול התחייבויות</figcaption>
      {scale === 0 ? (
        <p className="text-muted-foreground">היעד וההתחייבויות עומדים על אפס.</p>
      ) : (
        rows.map(({ label, value, color }) => (
          <div key={label}>
            <div className="flex flex-wrap justify-between gap-x-3">
              <span>{label}</span>
              <bdi className="font-medium tabular-nums">{formatILS(value)}</bdi>
            </div>
            <div
              role="meter"
              aria-label={label}
              aria-valuemin={0}
              aria-valuemax={scale}
              aria-valuenow={value}
              aria-valuetext={formatILS(value)}
              className="mt-1 h-2.5 overflow-hidden rounded-full bg-secondary"
            >
              <div
                className={`h-full rounded-full ${color}`}
                style={{ width: `${(value / scale) * 100}%` }}
              />
            </div>
          </div>
        ))
      )}
    </figure>
  );
}

export function FinancialBreakdown({
  snapshot,
  vendors,
  expenses,
}: {
  snapshot: FinancialSnapshot;
  vendors: VendorRow[] | null;
  expenses: { id: string; name: string }[];
}) {
  const expenseRows: GroupRow[] = [...snapshot.expenses]
    .map(([key, amounts]) => ({
      key,
      label: expenses.find((expense) => expense.id === key)?.name ?? "הוצאה לא זמינה",
      amounts,
    }))
    .sort((a, b) => b.amounts.committed - a.amounts.committed);
  const categoryRows: GroupRow[] = [...snapshot.categories]
    .map(([key, amounts]) => ({
      key,
      label: CATEGORIES[key as CategoryKey]?.label ?? key,
      amounts,
    }))
    .sort((a, b) => b.amounts.committed - a.amounts.committed);
  const vendorRows: GroupRow[] =
    vendors === null
      ? []
      : [...snapshot.vendors]
          .map(([key, amounts]) => ({
            key,
            label: vendors.find((vendor) => vendor.id === key)?.business_name ?? "ספק לא זמין",
            amounts,
          }))
          .sort((a, b) => b.amounts.committed - a.amounts.committed);
  const totalCommitted = snapshot.event.committed;
  const remaining = snapshot.event.remaining;
  const covered = remaining === null ? 0 : Math.max(0, totalCommitted - remaining);
  const coveredPercent =
    remaining !== null && totalCommitted > 0 ? Math.min(100, (covered / totalCommitted) * 100) : 0;

  return (
    <section dir="rtl" className="mt-6 space-y-3" aria-label="פירוט כספי לקריאה בלבד">
      <div className="rounded-2xl bg-card p-4 ring-1 ring-border">
        <h3 className="font-display text-lg text-foreground">תמונת מצב כספית</h3>
        <p className="mt-1 text-xs text-muted-foreground">
          התחייבות מחושבת מההוצאות השמורות. יעדי התכנון מוצגים מהנתונים שנשמרו בסביבת העבודה.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-5">
          <div>
            <span className="block text-muted-foreground">תכנון</span>
            <strong>{formatMaybeAmount(snapshot.event.planned, "טרם הוגדר")}</strong>
          </div>
          <div>
            <span className="block text-muted-foreground">התחייבות</span>
            <strong>{formatILS(snapshot.event.committed)}</strong>
          </div>
          <div>
            <span className="block text-muted-foreground">שולם</span>
            <strong>{formatMaybeAmount(snapshot.event.paid)}</strong>
          </div>
          <div>
            <span className="block text-muted-foreground">נותר</span>
            <strong>{formatMaybeAmount(snapshot.event.remaining)}</strong>
          </div>
          <div>
            <span className="block text-muted-foreground">פער מהיעד</span>
            <strong>{formatVariance(snapshot.event.variance)}</strong>
          </div>
        </div>
        <PlanComparison planned={snapshot.event.planned} committed={snapshot.event.committed} />
        {snapshot.event.overpaid !== null && snapshot.event.overpaid > 0 && (
          <p className="mt-2 text-sm text-destructive">
            שולם ביתר {formatILS(snapshot.event.overpaid)}
          </p>
        )}
      </div>
      {remaining !== null && totalCommitted > 0 && (
        <div className="rounded-2xl bg-card p-4 ring-1 ring-border" aria-label="כיסוי התחייבויות">
          <h4 className="font-semibold text-foreground">כיסוי התחייבויות</h4>
          <p className="mt-1 text-xs text-muted-foreground">
            סכום ששולם מעבר להתחייבות של הוצאה מוצג בנפרד ואינו מקזז יתרה של הוצאה אחרת.
          </p>
          <div
            role="progressbar"
            aria-label="חלק ההתחייבויות שכוסה בתשלומים"
            aria-valuemin={0}
            aria-valuemax={totalCommitted}
            aria-valuenow={covered}
            className="mt-3 h-3 overflow-hidden rounded-full bg-gold/25"
          >
            <div
              className="h-full rounded-full bg-emerald-500"
              style={{ width: `${coveredPercent}%` }}
            />
          </div>
          <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs">
            <span>כוסה מההתחייבויות: {formatILS(covered)}</span>
            <span>יתרה פתוחה: {formatILS(remaining)}</span>
          </div>
        </div>
      )}
      {totalCommitted > 0 && categoryRows.length > 0 && (
        <div className="rounded-2xl bg-card p-4 ring-1 ring-border" aria-label="הוצאות לפי קטגוריה">
          <h4 className="font-semibold text-foreground">הוצאות לפי קטגוריה</h4>
          <div className="mt-3 space-y-3">
            {categoryRows.map((row) => {
              const percent = Math.max(
                0,
                Math.min(100, (row.amounts.committed / totalCommitted) * 100),
              );
              return (
                <div key={row.key}>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span>{row.label}</span>
                    <span className="tabular-nums">{formatILS(row.amounts.committed)}</span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={`חלק ${row.label} מסך ההוצאות`}
                    aria-valuemin={0}
                    aria-valuemax={totalCommitted}
                    aria-valuenow={row.amounts.committed}
                    className="mt-1 h-2 overflow-hidden rounded-full bg-secondary"
                  >
                    <div className="h-full rounded-full bg-gold" style={{ width: `${percent}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        <BreakdownTable title="לפי קטגוריה" rows={categoryRows} />
        {vendors !== null && (
          <div className="min-w-0">
            <BreakdownTable title="לפי ספק" rows={vendorRows} />
            <p className="mt-2 text-xs text-muted-foreground">
              פירוט הספקים כולל רק הוצאות שקושרו לספק; סכום האירוע כולל גם הוצאות ללא ספק.
            </p>
          </div>
        )}
      </div>
      <BreakdownTable title="לפי הוצאה" rows={expenseRows} />
      {vendors === null && (
        <p className="text-xs text-muted-foreground">
          פירוט לפי ספק מוצג כאשר קיימת הרשאת צפייה ונתוני הספקים זמינים.
        </p>
      )}
    </section>
  );
}
