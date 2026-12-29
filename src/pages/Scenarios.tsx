import { useMemo, useState, type ReactNode } from "react";
import { AppTopBar } from "@/components/AppTopBar";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { useScenarioBaseline } from "@/hooks/useScenarioBaseline";
import { useSubscription } from "@/hooks/useSubscription";
import { useWorkspace } from "@/hooks/useWorkspace";
import type { ScenarioBaseline } from "@/lib/scenario-baseline";
import {
  calculateBreakEvenAttendees,
  compareScenarios,
  simulateScenario,
  type ScenarioInput,
  type ScenarioResult,
} from "@/lib/scenario-domain";
import { newSecureUuid } from "@/lib/secure-uuid";
import { attendanceRatio } from "@/lib/attendance-forecast";
import { canStoreAgorot, parseAgorot } from "@/lib/agorot";

const formatAmount = (value: number) =>
  `${value.toLocaleString("he-IL", { maximumFractionDigits: 2 })} ₪`;
const formatDelta = (value: number) => `${value > 0 ? "+" : ""}${formatAmount(value)}`;

type Draft = Record<keyof ScenarioInput, string>;
type Calculation = {
  result: ScenarioResult | null;
  breakEvenAttendees: number | null;
  error: string | null;
};

const EMPTY_DRAFT: Draft = {
  invitedGuests: "",
  attendanceRate: "",
  actualGuests: "",
  mealPrice: "",
  reserveGuests: "",
  extraCostPerAttendee: "",
  vendorCosts: "",
  fixedCosts: "",
  averageGift: "",
  budget: "",
};

const FIELDS: { key: keyof Draft; label: string; suffix: string; step: string }[] = [
  { key: "invitedGuests", label: "מספר מוזמנים", suffix: "אנשים", step: "1" },
  { key: "attendanceRate", label: "שיעור הגעה צפוי", suffix: "%", step: "0.1" },
  { key: "actualGuests", label: "אורחים בפועל (אם ידוע)", suffix: "אנשים", step: "1" },
  { key: "mealPrice", label: "עלות משתנה למגיע (כולל מנה)", suffix: "₪", step: "0.01" },
  { key: "reserveGuests", label: "שמורת מקומות לעלות לפי אורח", suffix: "אנשים", step: "1" },
  { key: "extraCostPerAttendee", label: "עלות נוספת למגיע", suffix: "₪", step: "0.01" },
  { key: "vendorCosts", label: "הוצאות קבועות מקושרות לספק", suffix: "₪", step: "0.01" },
  { key: "fixedCosts", label: "יתר העלויות הקבועות", suffix: "₪", step: "0.01" },
  { key: "averageGift", label: "מתנה ממוצעת למגיע", suffix: "₪", step: "0.01" },
  { key: "budget", label: "מסגרת תקציב להשוואה", suffix: "₪", step: "0.01" },
];

const REQUIRED_FIELDS: (keyof Draft)[] = [
  "invitedGuests",
  "attendanceRate",
  "mealPrice",
  "reserveGuests",
  "extraCostPerAttendee",
  "vendorCosts",
  "fixedCosts",
  "averageGift",
];

function calculate(draft: Draft): Calculation {
  if (!Object.values(draft).some((value) => value.trim() !== "")) {
    return { result: null, breakEvenAttendees: null, error: null };
  }
  const missing = REQUIRED_FIELDS.filter((key) => draft[key].trim() === "");
  if (missing.length) {
    return {
      result: null,
      breakEvenAttendees: null,
      error: `חסרים נתונים לחישוב: ${missing.map((key) => FIELDS.find((field) => field.key === key)?.label).join(", ")}.`,
    };
  }
  const values = Object.fromEntries(
    FIELDS.map(({ key }) => [key, draft[key].trim() === "" ? 0 : Number(draft[key])]),
  ) as Record<keyof Draft, number>;
  for (const field of FIELDS) {
    if (!Number.isFinite(values[field.key]) || values[field.key] < 0) {
      return {
        result: null,
        breakEvenAttendees: null,
        error: `יש להזין ערך תקין שאינו שלילי בשדה ${field.label}.`,
      };
    }
    if (
      field.suffix === "₪" &&
      draft[field.key] !== "" &&
      !canStoreAgorot(parseAgorot(draft[field.key]))
    ) {
      return {
        result: null,
        breakEvenAttendees: null,
        error: `בשדה ${field.label} יש להזין סכום תקין באגורות שלמות, עד שתי ספרות אחרי הנקודה.`,
      };
    }
  }
  if (!Number.isSafeInteger(values.invitedGuests) || !Number.isSafeInteger(values.reserveGuests)) {
    return {
      result: null,
      breakEvenAttendees: null,
      error: "מספר המוזמנים ושמורת המקומות צריכים להיות מספרים שלמים.",
    };
  }
  if (draft.actualGuests.trim() !== "" && !Number.isSafeInteger(values.actualGuests)) {
    return {
      result: null,
      breakEvenAttendees: null,
      error: "מספר האורחים בפועל צריך להיות מספר שלם.",
    };
  }
  if (values.attendanceRate > 100) {
    return {
      result: null,
      breakEvenAttendees: null,
      error: "שיעור ההגעה צריך להיות בין 0 ל־100 אחוזים.",
    };
  }
  try {
    const input: ScenarioInput = {
      invitedGuests: values.invitedGuests,
      attendanceRate: attendanceRatio(values.attendanceRate),
      actualGuests: draft.actualGuests.trim() === "" ? null : values.actualGuests,
      mealPrice: values.mealPrice,
      reserveGuests: values.reserveGuests,
      extraCostPerAttendee: values.extraCostPerAttendee,
      vendorCosts: values.vendorCosts,
      fixedCosts: values.fixedCosts,
      averageGift: values.averageGift,
      budget: values.budget,
    };
    return {
      result: simulateScenario(input),
      breakEvenAttendees: calculateBreakEvenAttendees(input),
      error: null,
    };
  } catch {
    return {
      result: null,
      breakEvenAttendees: null,
      error: "הערכים גדולים מדי לחישוב. בדקו את המספרים שהוזנו.",
    };
  }
}

function ScenarioForm({
  title,
  draft,
  onChange,
  actions,
  baseline,
  overrides,
}: {
  title: string;
  draft: Draft;
  onChange: (key: keyof Draft, value: string) => void;
  actions?: ReactNode;
  baseline?: ScenarioBaseline;
  overrides?: Partial<Draft>;
}) {
  return (
    <fieldset className="rounded-2xl bg-card p-4 ring-1 ring-border sm:p-5">
      <legend className="px-2 font-display text-xl text-foreground">{title}</legend>
      {actions && <div className="mb-3 flex flex-wrap gap-2">{actions}</div>}
      <div className="grid gap-3 sm:grid-cols-2">
        {FIELDS.map((field) => (
          <label key={field.key} className="block text-sm">
            <span className="mb-1 block font-medium">{field.label}</span>
            <span className="flex min-h-11 items-center rounded-xl border border-input bg-background px-3">
              <input
                type="number"
                min="0"
                step={field.step}
                inputMode="decimal"
                value={draft[field.key]}
                onChange={(event) => onChange(field.key, event.target.value)}
                className="w-full rounded-sm bg-transparent focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-foreground"
              />
              <span className="shrink-0 text-xs text-muted-foreground">{field.suffix}</span>
            </span>
            {baseline && (
              <span className="mt-1 block text-xs text-muted-foreground">
                {Object.hasOwn(overrides ?? {}, field.key)
                  ? "הוזן ידנית לתרחיש זה · אינו משנה את האירוע"
                  : baseline[field.key].value === null
                    ? `לא ידוע · ${baseline[field.key].reason}`
                    : `מקור: ${baseline[field.key].source}`}
              </span>
            )}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function ResultCard({
  title,
  calculation,
  budgetEntered,
  actualGuestsEntered,
  invitedGuests,
}: {
  title: string;
  calculation: Calculation;
  budgetEntered: boolean;
  actualGuestsEntered: boolean;
  invitedGuests: number | null;
}) {
  const result = calculation.result;
  return (
    <section className="rounded-2xl bg-card p-4 ring-1 ring-border sm:p-5">
      <h2 className="font-display text-lg">{title}</h2>
      {calculation.error ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {calculation.error}
        </p>
      ) : !result ? (
        <p className="mt-3 text-sm text-muted-foreground">הזינו לפחות נתון אחד כדי לראות חישוב.</p>
      ) : (
        <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-muted-foreground">
              {actualGuestsEntered ? "אורחים בפועל" : "מגיעים לפי שיעור ההגעה"}
            </dt>
            <dd className="font-semibold tabular-nums">{result.expectedAttendees}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">הוצאות צפויות</dt>
            <dd className="font-semibold tabular-nums">{formatAmount(result.expectedExpenses)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">הכנסות ממתנות</dt>
            <dd className="font-semibold tabular-nums">
              {formatAmount(result.expectedGiftIncome)}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">רווח או הפסד צפוי</dt>
            <dd className="font-semibold tabular-nums">{formatAmount(result.expectedProfit)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">פער מול המסגרת</dt>
            <dd className="font-semibold tabular-nums">
              {budgetEntered ? formatAmount(result.budgetVariance) : "לא הוגדרה מסגרת"}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">מתנה ממוצעת לאיזון</dt>
            <dd className="font-semibold tabular-nums">
              {result.breakEvenGift === null
                ? "לא ניתן לחשב ללא מגיעים"
                : formatAmount(result.breakEvenGift)}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">מגיעים הדרושים לאיזון</dt>
            <dd className="font-semibold tabular-nums">
              {calculation.breakEvenAttendees === null
                ? "אין סף איזון כשהעלות למגיע אינה נמוכה מהמתנה"
                : `${calculation.breakEvenAttendees.toLocaleString("he-IL")} מגיעים`}
            </dd>
            {calculation.breakEvenAttendees !== null &&
              invitedGuests !== null &&
              calculation.breakEvenAttendees > invitedGuests && (
                <p className="text-xs text-muted-foreground">מעל מספר המוזמנים שהוזן</p>
              )}
          </div>
        </dl>
      )}
    </section>
  );
}

function ScenarioEditor({
  baseline,
  loading,
  error,
  refreshing,
  onRefresh,
}: {
  baseline: ScenarioBaseline;
  loading: boolean;
  error: boolean;
  refreshing: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [baseOverrides, setBaseOverrides] = useState<Partial<Draft>>({});
  const [alternatives, setAlternatives] = useState<{ id: string; draft: Draft }[]>([
    { id: "first", draft: { ...EMPTY_DRAFT } },
  ]);
  const base = useMemo(
    () => ({
      ...(Object.fromEntries(
        FIELDS.map(({ key }) => [
          key,
          baseline[key].value === null ? "" : String(baseline[key].value),
        ]),
      ) as Draft),
      ...baseOverrides,
    }),
    [baseline, baseOverrides],
  );
  const baseCalculation = useMemo(() => calculate(base), [base]);
  const calculations = useMemo(
    () => alternatives.map((alternative) => calculate(alternative.draft)),
    [alternatives],
  );

  const updateAlternative = (id: string, draft: Draft) =>
    setAlternatives((current) =>
      current.map((alternative) =>
        alternative.id === id ? { ...alternative, draft } : alternative,
      ),
    );

  return (
    <div className="space-y-5">
      <p role="note" className="rounded-2xl bg-gold/10 p-4 text-sm text-foreground">
        תרחיש הבסיס משתמש בנתוני האירוע הזמינים לכם, כולל יעד התקציב אם נשמר. אפשר להשלים שדות חסרים
        ידנית. הצפי מעוגל למספר שלם, מחצי אורח כלפי מעלה. הרזרבה מוסיפה עלות בלבד. מספר המגיעים
        בפועל מחליף את הצפי אם הזנתם אותו, גם אם הוא אפס. ב־Premium הנתון נטען מרישום ההגעה כשיש
        הרשאה וכל הקבוצות סומנו. השינויים בסימולטור אינם נשמרים באירוע. מעבר לאירוע אחר יתחיל טיוטה
        חדשה.
      </p>
      {loading && (
        <p role="status" className="text-sm text-muted-foreground">
          טוענים נתוני אירוע שמורים…
        </p>
      )}
      {refreshing && (
        <p role="status" className="text-sm text-muted-foreground">
          מרעננים נתוני אירוע…
        </p>
      )}
      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
        >
          <span>חלק ממקורות הנתונים לא נטענו. שדות אלה נשארו לא ידועים.</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void onRefresh()}>
            נסה שוב
          </Button>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        <ScenarioForm
          title="תרחיש בסיס · נתוני האירוע"
          draft={base}
          onChange={(key, value) => setBaseOverrides((current) => ({ ...current, [key]: value }))}
          baseline={baseline}
          overrides={baseOverrides}
        />
        <ResultCard
          title="תוצאת התרחיש הקיים"
          calculation={baseCalculation}
          budgetEntered={base.budget.trim() !== ""}
          actualGuestsEntered={base.actualGuests.trim() !== ""}
          invitedGuests={base.invitedGuests.trim() === "" ? null : Number(base.invitedGuests)}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-display text-xl">חלופות להשוואה ({alternatives.length})</h2>
        <Button
          type="button"
          variant="outline"
          onClick={() =>
            setAlternatives((current) => [...current, { id: newSecureUuid(), draft: { ...base } }])
          }
        >
          הוסף חלופה מנתוני הבסיס
        </Button>
      </div>
      {alternatives.map((alternative, index) => {
        const calculation = calculations[index];
        let comparison = null;
        let comparisonOverflow = false;
        if (baseCalculation.result && calculation.result) {
          try {
            comparison = compareScenarios(baseCalculation.result, calculation.result);
          } catch (error) {
            // Two valid results can still have a profit delta outside the exact range.
            if (!(error instanceof RangeError)) throw error;
            comparisonOverflow = true;
          }
        }
        return (
          <section key={alternative.id} className="space-y-4 border-t border-border pt-5">
            <div className="grid gap-4 lg:grid-cols-2">
              <ScenarioForm
                title={`חלופה ${index + 1}`}
                draft={alternative.draft}
                onChange={(key, value) =>
                  updateAlternative(alternative.id, { ...alternative.draft, [key]: value })
                }
                actions={
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => updateAlternative(alternative.id, { ...base })}
                    >
                      העתק מהתרחיש הקיים
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setAlternatives((current) =>
                          current.filter((item) => item.id !== alternative.id),
                        )
                      }
                    >
                      הסר חלופה
                    </Button>
                  </>
                }
              />
              <ResultCard
                title={`תוצאת חלופה ${index + 1}`}
                calculation={calculation}
                budgetEntered={alternative.draft.budget.trim() !== ""}
                actualGuestsEntered={alternative.draft.actualGuests.trim() !== ""}
                invitedGuests={
                  alternative.draft.invitedGuests.trim() === ""
                    ? null
                    : Number(alternative.draft.invitedGuests)
                }
              />
            </div>
            <div className="rounded-2xl bg-card p-4 ring-1 ring-border sm:p-5">
              <h3 className="font-display text-lg">השוואת חלופה {index + 1} לתרחיש הקיים</h3>
              {comparison ? (
                <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-4">
                  <div>
                    <dt className="text-muted-foreground">שינוי בהוצאות</dt>
                    <dd className="font-semibold tabular-nums">
                      {formatDelta(comparison.expenseDifference)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">שינוי בהכנסות</dt>
                    <dd className="font-semibold tabular-nums">
                      {formatDelta(comparison.incomeDifference)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">שינוי ברווח או בהפסד</dt>
                    <dd className="font-semibold tabular-nums">
                      {formatDelta(comparison.profitDifference)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">חיסכון אפשרי בהוצאות</dt>
                    <dd className="font-semibold tabular-nums">
                      {formatAmount(comparison.potentialSavings)}
                    </dd>
                  </div>
                </dl>
              ) : comparisonOverflow ? (
                <p role="alert" className="mt-3 text-sm text-destructive">
                  ההפרש בין התרחישים גדול מדי לחישוב מדויק. בדקו את הסכומים בשני התרחישים.
                </p>
              ) : (
                <p className="mt-3 text-sm text-muted-foreground">
                  הזינו נתונים תקינים בתרחיש הקיים ובחלופה כדי לראות את ההפרש.
                </p>
              )}
              {comparison && comparison.potentialSavings > 0 && comparison.incomeDifference < 0 && (
                <p className="mt-2 text-xs text-muted-foreground">
                  החיסכון בהוצאות אינו כולל את הירידה האפשרית בהכנסות; בדקו גם את השינוי ברווח.
                </p>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export default function Scenarios() {
  const { user } = useAuth();
  const workspace = useWorkspace();
  const eventId = workspace.activeEventId;
  const subscription = useSubscription(eventId, { includeExpenseCount: false });
  const canView = !!workspace.activeWorkspace && workspace.can("budget_view");
  const baseline = useScenarioBaseline(user?.id ?? null, canView ? eventId : null, {
    budgetView: canView,
    expensesView: canView && workspace.can("expenses_view"),
    guestsView: canView && workspace.can("guests_view"),
    vendorsView: canView && workspace.can("vendors_view"),
    attendanceView:
      canView &&
      workspace.can("guests_view") &&
      workspace.can("wedding_day_view") &&
      subscription.plan === "premium" &&
      !subscription.loading &&
      !subscription.error,
  });

  return (
    <div dir="rtl" className="min-h-screen bg-background">
      <AppTopBar subscription={subscription} />
      <main className="mx-auto max-w-6xl px-3 py-6 sm:px-4 md:px-6">
        <header className="mb-5">
          <h1 className="font-display text-3xl text-foreground">סימולציות תקציב</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            בדקו איך שינוי במספר המגיעים, המחירים והמתנות משפיע על התוצאה המשוערת.
          </p>
        </header>
        {workspace.loading ? (
          <p className="text-sm text-muted-foreground">טוענים סביבת עבודה...</p>
        ) : workspace.error ? (
          <p role="alert" className="text-sm text-destructive">
            לא ניתן לטעון את סביבת העבודה. נסו לרענן את העמוד.
          </p>
        ) : !workspace.activeWorkspace ? (
          <p className="text-sm text-muted-foreground">אין סביבת עבודה להצגה.</p>
        ) : !canView ? (
          <p role="alert" className="text-sm text-destructive">
            אין לך הרשאה לצפייה בתקציב של האירוע הזה.
          </p>
        ) : (
          <>
            {subscription.isExpired && (
              <p className="mb-4 rounded-xl bg-gold/10 p-3 text-sm">
                המנוי הסתיים. אפשר לחשב תרחישים מקומיים לצפייה בלבד; הם אינם משנים נתונים קיימים.
              </p>
            )}
            <ScenarioEditor
              key={`${user?.id ?? ""}:${eventId}`}
              baseline={baseline.baseline}
              loading={baseline.loading}
              refreshing={baseline.refreshing}
              error={baseline.error}
              onRefresh={baseline.refresh}
            />
          </>
        )}
      </main>
    </div>
  );
}
