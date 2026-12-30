import {
  isFuturePayment,
  isPaymentDate,
  todayISO,
  type ExpenseFinance,
  type PaymentMovement,
} from "./payments.ts";
import { wholeAgorot } from "./agorot.ts";

export type PaymentTimelineExpense = {
  id: string;
  finance: ExpenseFinance;
  depositDate: string | null;
  balanceDate: string | null;
};

export type OpenPaymentDue = {
  expenseId: string;
  part: "deposit" | "balance";
  dueDate: string;
  amount: number;
};

type PaymentTimelineEntry = {
  id: string;
  expenseId: string;
  date: string;
  kind: "paid" | "future" | "due";
  type: string;
  amount: number;
};

export type PaymentTimelineMonth = {
  month: string;
  entries: PaymentTimelineEntry[];
  /** Cumulative cash paid at month end, or through today. Future months have no actuals. */
  paidToDate: number | null;
  /** Change in the monthly amount paid, only for two adjacent, completed months. */
  paidChange: number | null;
  future: number;
  futureCount: number;
  paid: number;
  paidCount: number;
  openDue: number;
  openDueCount: number;
};

export type PaymentTimeline = {
  asOf: string;
  months: PaymentTimelineMonth[];
  dueItems: OpenPaymentDue[];
  totalPaid: number;
  totalFuture: number;
  totalRemaining: number;
  totalScheduled: number;
  undatedRemaining: number;
  totalOverpaid: number;
};

/** Sum every scheduled, still-open part due from today through the inclusive horizon. */
export function sumOpenDueWithinDays(
  dueItems: readonly OpenPaymentDue[],
  today: string,
  horizonDays = 30,
): number {
  checkDate(today, "today");
  if (!Number.isSafeInteger(horizonDays) || horizonDays < 0) {
    throw new RangeError("Invalid payment horizon");
  }
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  let total = 0;
  for (const item of dueItems) {
    checkDate(item.dueDate, `due date ${item.expenseId}`);
    const days = (Date.parse(`${item.dueDate}T00:00:00Z`) - todayMs) / 86_400_000;
    if (days >= 0 && days <= horizonDays) {
      total = add(total, cents(item.amount, `due amount ${item.expenseId}`, true));
    }
  }
  return total / 100;
}

function cents(value: number, label: string, exact = false): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${label} must be nonnegative`);
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded)) throw new RangeError(`${label} is too large`);
  if (exact) {
    const amount = wholeAgorot(value);
    if (amount === null) throw new RangeError(`${label} must use whole agorot`);
    return amount;
  }
  return rounded;
}

function add(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new RangeError("Payment timeline total is too large");
  return sum;
}

function checkDate(value: string | null, label: string): void {
  if (value !== null && !isPaymentDate(value)) throw new RangeError(`${label} is not a valid date`);
}

type MonthCents = Omit<PaymentTimelineMonth, "month" | "paidToDate" | "paidChange">;

/** A read-only projection from loaded payments and the calculator's effective expense finance. */
export function buildPaymentTimeline(
  expenses: readonly PaymentTimelineExpense[],
  payments: readonly PaymentMovement[],
  today: string = todayISO(),
): PaymentTimeline {
  checkDate(today, "today");
  const expenseIds = new Set<string>();
  const paymentIds = new Set<string>();
  const paidByExpense = new Map<string, number>();
  const monthCents = new Map<string, MonthCents>();
  const dueItems: OpenPaymentDue[] = [];
  let totalPaid = 0;
  let totalFuture = 0;
  let totalRemaining = 0;
  let totalScheduled = 0;
  let totalOverpaid = 0;

  const month = (key: string): MonthCents => {
    const existing = monthCents.get(key);
    if (existing) return existing;
    const created = {
      entries: [],
      paid: 0,
      paidCount: 0,
      future: 0,
      futureCount: 0,
      openDue: 0,
      openDueCount: 0,
    };
    monthCents.set(key, created);
    return created;
  };

  for (const expense of expenses) {
    if (!expense.id || expenseIds.has(expense.id)) throw new Error("Duplicate or empty expense ID");
    expenseIds.add(expense.id);
    checkDate(expense.depositDate, `deposit date ${expense.id}`);
    checkDate(expense.balanceDate, `balance date ${expense.id}`);
  }

  for (const payment of payments) {
    if (!payment.id || paymentIds.has(payment.id)) throw new Error("Duplicate or empty payment ID");
    paymentIds.add(payment.id);
    if (!expenseIds.has(payment.expenseId)) throw new Error("Payment has no matching expense");
    const future = isFuturePayment(payment.paymentDate, today);
    const paid = cents(payment.amount, `payment ${payment.id}`, true);
    if (paid === 0) throw new RangeError(`payment ${payment.id} must be positive`);
    const bucket = month(payment.paymentDate.slice(0, 7));
    bucket.entries.push({
      id: payment.id,
      expenseId: payment.expenseId,
      date: payment.paymentDate,
      kind: future ? "future" : "paid",
      type: payment.paymentType,
      amount: payment.amount,
    });
    if (future) {
      totalFuture = add(totalFuture, paid);
      bucket.future = add(bucket.future, paid);
      bucket.futureCount += 1;
      continue;
    }
    paidByExpense.set(payment.expenseId, add(paidByExpense.get(payment.expenseId) ?? 0, paid));
    totalPaid = add(totalPaid, paid);
    bucket.paid = add(bucket.paid, paid);
    bucket.paidCount += 1;
  }

  for (const expense of expenses) {
    const { finance } = expense;
    const price = cents(finance.price, `price ${expense.id}`, true);
    const paid = cents(finance.totalPaid, `total paid ${expense.id}`, true);
    const remaining = cents(finance.remaining, `remaining ${expense.id}`, true);
    const overpaid = cents(finance.overpaid, `overpaid ${expense.id}`, true);
    const depositAmount = cents(finance.depositAmount, `deposit ${expense.id}`, true);
    const balanceAmount = cents(finance.balanceAmount, `balance ${expense.id}`, true);
    const depositPaid = cents(finance.depositPaid, `deposit paid ${expense.id}`, true);
    const balancePaid = cents(finance.balancePaid, `balance paid ${expense.id}`, true);
    if (
      paid !== (paidByExpense.get(expense.id) ?? 0) ||
      add(depositAmount, balanceAmount) !== price ||
      add(depositPaid, balancePaid) !== paid ||
      remaining !== Math.max(0, price - paid) ||
      overpaid !== Math.max(0, paid - price)
    ) {
      throw new Error(`Inconsistent finance for expense ${expense.id}`);
    }
    totalRemaining = add(totalRemaining, remaining);
    totalOverpaid = add(totalOverpaid, overpaid);

    const candidates = [
      {
        part: "deposit" as const,
        date: expense.depositDate,
        amount: Math.max(0, depositAmount - depositPaid),
      },
      {
        part: "balance" as const,
        date: expense.balanceDate,
        amount: Math.max(0, balanceAmount - balancePaid),
      },
    ].filter((candidate) => candidate.date !== null && candidate.amount > 0);
    candidates.sort((a, b) => a.date!.localeCompare(b.date!));

    let open = remaining;
    for (const candidate of candidates) {
      const allocated = Math.min(open, candidate.amount);
      if (allocated <= 0) break;
      const dueDate = candidate.date!;
      const bucket = month(dueDate.slice(0, 7));
      bucket.openDue = add(bucket.openDue, allocated);
      bucket.openDueCount += 1;
      bucket.entries.push({
        id: `${expense.id}:${candidate.part}`,
        expenseId: expense.id,
        date: dueDate,
        kind: "due",
        type: candidate.part === "deposit" ? "מקדמה" : "יתרה",
        amount: allocated / 100,
      });
      dueItems.push({
        expenseId: expense.id,
        part: candidate.part,
        dueDate,
        amount: allocated / 100,
      });
      totalScheduled = add(totalScheduled, allocated);
      open -= allocated;
    }
  }

  dueItems.sort(
    (a, b) =>
      a.dueDate.localeCompare(b.dueDate) ||
      a.expenseId.localeCompare(b.expenseId) ||
      a.part.localeCompare(b.part),
  );
  const currentMonth = today.slice(0, 7);
  const months: PaymentTimelineMonth[] = [];
  let cumulativePaid = 0;
  let previous: { index: number; paid: number } | null = null;
  for (const [key, bucket] of [...monthCents].sort(([a], [b]) => a.localeCompare(b))) {
    const [year, monthNumber] = key.split("-").map(Number);
    const index = year * 12 + monthNumber;
    cumulativePaid = add(cumulativePaid, bucket.paid);
    months.push({
      month: key,
      entries: bucket.entries.sort((a, b) => a.date.localeCompare(b.date)),
      paidToDate: key <= currentMonth ? cumulativePaid / 100 : null,
      paidChange:
        key < currentMonth && previous && previous.index === index - 1
          ? (bucket.paid - previous.paid) / 100
          : null,
      paid: bucket.paid / 100,
      paidCount: bucket.paidCount,
      future: bucket.future / 100,
      futureCount: bucket.futureCount,
      openDue: bucket.openDue / 100,
      openDueCount: bucket.openDueCount,
    });
    previous = { index, paid: bucket.paid };
  }
  return {
    asOf: today,
    months,
    dueItems,
    totalPaid: totalPaid / 100,
    totalFuture: totalFuture / 100,
    totalRemaining: totalRemaining / 100,
    totalScheduled: totalScheduled / 100,
    undatedRemaining: (totalRemaining - totalScheduled) / 100,
    totalOverpaid: totalOverpaid / 100,
  };
}
