import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import type { AdvisorAnalysis } from "@/lib/advisor-analysis";
import { ACTIONS } from "@/lib/health-labels";
import { formatILS as ils } from "@/lib/wedding-data";

type Metric = [string, string | number];
function Calculation({
  title,
  rows,
  children,
  simulate = false,
}: {
  title: string;
  rows: Metric[];
  children: ReactNode;
  simulate?: boolean;
}) {
  return (
    <section
      dir="rtl"
      aria-label="תוצאות החישוב"
      className="space-y-3 rounded-xl bg-secondary/60 p-4 text-sm"
    >
      <h3 className="font-semibold">{title}</h3>
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {rows.map(([label, value]) => (
          <div className="min-w-0" key={label}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-1 break-words text-base font-semibold tabular-nums">
              <bdi>{value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      <div className="max-w-3xl space-y-1 leading-6">{children}</div>
      {simulate && (
        <Link to="/scenarios" className="inline-block font-medium text-primary underline">
          השוואת תרחישים בסימולטור
        </Link>
      )}
    </section>
  );
}

export function AdvisorResults({ result: r }: { result: AdvisorAnalysis }) {
  switch (r.kind) {
    case "unavailable":
      return (
        <p role="status" className="rounded-xl bg-secondary p-3 text-sm">
          {r.reason}
        </p>
      );
    case "budget_review":
      return (
        <Calculation
          title={
            r.variance === null
              ? "טרם נקבע יעד כולל"
              : r.variance < 0
                ? "העלות גבוהה מהיעד"
                : r.variance === 0
                  ? "העלות שווה ליעד"
                  : "העלות נמוכה מהיעד"
          }
          rows={[
            ["עלות לפי המחשבון", ils(r.committed)],
            ["יעד לפי התכנון השמור", r.planned === null ? "טרם הוגדר" : ils(r.planned)],
            [
              r.variance !== null && r.variance < 0 ? "חריגה מהיעד" : "מרווח בתקציב",
              r.variance === null ? "לא ידוע" : ils(Math.abs(r.variance)),
            ],
            ["הוצאות עם יעד", `${r.withTargets} מתוך ${r.expenseCount}`],
          ]}
        >
          {r.withTargets === 0
            ? "אפשר להגדיר יעד לכל הוצאה בתכנון התקציב כדי לאתר חריגות."
            : r.aboveTarget > 0
              ? `יש ${r.aboveTarget} סעיפים מעל היעד. סך החריגות בהם הוא ${ils(r.overrun)}, לפני קיזוז סעיפים זולים מהמתוכנן. בדקו אותם תחילה בפירוט ההוצאות.`
              : "כל ההוצאות שנקבע להן יעד עומדות בו."}
        </Calculation>
      );
    case "break_even_gift":
      return (
        <Calculation
          simulate
          title="מעטפה ממוצעת לאיזון לכל אורח שמגיע"
          rows={[
            ["נדרש לאורח", ils(r.breakEvenGift)],
            ["ממוצע שהוגדר", ils(r.average)],
            ["מגיעים צפויים", r.attendees],
            ["עלות כוללת", ils(r.cost)],
          ]}
        >
          <p>
            העלות כוללת {r.reserve} מקומות רזרבה. מחלקים אותה במספר המגיעים הצפויים ומעגלים כלפי
            מעלה לאגורה הקרובה.
          </p>
          <p>
            {r.average >= r.breakEvenGift
              ? "לפי התחזית, המעטפה שהגדרתם מכסה את ההוצאות."
              : "המעטפה שהגדרתם נמוכה מסכום האיזון. בדקו אם ניתן להקטין את העלויות הקבועות."}
          </p>
        </Calculation>
      );
    case "guest_count_impact": {
      const { alternative, delta } = r;
      return (
        <Calculation
          simulate
          title={
            delta.profitDifference < 0
              ? "צמצום הרשימה מקטין את היתרה הצפויה"
              : delta.profitDifference > 0
                ? "צמצום הרשימה משפר את היתרה הצפויה"
                : "אין שינוי ביתרה הצפויה"
          }
          rows={[
            ["מגיעים אחרי הצמצום", alternative.expectedAttendees],
            ["הוצאות צפויות", ils(alternative.expectedExpenses)],
            ["הכנסות צפויות", ils(alternative.expectedGiftIncome)],
            ["יתרה צפויה", ils(alternative.expectedProfit)],
          ]}
        >
          <p>
            לפי שיעור הגעה של {r.rate}% ו־{r.reserve} מקומות רזרבה, התחזית משתנה מ־
            {r.previousAttendees} ל־{alternative.expectedAttendees} מגיעים.
          </p>
          <p>
            החיסכון בהוצאות הוא {ils(delta.potentialSavings)} וההכנסה ממתנות קטנה ב־
            {ils(Math.abs(delta.incomeDifference))}.
            {delta.profitDifference !== 0 &&
              ` היתרה ${delta.profitDifference < 0 ? "קטנה" : "גדלה"} ב־${ils(Math.abs(delta.profitDifference))}.`}
          </p>
          <p>ההשוואה מניחה שהעלויות הקבועות נשארות זהות. בדקו אם יש התחייבות למינימום מנות.</p>
        </Calculation>
      );
    }
    case "saving_target":
      return (
        <Calculation
          simulate
          title="מה יידרש כדי לעמוד ביעד החיסכון?"
          rows={[
            ["יעד חיסכון", ils(r.target)],
            ["עלות בחיסכון של סכום היעד", ils(r.costAfter)],
            ["יתרה צפויה בעמידה ביעד", ils(r.profitAfter)],
          ]}
        >
          {r.fixedCut > 0 &&
            (r.variableCut === 0 ? (
              <p>
                אם המחירים עדיין פתוחים למשא ומתן, בדקו קיצוץ של {ils(r.fixedCut)} בהוצאות הקבועות.
              </p>
            ) : (
              <p>
                גם אם תקצצו את כל ההוצאות הקבועות ({ils(r.fixedCut)}), יידרש חיסכון נוסף של{" "}
                {ils(r.variableCut)} בעלויות לפי אורח.
              </p>
            ))}
          {r.seatOffer && r.perSeat !== null && (
            <p>
              כדי לעמוד ביעד דרך הוזלה אחידה בלבד, נדרשת הנחה של לפחות <bdi>{ils(r.perSeat)}</bdi>{" "}
              לכל אחד מ־{r.seats} המקומות, כולל רזרבה. המחיר הכולל למקום אחרי ההנחה יהיה{" "}
              <bdi>{ils(r.seatOffer.price)}</bdi>.
              {r.seatOffer.saving > r.target && (
                <>
                  {" "}
                  אחרי עיגול ההנחה כלפי מעלה לאגורה תחסכו <bdi>{ils(r.seatOffer.saving)}</bdi>.
                  העלות תהיה <bdi>{ils(r.seatOffer.cost)}</bdi> והיתרה הצפויה תהיה{" "}
                  <bdi>{ils(r.seatOffer.profit)}</bdi>.
                </>
              )}
            </p>
          )}
          <p>החישוב מניח שמספר המגיעים והמתנות לא ישתנו. בדקו את תנאי החוזים לפני קבלת החלטה.</p>
        </Calculation>
      );
    case "vendor_review":
      return (
        <Calculation
          title="התחייבויות לפי ספקים"
          rows={[
            ["ספקים עם הוצאות", r.linkedVendors],
            ["עלות משויכת", ils(r.linkedCommitted)],
            ["הסכום הגבוה לספק אחד", ils(r.largestCommitment)],
            ["עלות ללא שיוך", ils(r.unlinked)],
          ]}
        >
          הסיכום כולל רק הוצאות שקושרו לספקים. השוו את ההתחייבות הגבוהה להצעה חלופית באותו היקף
          שירות. הצעות מחיר אינן מתווספות להוצאות.
        </Calculation>
      );
    case "payment_risks":
      return (
        <Calculation
          title={r.overdueCount ? "יש תשלומים באיחור" : "תשלומים לפי הוצאה"}
          rows={[
            ["שולם", ils(r.paid)],
            ["נותר לתשלום", ils(r.remaining)],
            ["שולם ביתר", ils(r.overpaid)],
            ["הוצאות באיחור", r.overdueCount],
          ]}
        >
          {r.overdueCount > 0 && <p>עברו תחילה על מועדי התשלום שחלפו בציר התשלומים.</p>}
          {r.overpaid > 0
            ? "בדקו את התשלומים העודפים לפני העברה נוספת. עודף בהוצאה אחת אינו מקטין יתרה בהוצאה אחרת."
            : r.remaining > 0
              ? "לפני סגירת היתרה השוו את התשלומים שנרשמו לאסמכתאות מול כל ספק."
              : "לפי הרישומים, לא נותרה יתרה לתשלום."}
        </Calculation>
      );
    case "planning_gaps": {
      const { score, coverage, recommendedActions } = r.health;
      return (
        <Calculation
          title="מה משפיע על מדד מצב החתונה?"
          rows={[
            ["ציון משוקלל", score === null ? "אין די נתונים" : `${score}/100`],
            ["כיסוי המדד", `${coverage.weightedPercent}%`],
            ["תחומים שנמדדו", `${coverage.availableAreas} מתוך ${coverage.totalAreas}`],
          ]}
        >
          <p>המדד משקלל רק תחומים עם נתונים שמורים וזמינים. תחום חסר אינו מקבל ציון אפס.</p>
          {!coverage.weddingDateAvailable && <p>נדרש תאריך חתונה תקין לחישוב הדחיפות.</p>}
          {recommendedActions.length > 0 ? (
            <ol className="list-inside list-decimal">
              {recommendedActions.map((code) => (
                <li key={code}>{ACTIONS[code].label}</li>
              ))}
            </ol>
          ) : (
            <p>לא נמצאו פערים בתחומים שנמדדו.</p>
          )}
        </Calculation>
      );
    }
  }
}
