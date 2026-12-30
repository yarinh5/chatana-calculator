import type { CampaignStatus } from "@/lib/campaign-review";

export function CampaignDeliverySummary({ status }: { status: CampaignStatus }) {
  const { recipients, attempts, counts, queuedBreakdown } = status;
  const received = counts.delivered + counts.read;
  const rows = [
    ["ממתינות לביצוע", queuedBreakdown.scheduled],
    ["ללא אישור מהספק", queuedBreakdown.unconfirmed],
    ["התקבלו אצל הספק", queuedBreakdown.accepted],
    ["נשלחו וממתינות למסירה", counts.sent],
    ["נמסרו ללא אישור קריאה", counts.delivered],
    ["נקראו", counts.read],
    ["נכשלו", counts.failed],
    ["בוטלו", counts.cancelled],
  ] as const;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium">מסירה מאומתת</span>
        <span className="tabular-nums">
          {received} מתוך {recipients} קבוצות
        </span>
      </div>
      <progress
        aria-label="מסירה מאומתת כולל הודעות שנקראו"
        className="block h-2 w-full overflow-hidden rounded-full accent-primary"
        max={recipients}
        value={received}
      />
      <dl aria-label="מצב ההודעה האחרונה לכל קבוצה" className="grid gap-1.5 sm:grid-cols-2">
        {rows.map(
          ([title, count]) =>
            count > 0 && (
              <div
                key={title}
                className="flex items-center justify-between gap-3 rounded-lg bg-background/70 px-3 py-2"
              >
                <dt>{title}</dt>
                <dd className="font-semibold tabular-nums">{count}</dd>
              </div>
            ),
        )}
      </dl>
      {queuedBreakdown.unconfirmed > 0 && (
        <p className="rounded-lg border border-amber-400/50 bg-amber-100/40 p-3">
          עדיין אין אישור מהספק לחלק מההודעות. ייתכן שכבר נשלחו. כדי למנוע כפילות, בדקו שוב את המצב
          לפני שליחה נוספת.
        </p>
      )}
      {queuedBreakdown.accepted > 0 && (
        <p className="text-xs text-muted-foreground">
          הספק קיבל את הבקשה. נמתין לעדכון ממנו כדי לדעת אם ההודעה נשלחה ונמסרה.
        </p>
      )}
      {attempts > recipients && (
        <p className="text-xs text-muted-foreground">
          סה״כ {attempts} ניסיונות. הסיכום כולל את הניסיון האחרון לכל קבוצה.
        </p>
      )}
    </div>
  );
}
