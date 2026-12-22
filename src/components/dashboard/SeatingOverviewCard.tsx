import { Link } from "react-router-dom";
import { seatingIssueLabels } from "@/lib/seating-overview";
import type { usePlanningAudience } from "@/hooks/usePlanningAudience";

type Props = { seating: ReturnType<typeof usePlanningAudience>["seating"] };

export function SeatingOverviewCard({ seating }: Props) {
  const { data, error, loading, refreshing } = seating;
  const warnings = data ? seatingIssueLabels(data) : [];
  return (
    <section
      aria-label="סיכום הושבה"
      className="rounded-xl border border-border bg-card p-4 text-xs"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">סידורי הושבה · סקיצה פעילה</h3>
        <Link to="/seating" className="text-rose underline underline-offset-4">
          לסקיצת האולם
        </Link>
      </div>
      {loading || refreshing ? (
        <p role="status" className="text-muted-foreground">
          {loading ? "טוענים את ההושבה…" : "מעדכנים את נתוני ההושבה…"}
        </p>
      ) : error ? (
        <p role="alert" className="text-destructive">
          {error.message}{" "}
          <button type="button" className="underline" onClick={() => void seating.refresh()}>
            נסו שוב
          </button>
        </p>
      ) : !data ? (
        <p className="text-muted-foreground">עדיין אין סקיצת אולם פעילה שמורה.</p>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-2">
            <div className="rounded-lg bg-secondary p-3">
              <dt>שובצו מתוך כלל המוזמנים</dt>
              <dd className="mt-1 text-lg font-semibold">
                {data.seated} מתוך {data.invited}
              </dd>
            </div>
            <div className="rounded-lg bg-secondary p-3">
              <dt>ללא שולחן</dt>
              <dd className="mt-1 text-lg font-semibold">{data.unseated}</dd>
            </div>
          </dl>
          <p className="mt-2 text-muted-foreground">
            {data.tableCount === 1 ? "שולחן אחד" : `${data.tableCount} שולחנות`} ·{" "}
            {data.capacity === 1 ? "מקום אחד" : `${data.capacity} מקומות`}
          </p>
          {data.confirmed !== null && data.confirmedUnseated !== null && (
            <p className="mt-2 font-medium">
              {data.confirmed === 0
                ? "עדיין אין אורחים שאישרו הגעה"
                : `מתוך ${data.confirmed} שאישרו הגעה, ${data.confirmedUnseated} ללא שולחן`}
            </p>
          )}
          {warnings.length > 0 && (
            <ul className="mt-2 space-y-1 rounded-lg bg-amber-50 p-2 text-amber-950">
              {warnings.map((part) => (
                <li key={part}>{part}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
