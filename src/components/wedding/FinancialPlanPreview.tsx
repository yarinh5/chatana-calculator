import { useState } from "react";
import {
  buildPlanPreviewSnapshot,
  parseOptionalPlanTarget,
  type PlanPreviewExpense,
} from "@/lib/financial-plan-preview";
import type { Payment } from "@/lib/payments";
import type { VendorRow } from "@/lib/vendors";
import { FinancialBreakdown } from "./FinancialBreakdown";

type Props = {
  expenses: readonly (PlanPreviewExpense & { name: string })[];
  guestCount: number;
  paymentsByExpense: ReadonlyMap<string, Payment[]> | null;
  canViewVendors: boolean;
  vendors: VendorRow[] | null;
};

export function FinancialPlanPreview({
  expenses,
  guestCount,
  paymentsByExpense,
  canViewVendors,
  vendors,
}: Props) {
  const [eventDraft, setEventDraft] = useState("");
  const [expenseDrafts, setExpenseDrafts] = useState<Record<string, string>>({});
  const eventTarget = parseOptionalPlanTarget(eventDraft);
  const targets = new Map<string, number | null>();
  for (const expense of expenses) {
    const parsed = parseOptionalPlanTarget(expenseDrafts[expense.id] ?? "");
    targets.set(expense.id, parsed === undefined ? null : parsed);
  }
  const amountsByExpense =
    paymentsByExpense === null
      ? null
      : new Map(
          [...paymentsByExpense].map(([id, payments]) => [
            id,
            payments.map((payment) => payment.amount),
          ]),
        );

  let snapshot = null;
  let sourceError = false;
  try {
    snapshot = buildPlanPreviewSnapshot(
      expenses,
      guestCount,
      targets,
      eventTarget === undefined ? null : eventTarget,
      amountsByExpense,
      canViewVendors,
    );
  } catch {
    sourceError = true;
  }

  return (
    <div dir="rtl" className="mt-6 space-y-3">
      <details className="rounded-2xl bg-card p-4 ring-1 ring-border">
        <summary className="cursor-pointer font-semibold text-foreground">תכנון תקציב זמני</summary>
        <p className="mt-2 text-sm text-muted-foreground">
          הזינו יעדים להשוואה מול ההוצאות השמורות. היעדים נשארים בדף הזה בלבד ונמחקים במעבר אירוע או
          ביציאה; הם אינם נשמרים במסד.
        </p>
        <div className="mt-4 max-w-xs">
          <label htmlFor="event-plan-preview" className="mb-1 block text-sm font-medium">
            יעד לכל האירוע (₪)
          </label>
          <input
            id="event-plan-preview"
            type="text"
            inputMode="decimal"
            dir="ltr"
            value={eventDraft}
            onChange={(event) => setEventDraft(event.target.value)}
            placeholder="למשל 120000"
            aria-invalid={eventTarget === undefined}
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-left tabular-nums"
          />
          {eventTarget === undefined && (
            <p role="alert" className="mt-1 text-xs text-destructive">
              הזינו סכום לא שלילי עם עד שתי ספרות אחרי הנקודה. היעד הזה אינו נכלל בחישוב.
            </p>
          )}
        </div>
        {expenses.length > 0 && (
          <div className="mt-4">
            <h4 className="font-medium">יעדים לפי הוצאה (לא חובה)</h4>
            <p className="mt-1 text-xs text-muted-foreground">
              יעד חסר אינו נחשב לאפס. סיכום קטגוריה או ספק יופיע רק אם הוגדר יעד לכל ההוצאות שבו.
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {expenses.map((expense) => {
                const value = expenseDrafts[expense.id] ?? "";
                const invalid = parseOptionalPlanTarget(value) === undefined;
                return (
                  <div key={expense.id}>
                    <label
                      htmlFor={`plan-preview-${expense.id}`}
                      className="mb-1 block truncate text-sm font-medium"
                      title={expense.name}
                    >
                      {expense.name} (₪)
                    </label>
                    <input
                      id={`plan-preview-${expense.id}`}
                      type="text"
                      inputMode="decimal"
                      dir="ltr"
                      value={value}
                      onChange={(event) =>
                        setExpenseDrafts((current) => ({
                          ...current,
                          [expense.id]: event.target.value,
                        }))
                      }
                      placeholder="לא הוגדר"
                      aria-invalid={invalid}
                      className="w-full rounded-lg border border-border bg-background px-3 py-2 text-left tabular-nums"
                    />
                    {invalid && (
                      <p role="alert" className="mt-1 text-xs text-destructive">
                        סכום לא תקין; היעד אינו נכלל בחישוב.
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {(eventDraft || Object.values(expenseDrafts).some(Boolean)) && (
          <button
            type="button"
            onClick={() => {
              setEventDraft("");
              setExpenseDrafts({});
            }}
            className="mt-4 text-sm font-medium text-primary underline"
          >
            נקו את יעדי הטיוטה
          </button>
        )}
      </details>
      {sourceError && (
        <p role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
          לא ניתן להציג את הפירוט הכספי בגלל נתון סכום לא תקין. בדקו את ההוצאות והתשלומים.
        </p>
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
