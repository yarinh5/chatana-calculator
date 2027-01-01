import { useLayoutEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { useFinancialPlans } from "@/hooks/useFinancialPlans";
import {
  editPlanDraft,
  planDraftChanged,
  type PlanDraft,
  type SavedPlanTarget,
} from "@/lib/financial-plan-draft";
import {
  buildPlanPreviewSnapshot,
  parseOptionalPlanTarget,
  type PlanPreviewExpense,
} from "@/lib/financial-plan-preview";
import { isFuturePayment, type Payment } from "@/lib/payments";
import type { VendorRow } from "@/lib/vendors";
import { FinancialBreakdown } from "./FinancialBreakdown";
import { AdvisorComposer } from "@/components/advisor/AdvisorComposer";
import type { AdvisorContext } from "@/lib/advisor-analysis";

type Props = {
  eventId: string;
  plans: ReturnType<typeof useFinancialPlans>;
  today: string;
  expenses: readonly (PlanPreviewExpense & { name: string })[];
  guestCount: number;
  paymentsByExpense: ReadonlyMap<string, Payment[]> | null;
  canViewVendors: boolean;
  vendors: VendorRow[] | null;
  advisor?: AdvisorContext;
  advisorBasis?: "manual" | "list";
};

function currentText(target: SavedPlanTarget | null) {
  return target === null ? "" : String(target.amount);
}

export function FinancialPlanPreview({
  eventId,
  plans,
  today,
  expenses,
  guestCount,
  paymentsByExpense,
  canViewVendors,
  vendors,
  advisor,
  advisorBasis,
}: Props) {
  const {
    plan,
    loading,
    refreshing,
    error,
    refresh,
    saveEvent,
    saveExpense,
    canEdit: canEditPlan,
    isCurrent,
  } = plans;
  const [eventDraft, setEventDraft] = useState<PlanDraft | null>(null);
  const [expenseDrafts, setExpenseDrafts] = useState<Record<string, PlanDraft>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const savingRef = useRef(false);
  const visibleRef = useRef(true);
  const editSession = useRef(isCurrent);

  useLayoutEffect(() => {
    if (editSession.current !== isCurrent) {
      editSession.current = isCurrent;
      setEventDraft(null);
      setExpenseDrafts({});
      savingRef.current = false;
      setSavingKey(null);
    }
    // Activity hides the forecast during a guest outage. Settle saves silently while hidden.
    visibleRef.current = true;
    return () => {
      visibleRef.current = false;
    };
  }, [isCurrent]);

  const saveDraft = async (key: string, draft: PlanDraft, saved: SavedPlanTarget | null) => {
    const amount = parseOptionalPlanTarget(draft.text);
    if (
      !canEditPlan ||
      savingRef.current ||
      amount === undefined ||
      !planDraftChanged(draft, saved)
    )
      return;
    savingRef.current = true;
    setSavingKey(key);
    try {
      const result =
        key === "event"
          ? await saveEvent(amount, draft.base)
          : await saveExpense(key.slice("expense:".length), amount, draft.base);
      if (!isCurrent()) return;
      if (result === "unconfirmed") {
        if (visibleRef.current)
          toast.warning(
            "לא הצלחנו לאמת את השינוי. הטיוטה נשמרה בטופס. בדקו את היעד השמור לפני עריכה נוספת.",
          );
        return;
      }
      if (result === "rejected") {
        if (visibleRef.current)
          toast.error(
            "היעד לא נשמר. ייתכן שהשתנה במקום אחר או שאין הרשאה. רעננו את הנתונים, בטלו את השינוי והזינו אותו מחדש.",
          );
        return;
      }
      if (key === "event") setEventDraft(null);
      else
        setExpenseDrafts((previous) => {
          const next = { ...previous };
          delete next[key.slice("expense:".length)];
          return next;
        });
      if (visibleRef.current)
        toast.success(result === "verified" ? "הסכום אומת מול היעד השמור" : "יעד התכנון נשמר");
    } finally {
      if (isCurrent()) {
        savingRef.current = false;
        setSavingKey(null);
      }
    }
  };

  const targets = new Map<string, number | null>();
  for (const expense of expenses)
    targets.set(expense.id, plan.expenses.get(expense.id)?.amount ?? null);
  let snapshot = null;
  let sourceError = false;
  if (!loading && !error) {
    try {
      const amountsByExpense =
        paymentsByExpense === null
          ? null
          : new Map(
              [...paymentsByExpense].map(([id, payments]) => [
                id,
                payments
                  .filter((payment) => !isFuturePayment(payment.paymentDate, today))
                  .map((payment) => payment.amount),
              ]),
            );
      snapshot = buildPlanPreviewSnapshot(
        expenses,
        guestCount,
        targets,
        plan.event?.amount ?? null,
        amountsByExpense,
        canViewVendors,
      );
    } catch {
      sourceError = true;
    }
  }

  return (
    <div dir="rtl" className="mt-6 space-y-3">
      <details className="rounded-2xl bg-card p-4 ring-1 ring-border">
        <summary className="cursor-pointer font-semibold text-foreground">תכנון תקציב</summary>
        <p className="mt-2 text-sm text-muted-foreground">
          היעדים נשמרים בסביבת העבודה ומשותפים למי שמורשה לצפות בתקציב. הסיכום למטה מבוסס על יעדים
          שנשמרו.
        </p>
        {!loading && !error && (
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={refreshing || savingKey !== null}
            className="mt-2 inline-flex items-center gap-1 text-xs text-primary underline disabled:opacity-50"
          >
            <RefreshCw size={13} /> רעננו יעדים שמורים
          </button>
        )}
        {!canEditPlan && (
          <p className="mt-2 text-xs text-muted-foreground">
            אפשר לצפות ביעדים, אך אין הרשאה לערוך אותם כרגע.
          </p>
        )}
        {loading && (
          <p role="status" className="mt-3 flex items-center gap-2 text-sm">
            <Loader2 className="size-4 animate-spin" /> טוענים יעדי תכנון…
          </p>
        )}
        {!loading && !error && (
          <>
            {refreshing && (
              <p role="status" className="mt-2 text-xs text-muted-foreground">
                מרעננים יעדים שמורים…
              </p>
            )}
            <div className="mt-4 max-w-xs">
              <label htmlFor="event-plan" className="mb-1 block text-sm font-medium">
                יעד לכל האירוע (₪)
              </label>
              <div className="flex gap-2">
                <input
                  id="event-plan"
                  type="text"
                  inputMode="decimal"
                  dir="ltr"
                  value={eventDraft?.text ?? currentText(plan.event)}
                  onChange={(event) =>
                    setEventDraft((current) =>
                      editPlanDraft(current, plan.event, event.target.value),
                    )
                  }
                  placeholder="לא הוגדר"
                  disabled={!canEditPlan || savingKey !== null}
                  aria-invalid={
                    parseOptionalPlanTarget(eventDraft?.text ?? currentText(plan.event)) ===
                    undefined
                  }
                  className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-left tabular-nums disabled:opacity-60"
                />
                {canEditPlan && (
                  <button
                    type="button"
                    onClick={() => eventDraft && void saveDraft("event", eventDraft, plan.event)}
                    disabled={!planDraftChanged(eventDraft, plan.event) || savingKey !== null}
                    className="rounded-lg bg-rose px-3 text-sm font-medium text-white disabled:opacity-50"
                  >
                    {savingKey === "event" ? "שומרים…" : "שמור"}
                  </button>
                )}
              </div>
              {parseOptionalPlanTarget(eventDraft?.text ?? currentText(plan.event)) ===
                undefined && (
                <p role="alert" className="mt-1 text-xs text-destructive">
                  הזינו סכום לא שלילי עם עד שתי ספרות אחרי הנקודה.
                </p>
              )}
              {eventDraft && (
                <button
                  type="button"
                  onClick={() => setEventDraft(null)}
                  disabled={savingKey !== null}
                  className="mt-1 text-xs text-primary underline"
                >
                  בטל שינוי
                </button>
              )}
            </div>
            {expenses.length > 0 && (
              <div className="mt-4">
                <h4 className="font-medium">יעדים לפי הוצאה (לא חובה)</h4>
                <p className="mt-1 text-xs text-muted-foreground">
                  יעד חסר אינו נחשב לאפס. סיכום קטגוריה או ספק יופיע רק אם הוגדר יעד לכל ההוצאות
                  שבו.
                </p>
                <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {expenses.map((expense) => {
                    const saved = plan.expenses.get(expense.id) ?? null;
                    const draft = expenseDrafts[expense.id] ?? null;
                    const value = draft?.text ?? currentText(saved);
                    const invalid = parseOptionalPlanTarget(value) === undefined;
                    return (
                      <div key={expense.id}>
                        <label
                          htmlFor={`plan-${expense.id}`}
                          className="mb-1 block truncate text-sm font-medium"
                          title={expense.name}
                        >
                          {expense.name} (₪)
                        </label>
                        <div className="flex gap-2">
                          <input
                            id={`plan-${expense.id}`}
                            type="text"
                            inputMode="decimal"
                            dir="ltr"
                            value={value}
                            onChange={(event) =>
                              setExpenseDrafts((current) => ({
                                ...current,
                                [expense.id]: editPlanDraft(
                                  current[expense.id] ?? null,
                                  saved,
                                  event.target.value,
                                ),
                              }))
                            }
                            placeholder="לא הוגדר"
                            disabled={!canEditPlan || savingKey !== null}
                            aria-invalid={invalid}
                            className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-left tabular-nums disabled:opacity-60"
                          />
                          {canEditPlan && (
                            <button
                              type="button"
                              onClick={() =>
                                draft && void saveDraft(`expense:${expense.id}`, draft, saved)
                              }
                              disabled={!planDraftChanged(draft, saved) || savingKey !== null}
                              className="rounded-lg bg-rose px-3 text-sm font-medium text-white disabled:opacity-50"
                            >
                              {savingKey === `expense:${expense.id}` ? "שומרים…" : "שמור"}
                            </button>
                          )}
                        </div>
                        {invalid && (
                          <p role="alert" className="mt-1 text-xs text-destructive">
                            סכום לא תקין.
                          </p>
                        )}
                        {draft && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpenseDrafts((current) => {
                                const next = { ...current };
                                delete next[expense.id];
                                return next;
                              })
                            }
                            disabled={savingKey !== null}
                            className="mt-1 text-xs text-primary underline"
                          >
                            בטל שינוי
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </details>
      {error && (
        <div role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
          לא הצלחנו לטעון יעדי תכנון. הסיכום לא מוצג עד שהנתונים ייטענו.
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={refreshing}
            className="ms-2 inline-flex items-center gap-1 underline disabled:opacity-50"
          >
            <RefreshCw size={14} /> {refreshing ? "מרעננים…" : "נסו שוב"}
          </button>
        </div>
      )}
      {sourceError && (
        <p role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
          לא ניתן להציג את הפירוט הכספי בגלל נתון סכום לא תקין. בדקו את ההוצאות והתשלומים.
        </p>
      )}
      {advisor && (
        <AdvisorComposer
          eventId={eventId}
          basis={advisorBasis}
          sources={{
            ...advisor,
            expenses,
            canViewVendors,
            financial: snapshot,
            planPending: loading || refreshing || savingKey !== null,
          }}
        />
      )}
      {snapshot && (
        <FinancialBreakdown
          snapshot={snapshot}
          vendors={vendors}
          expenses={expenses.map(({ id, name }) => ({ id, name }))}
        />
      )}
    </div>
  );
}
