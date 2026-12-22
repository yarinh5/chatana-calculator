import { Link } from "react-router-dom";
import { HEALTH_AREAS, type HealthActionCode, type HealthArea } from "@/lib/health-score";
import type { buildHealthScoreEvidence } from "@/lib/health-score-evidence";

const AREA_LABELS: Record<HealthArea, string> = {
  budget: "תקציב",
  payments: "תשלומים",
  rsvp: "אישורי הגעה",
  vendors: "ספקים",
  tasks: "משימות",
  seating: "הושבה",
  documents: "מסמכים",
};

const ACTIONS: Record<HealthActionCode, { label: string; path: string | null }> = {
  REVIEW_BUDGET: { label: "בדקו את התקציב", path: "/dashboard" },
  CLEAR_OVERDUE_PAYMENTS: { label: "טפלו בתשלומים באיחור", path: "/notifications" },
  COLLECT_RSVP: { label: "המשיכו לאסוף אישורי הגעה", path: "/rsvp" },
  CONFIRM_VENDORS: { label: "קדמו סגירת ספקים", path: "/vendors" },
  COMPLETE_OVERDUE_TASKS: { label: "טפלו במשימות באיחור", path: "/tasks" },
  ASSIGN_SEATS: { label: "שבצו את האורחים שאישרו", path: "/seating" },
  COMPLETE_DOCUMENTS: { label: "קשרו חוזים לספקים שנסגרו", path: "/documents" },
  COMPLETE_HEALTH_DATA: { label: "מקורות שמורים נוספים דרושים לציון כולל אמין", path: null },
};

export function HealthScorePanel({
  evidence,
  loading,
  refreshing,
}: {
  evidence: ReturnType<typeof buildHealthScoreEvidence>;
  loading: boolean;
  refreshing: boolean;
}) {
  const { result, details } = evidence;
  return (
    <section
      aria-label="מדד מצב החתונה"
      className="mt-4 rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5"
      dir="rtl"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg text-foreground">מדד מצב החתונה</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            חישוב שקוף מנתונים שמורים בלבד · כיסוי {result.coverage.weightedPercent}% מתוך תחומי
            המדד
          </p>
        </div>
        <div className="rounded-xl bg-secondary px-4 py-2 text-center">
          <p className="text-xs text-muted-foreground">ציון כולל</p>
          <p className="text-xl font-bold tabular-nums">
            {result.score === null ? "אין די נתונים" : `${result.score}/100`}
          </p>
        </div>
      </div>
      {loading && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          טוענים תחומים זמינים…
        </p>
      )}
      {refreshing && !loading && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          מרעננים נתונים שמורים…
        </p>
      )}
      {result.score === null && (
        <p className="mt-3 text-sm text-muted-foreground">
          לא מוצג ציון מספרי עד שיש כיסוי מספק. זמינים כעת {result.coverage.availableAreas} מתוך 7
          תחומים{result.coverage.weddingDateAvailable ? "." : "; חסר גם תאריך חתונה תקין."}
        </p>
      )}
      <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {HEALTH_AREAS.map((area) => {
          const score = result.areas[area];
          const detail = details[area];
          return (
            <div key={area} className="min-w-0 rounded-xl border border-border p-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-semibold">{AREA_LABELS[area]}</h3>
                <span className="font-semibold tabular-nums">
                  {score ? `${score.score}/100` : detail.informational ? "טרם משוקלל" : "לא זמין"}
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {score ? detail.summary : detail.missingReason}
              </p>
              {score?.deductions.map((deduction) => (
                <p key={deduction.code} className="mt-2 text-xs text-amber-700">
                  הפחתה של {deduction.points} נקודות · {ACTIONS[deduction.code].label}
                </p>
              ))}
            </div>
          );
        })}
      </div>
      {result.recommendedActions.length > 0 && (
        <div className="mt-4 border-t border-border pt-3 text-sm">
          <h3 className="font-semibold">פעולות מומלצות</h3>
          <ul className="mt-1 space-y-1 text-xs">
            {result.recommendedActions.map((code) => (
              <li key={code}>
                {ACTIONS[code].path ? (
                  <Link to={ACTIONS[code].path} className="text-rose underline">
                    {ACTIONS[code].label}
                  </Link>
                ) : (
                  <span className="text-muted-foreground">{ACTIONS[code].label}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
