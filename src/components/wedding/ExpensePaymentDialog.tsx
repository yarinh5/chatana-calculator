import { useEffect, useRef, useState, type ReactNode } from "react";
import { X, Plus, Trash2, Pencil } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatILS } from "@/lib/wedding-data";
import { newSecureUuid } from "@/lib/secure-uuid";
import {
  PAYMENT_METHODS,
  PAYMENT_TYPES,
  formatDate,
  parseDepositPercent,
  parsePaymentAmount,
  statusTone,
  isFuturePayment,
  invalidOptionalDate,
  isPaymentDate,
  type ExpenseFinance,
  type Payment,
  type StoredPayment,
  type PaymentStatus,
} from "@/lib/payments";

export type DialogExpense = {
  id: string;
  name: string;
  requiresDeposit: boolean;
  depositPercent: number;
  depositDate: string | null;
  balanceDate: string | null;
};

export function StatusBadge({ status, className }: { status: PaymentStatus; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1",
        statusTone(status),
        className,
      )}
    >
      {status}
    </span>
  );
}

export function ProgressBar({ percent, className }: { percent: number; className?: string }) {
  return (
    <div className={cn("h-2 w-full overflow-hidden rounded-full bg-secondary", className)}>
      <div
        className="h-full rounded-full bg-gold transition-all"
        style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
      />
    </div>
  );
}

type FormState = {
  amount: string;
  paymentDate: string;
  paymentType: string;
  paymentMethod: string;
  note: string;
};

type DepositDraft = {
  requiresDeposit: boolean;
  depositPercent: string;
  depositDate: string;
  balanceDate: string;
};

const dateError = "השלימו תאריך תקין עם שנה בת ארבע ספרות או נקו את השדה כולו.";

const depositDraftFromExpense = (expense: DialogExpense): DepositDraft => ({
  requiresDeposit: expense.requiresDeposit,
  depositPercent: String(expense.depositPercent),
  depositDate: expense.depositDate ?? "",
  balanceDate: expense.balanceDate ?? "",
});

const emptyForm = (today: string): FormState => ({
  amount: "",
  paymentDate: today,
  paymentType: PAYMENT_TYPES[0],
  paymentMethod: PAYMENT_METHODS[0],
  note: "",
});

export function ExpensePaymentDialog({
  today,
  expense,
  finance,
  payments,
  paymentWarning,
  readOnly,
  onClose,
  onUpdateExpense,
  onAddPayment,
  onUpdatePayment,
  onDeletePayment,
}: {
  today: string;
  expense: DialogExpense;
  finance: ExpenseFinance;
  payments: StoredPayment[];
  paymentWarning: ReactNode;
  readOnly?: boolean;
  onClose: () => void;
  onUpdateExpense: (patch: Partial<DialogExpense>) => Promise<boolean>;
  onAddPayment: (p: Payment) => Promise<boolean>;
  onUpdatePayment: (
    payment: StoredPayment,
    patch: Omit<Payment, "id" | "expenseId">,
  ) => Promise<boolean>;
  onDeletePayment: (payment: StoredPayment) => Promise<boolean>;
}) {
  const [form, setForm] = useState<FormState>(emptyForm(today));
  const [editing, setEditing] = useState<StoredPayment | null>(null);
  const newPaymentId = useRef<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [editingDeposit, setEditingDeposit] = useState(false);
  const [depositDraft, setDepositDraft] = useState<DepositDraft>(() =>
    depositDraftFromExpense(expense),
  );
  const [depositBaseline, setDepositBaseline] = useState<DepositDraft>(() =>
    depositDraftFromExpense(expense),
  );
  const [depositError, setDepositError] = useState<string | null>(null);
  const depositDateInput = useRef<HTMLInputElement>(null);
  const balanceDateInput = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function runMutation(
    action: () => Promise<boolean>,
    failureMessage: string,
    errorTarget: "payment" | "deposit" = "payment",
  ) {
    if (readOnly || busyRef.current) return false;
    const reportError = errorTarget === "deposit" ? setDepositError : setFormError;
    busyRef.current = true;
    setBusy(true);
    reportError(null);
    try {
      const success = await action();
      if (mountedRef.current && !success) reportError(failureMessage);
      return success;
    } catch {
      if (mountedRef.current) reportError(failureMessage);
      return false;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  function clearDateError() {
    if (depositError === dateError) setDepositError(null);
  }

  function checkDate(input: HTMLInputElement | null) {
    if (!input || !invalidOptionalDate(input)) return true;
    setDepositError(dateError);
    input.focus();
    return false;
  }

  async function saveDeposit() {
    if (readOnly || busyRef.current || !editingDeposit) return;
    if (!checkDate(depositDateInput.current) || !checkDate(balanceDateInput.current)) return;
    // A refresh can replace the parent's write version while this draft is open.
    // Check the same group of fields as updateExpense's version conflict retry.
    const latest = depositDraftFromExpense(expense);
    if (
      latest.requiresDeposit !== depositBaseline.requiresDeposit ||
      latest.depositPercent !== depositBaseline.depositPercent ||
      latest.depositDate !== depositBaseline.depositDate ||
      latest.balanceDate !== depositBaseline.balanceDate
    ) {
      setDepositError(
        "פרטי המקדמה או היתרה השתנו בזמן העריכה. השינויים שלכם נשארו בטופס ולא נשמרו. כדי לראות את הפרטים העדכניים, לחצו על ״ביטול״ ופתחו את העריכה מחדש.",
      );
      return;
    }
    const percent = depositDraft.requiresDeposit
      ? parseDepositPercent(depositDraft.depositPercent)
      : null;
    if (depositDraft.requiresDeposit && percent === null) {
      setDepositError("יש להזין אחוז מקדמה בין 0 ל־100.");
      return;
    }
    const patch: Partial<DialogExpense> = {};
    if (depositDraft.requiresDeposit !== depositBaseline.requiresDeposit)
      patch.requiresDeposit = depositDraft.requiresDeposit;
    if (percent !== null && percent !== Number(depositBaseline.depositPercent))
      patch.depositPercent = percent;
    if (depositDraft.depositDate !== depositBaseline.depositDate)
      patch.depositDate = depositDraft.depositDate || null;
    if (depositDraft.balanceDate !== depositBaseline.balanceDate)
      patch.balanceDate = depositDraft.balanceDate || null;
    if (Object.keys(patch).length === 0) {
      setEditingDeposit(false);
      setDepositError(null);
      return;
    }
    const success = await runMutation(
      () => onUpdateExpense(patch),
      "שמירת פרטי המקדמה נכשלה. הפרטים שהזנת נשארו בטופס.",
      "deposit",
    );
    if (success && mountedRef.current) setEditingDeposit(false);
  }

  function resetPaymentForm(open = false) {
    newPaymentId.current = null;
    setEditing(null);
    setForm(emptyForm(today));
    setFormError(null);
    setShowForm(open);
  }

  async function removePayment(payment: StoredPayment) {
    if (readOnly || busyRef.current || !window.confirm("למחוק את התשלום?")) return;
    const removed = await runMutation(
      () => onDeletePayment(payment),
      "המחיקה לא אושרה. בדקו את פרטי התשלום העדכניים לפני ניסיון נוסף.",
    );
    if (removed && mountedRef.current && editing?.id === payment.id) resetPaymentForm();
  }

  function startEdit(p: StoredPayment) {
    if (readOnly || busyRef.current) return;
    newPaymentId.current = null;
    setFormError(null);
    setEditing(p);
    setShowForm(true);
    setForm({
      amount: String(p.amount),
      paymentDate: p.paymentDate,
      paymentType: p.paymentType,
      paymentMethod: p.paymentMethod,
      note: p.note ?? "",
    });
  }

  async function submit() {
    if (readOnly || busyRef.current) return;
    if (!isPaymentDate(form.paymentDate)) {
      setFormError("בחרו תאריך תשלום תקין.");
      return;
    }
    const amount = parsePaymentAmount(form.amount);
    if (amount === null) {
      setFormError("יש להזין סכום תשלום חיובי באגורות שלמות (עד שתי ספרות אחרי הנקודה).");
      return;
    }
    const base = {
      amount,
      paymentDate: form.paymentDate,
      paymentType: form.paymentType,
      paymentMethod: form.paymentMethod,
      note: form.note.trim() || null,
    };
    const success = await runMutation(
      () =>
        editing
          ? onUpdatePayment(editing, base)
          : onAddPayment({
              id: (newPaymentId.current ??= newSecureUuid()),
              expenseId: expense.id,
              ...base,
            }),
      editing
        ? "העדכון לא אושר. ייתכן שהתשלום השתנה. בדקו את ההיסטוריה ופתחו את התשלום מחדש לעריכה."
        : "לא הצלחנו לאמת את השמירה. הפרטים נשארו בטופס. בדקו את ההיסטוריה או נסו שוב מאותו טופס.",
    );
    if (success && mountedRef.current) resetPaymentForm();
  }

  return (
    <div
      dir="rtl"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4"
    >
      <div className="max-h-[92vh] w-full overflow-y-auto rounded-t-3xl bg-card p-4 shadow-xl ring-1 ring-border sm:max-w-2xl sm:rounded-3xl sm:p-6">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h3 className="font-display text-xl text-foreground">{expense.name}</h3>
            <StatusBadge status={finance.status} className="mt-1" />
          </div>
          <button
            onClick={onClose}
            disabled={busy}
            aria-label="סגור"
            className="rounded-full p-2 hover:bg-secondary disabled:opacity-50"
          >
            <X size={18} />
          </button>
        </div>

        {readOnly && (
          <p
            role="status"
            className="mb-3 rounded-xl bg-secondary/50 px-3 py-2 text-sm text-muted-foreground"
          >
            התשלומים ופרטי המקדמה זמינים לצפייה בלבד.
          </p>
        )}
        {paymentWarning}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <MiniCard label="מחיר" value={formatILS(finance.price)} />
          <MiniCard label="שולם" value={formatILS(finance.totalPaid)} />
          <MiniCard label="נותר" value={formatILS(finance.remaining)} />
          <MiniCard label="אחוז ששולם" value={`${finance.percentPaid}%`} />
        </div>
        <ProgressBar percent={finance.percentPaid} className="mt-3" />
        {finance.overpaid > 0 && (
          <p className="mt-2 text-sm text-destructive">שולם ביתר {formatILS(finance.overpaid)}</p>
        )}

        {expense.requiresDeposit && (
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl bg-secondary/40 p-3 ring-1 ring-border">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold">מקדמה ({expense.depositPercent}%)</span>
                <StatusBadge status={finance.depositStatus} />
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                {formatILS(finance.depositPaid)} מתוך {formatILS(finance.depositAmount)} · תאריך{" "}
                {formatDate(expense.depositDate)}
              </p>
            </div>
            <div className="rounded-2xl bg-secondary/40 p-3 ring-1 ring-border">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold">יתרה</span>
                <StatusBadge status={finance.balanceStatus} />
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                {formatILS(finance.balancePaid)} מתוך {formatILS(finance.balanceAmount)} · תאריך{" "}
                {formatDate(expense.balanceDate)}
              </p>
            </div>
          </div>
        )}

        {!readOnly && !editingDeposit && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              const current = depositDraftFromExpense(expense);
              setDepositDraft(current);
              setDepositBaseline(current);
              setDepositError(null);
              setEditingDeposit(true);
            }}
            className="mt-4 inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1.5 text-sm disabled:opacity-50"
          >
            <Pencil size={15} /> עריכת פרטי מקדמה ויתרה
          </button>
        )}
        {!readOnly && editingDeposit && (
          <div className="mt-4 rounded-2xl border border-border p-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={depositDraft.requiresDeposit}
                  disabled={busy}
                  onChange={(e) => {
                    const requiresDeposit = e.target.checked;
                    if (!requiresDeposit && !checkDate(depositDateInput.current)) return;
                    setDepositDraft((current) => ({ ...current, requiresDeposit }));
                  }}
                />
                נדרשת מקדמה
              </label>
              {depositDraft.requiresDeposit && (
                <>
                  <Field label="אחוז מקדמה">
                    <input
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      value={depositDraft.depositPercent}
                      disabled={busy}
                      onChange={(e) =>
                        setDepositDraft((current) => ({
                          ...current,
                          depositPercent: e.target.value,
                        }))
                      }
                      className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                    />
                  </Field>
                  <Field label="תאריך מקדמה">
                    <input
                      ref={depositDateInput}
                      onInput={clearDateError}
                      type="date"
                      value={depositDraft.depositDate}
                      disabled={busy}
                      onChange={(e) =>
                        setDepositDraft((current) => ({
                          ...current,
                          depositDate: e.target.value,
                        }))
                      }
                      className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                    />
                  </Field>
                </>
              )}
              <Field label="תאריך יתרה">
                <input
                  ref={balanceDateInput}
                  onInput={clearDateError}
                  type="date"
                  value={depositDraft.balanceDate}
                  disabled={busy}
                  onChange={(e) =>
                    setDepositDraft((current) => ({
                      ...current,
                      balanceDate: e.target.value,
                    }))
                  }
                  className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                />
              </Field>
            </div>
            {depositError && (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {depositError}
              </p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void saveDeposit()}
                className="rounded-xl bg-rose px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
              >
                {busy ? "שומרים..." : "שמור פרטי מקדמה"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setEditingDeposit(false);
                  setDepositError(null);
                }}
                className="rounded-xl border border-border px-4 py-2 text-sm disabled:opacity-50"
              >
                ביטול
              </button>
            </div>
          </div>
        )}

        <div className="mt-6">
          <div className="flex items-center justify-between">
            <h4 className="font-semibold text-foreground">היסטוריית תשלומים</h4>
            {!readOnly && (
              <button
                disabled={busy}
                onClick={() => resetPaymentForm(!showForm)}
                className="inline-flex items-center gap-1.5 rounded-full bg-gold/15 px-3 py-1.5 text-sm font-semibold ring-1 ring-gold/40 hover:bg-gold/25"
              >
                <Plus size={15} /> תשלום חדש
              </button>
            )}
          </div>

          {payments.length === 0 && (
            <p className="mt-3 text-sm text-muted-foreground">עדיין לא נרשמו תשלומים.</p>
          )}
          <ul className="mt-3 space-y-2">
            {payments.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-2xl bg-secondary/40 p-3 ring-1 ring-border"
              >
                <div className="min-w-0">
                  <p className="font-semibold tabular-nums text-foreground">
                    {formatILS(p.amount)}
                  </p>
                  {isFuturePayment(p.paymentDate, today) && (
                    <span className="text-xs font-medium text-primary">תשלום עתידי</span>
                  )}
                  <p className="truncate text-xs text-muted-foreground">
                    {p.paymentType} · {p.paymentMethod} · {formatDate(p.paymentDate)}
                    {p.note ? ` · ${p.note}` : ""}
                  </p>
                </div>
                {!readOnly && (
                  <div className="flex shrink-0 gap-1">
                    <button
                      onClick={() => startEdit(p)}
                      disabled={busy}
                      aria-label="ערוך תשלום"
                      className="rounded-full p-2 hover:bg-background disabled:opacity-50"
                    >
                      <Pencil size={15} />
                    </button>
                    <button
                      onClick={() => {
                        void removePayment(p);
                      }}
                      disabled={busy}
                      aria-label="מחק תשלום"
                      className="rounded-full p-2 text-destructive hover:bg-background disabled:opacity-50"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>

          {!readOnly && showForm && (
            <div className="mt-4 grid gap-3 rounded-2xl bg-secondary/30 p-3 ring-1 ring-border sm:grid-cols-2">
              <Field label="סכום">
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={form.amount}
                  disabled={busy}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                  className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                />
              </Field>
              <Field label="תאריך">
                <input
                  type="date"
                  value={form.paymentDate}
                  disabled={busy}
                  onChange={(e) => setForm({ ...form, paymentDate: e.target.value })}
                  className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                />
                {isPaymentDate(form.paymentDate) && isFuturePayment(form.paymentDate, today) && (
                  <span className="mt-1 block text-xs text-muted-foreground" role="status">
                    תשלום עתידי יקטין את היתרה רק בתאריך שבחרתם.
                  </span>
                )}
              </Field>
              <Field label="סוג תשלום">
                <select
                  value={form.paymentType}
                  disabled={busy}
                  onChange={(e) => setForm({ ...form, paymentType: e.target.value })}
                  className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                >
                  {PAYMENT_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="אמצעי תשלום">
                <select
                  value={form.paymentMethod}
                  disabled={busy}
                  onChange={(e) => setForm({ ...form, paymentMethod: e.target.value })}
                  className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                >
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="הערה" className="sm:col-span-2">
                <input
                  type="text"
                  value={form.note}
                  disabled={busy}
                  onChange={(e) => setForm({ ...form, note: e.target.value })}
                  className="w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
                />
              </Field>
              <div className="flex gap-2 sm:col-span-2">
                <button
                  onClick={() => {
                    void submit();
                  }}
                  disabled={busy}
                  className="rounded-full bg-gold/20 px-4 py-2 text-sm font-semibold ring-1 ring-gold/40 hover:bg-gold/30"
                >
                  {busy ? "שומר..." : editing ? "עדכן תשלום" : "שמור תשלום"}
                </button>
                <button
                  disabled={busy}
                  onClick={() => resetPaymentForm()}
                  className="rounded-full px-4 py-2 text-sm font-semibold text-muted-foreground hover:bg-secondary"
                >
                  ביטול
                </button>
              </div>
              {formError && (
                <p role="alert" className="text-sm text-destructive sm:col-span-2">
                  {formError}
                </p>
              )}
            </div>
          )}
          {formError && !showForm && (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {formError}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function MiniCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl bg-secondary/40 p-3 text-center ring-1 ring-border">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-0.5 font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}

function Field({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("block", className)}>
      <span className="mb-1 block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}
