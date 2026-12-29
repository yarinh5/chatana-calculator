import { useState } from "react";
import { Calculator } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  ADVISOR_QUESTION_MAX_LENGTH,
  ADVISOR_QUESTIONS,
  parseAdvisorQuestionIntent,
  validateLocalAdvisorQuestion,
} from "@/lib/ai-advisor";
import { analyzeAdvisorQuestion, type AdvisorSources } from "@/lib/advisor-analysis";
import { AdvisorResults } from "./AdvisorResults";
import { AdvisorReview } from "./AdvisorReview";

// The production app remains a local calculator until pricing and a provider are approved.
const reviewQA =
  import.meta.env.DEV &&
  import.meta.env.MODE === "qa" &&
  import.meta.env.VITE_ADVISOR_REVIEW_QA === "true" &&
  import.meta.env.VITE_SUPABASE_URL === "http://127.0.0.1:54321";

export function AdvisorComposer({
  sources,
  eventId,
  basis,
}: {
  sources: AdvisorSources;
  eventId: string;
  basis?: "manual" | "list";
}) {
  const [question, setQuestion] = useState("");
  const [reduction, setReduction] = useState("");
  const [showResult, setShowResult] = useState(false);
  const validation = validateLocalAdvisorQuestion(question);
  const intent = parseAdvisorQuestionIntent(question);
  const permitted = (kind: string) =>
    (kind !== "payment_risks" || sources.canViewPayments) &&
    (kind !== "vendor_review" || sources.canViewVendors);
  const reductionValid =
    /^\d+$/.test(reduction) &&
    Number(reduction) > 0 &&
    Number(reduction) <= (sources.assumptions?.invitedGuests ?? 0);
  const message =
    validation === "too_long"
      ? `אפשר לכתוב עד ${ADVISOR_QUESTION_MAX_LENGTH} תווים.`
      : validation === "unsupported"
        ? "בחרו שאלה מהרשימה. בשאלת החיסכון אפשר לערוך את הסכום."
        : intent && !permitted(intent.kind)
          ? "השאלה אינה זמינה בהרשאות ובמסלול הנוכחיים."
          : intent?.kind === "guest_count_impact" && !reductionValid
            ? sources.assumptions?.invitedGuests
              ? `הזינו מספר שלם בין 1 ל־${sources.assumptions.invitedGuests}.`
              : "נדרשת כמות מוזמנים במחשבון כדי להשוות בין רשימות."
            : null;
  const ready = !!intent && !message && !validation;
  const result =
    showResult && ready ? analyzeAdvisorQuestion(question, sources, Number(reduction)) : null;
  function changeQuestion(value: string) {
    setQuestion(value);
    setShowResult(false);
    setReduction("");
  }
  return (
    <section
      className="space-y-4 rounded-2xl bg-card p-4 ring-1 ring-border sm:p-5"
      dir="rtl"
      aria-label="יועץ AI"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-display text-lg font-semibold">שאלות על תקציב החתונה</h2>
        <span className="inline-flex items-center gap-1 rounded-full bg-secondary px-3 py-1 text-xs font-medium">
          <Calculator aria-hidden size={14} />
          חישוב מקומי
        </span>
      </div>
      <p className="max-w-2xl text-sm text-muted-foreground">
        בחרו שאלה לחישוב לפי הנתונים במחשבון. שירות ה־AI עדיין לא מחובר. החישוב אינו משנה את האירוע.
        {!reviewQA && " השאלה נשארת במכשיר."}
      </p>
      <div className="flex flex-wrap gap-2">
        {Object.entries(ADVISOR_QUESTIONS)
          .filter(([kind]) => permitted(kind))
          .map(([kind, suggestion]) => (
            <button
              type="button"
              key={kind}
              aria-pressed={intent?.kind === kind}
              onClick={() => changeQuestion(suggestion)}
              className="min-h-10 rounded-xl border border-border px-3 py-2 text-right text-sm transition-colors hover:bg-secondary focus-visible:ring-2 focus-visible:ring-rose aria-pressed:border-rose aria-pressed:bg-rose/10"
            >
              {suggestion}
            </button>
          ))}
      </div>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) setShowResult(true);
        }}
      >
        <label className="block max-w-2xl text-sm font-medium">
          השאלה שלי
          <textarea
            value={question}
            onChange={(event) => changeQuestion(event.target.value)}
            rows={2}
            maxLength={ADVISOR_QUESTION_MAX_LENGTH}
            autoComplete="off"
            spellCheck={false}
            placeholder="בחרו שאלה מהרשימה למעלה"
            aria-describedby="advisor-question-status"
            className="mt-1 w-full resize-y rounded-xl border border-border bg-background p-3 text-sm font-normal outline-none focus-visible:ring-2 focus-visible:ring-rose"
          />
        </label>
        {intent?.kind === "guest_count_impact" && (
          <label className="block text-sm font-medium">
            בכמה מוזמנים לצמצם?
            <input
              className="mt-1 block min-h-10 w-36 rounded-xl border border-border bg-background px-3 tabular-nums"
              type="number"
              min={1}
              max={sources.assumptions?.invitedGuests}
              inputMode="numeric"
              aria-describedby="advisor-question-status"
              value={reduction}
              onChange={(event) => {
                setReduction(event.target.value);
                setShowResult(false);
              }}
            />
          </label>
        )}
        <p
          id="advisor-question-status"
          aria-live="polite"
          className="text-xs text-muted-foreground"
        >
          {message ??
            (intent?.kind === "saving_target"
              ? "אפשר להחליף את הסכום בשאלה בסכום חיסכון אחר בשקלים שלמים."
              : "אין להזין שמות, מספרי טלפון או פרטים מזהים.")}
        </p>
        <Button type="submit" disabled={!ready}>
          הצגת חישוב
        </Button>
      </form>
      <div aria-live="polite">{result && <AdvisorResults result={result} />}</div>
      {reviewQA && basis && result && result.kind !== "unavailable" && (
        <AdvisorReview
          key={JSON.stringify([eventId, basis, reduction, result.request])}
          question={{
            eventId,
            intent: result.request.intent,
            ...(result.kind === "planning_gaps" ? {} : { basis }),
            ...(result.kind === "guest_count_impact"
              ? { fewerInvitations: Number(reduction) }
              : {}),
          }}
        />
      )}
    </section>
  );
}
