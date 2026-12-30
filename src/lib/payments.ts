import { wholeAgorot } from "./agorot.ts";
import { israelToday } from "./dashboard-overview.ts";

export const PAYMENT_TYPES = ["מקדמה", "יתרה", "תשלום אחר"] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number];

export const PAYMENT_METHODS = ["מזומן", "העברה בנקאית", "צ'ק", "אשראי", "ביט", "אחר"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Only whole agorot can be recorded as a payment. */
export function parsePaymentAmount(raw: string): number | null {
  const value = raw.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value)) return null;
  const amount = Number(value);
  return amount > 0 && Number.isSafeInteger(Math.round(amount * 100)) ? amount : null;
}

/** A deposit percentage must be a complete decimal value within the supported range. */
export function parseDepositPercent(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const percent = Number(value);
  return Number.isSafeInteger(percent) && percent >= 0 && percent <= 100 ? percent : null;
}

export type Payment = {
  id: string;
  expenseId: string;
  amount: number;
  paymentDate: string; // YYYY-MM-DD
  paymentType: string;
  paymentMethod: string;
  note: string | null;
};

/** The revision seen when editing or confirming deletion, including database precision. */
export type StoredPayment = Payment & { updatedAt: string };

export function matchesPayment(saved: Payment, requested: Payment): boolean {
  return (
    saved.id === requested.id &&
    saved.expenseId === requested.expenseId &&
    saved.amount === requested.amount &&
    saved.paymentDate === requested.paymentDate &&
    saved.paymentType === requested.paymentType &&
    saved.paymentMethod === requested.paymentMethod &&
    saved.note === requested.note
  );
}

export type PaymentMovement = Omit<Payment, "paymentMethod" | "note">;

export type DepositInfo = {
  requiresDeposit: boolean;
  depositPercent: number;
  depositDate: string | null;
  balanceDate: string | null;
};

export type PaymentStatus = "לא שולם" | "שולם חלקית" | "שולמה מקדמה" | "שולם במלואו" | "באיחור";

export type ExpenseFinance = {
  price: number;
  totalPaid: number;
  remaining: number;
  overpaid: number;
  percentPaid: number;
  depositAmount: number;
  balanceAmount: number;
  depositPaid: number;
  balancePaid: number;
  depositStatus: PaymentStatus;
  balanceStatus: PaymentStatus;
  status: PaymentStatus;
  overdueAmount: number;
  overdueDays: number;
  nextDueDate: string | null;
  nextDueAmount: number;
};

export function todayISO(now = new Date()) {
  return israelToday(now);
}

export function isPaymentDate(value: string): boolean {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Both clearing a date and leaving one segment incomplete produce value="".
export function invalidOptionalDate(input: HTMLInputElement): boolean {
  return input.validity.badInput || (input.value !== "" && !isPaymentDate(input.value));
}

/** The cash ledger includes the entire payment day in Israel. */
export function isFuturePayment(paymentDate: string, today: string): boolean {
  if (!isPaymentDate(paymentDate) || !isPaymentDate(today)) {
    throw new RangeError("Invalid payment or cutoff date");
  }
  return paymentDate > today;
}

export function daysBetween(fromISO: string, toISO: string) {
  const a = new Date(`${fromISO}T00:00:00`).getTime();
  const b = new Date(`${toISO}T00:00:00`).getTime();
  return Math.round((b - a) / 86400000);
}

export function formatDate(iso: string | null) {
  if (!iso) return "—";
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

export function statusTone(status: PaymentStatus) {
  switch (status) {
    case "שולם במלואו":
      return "bg-success/15 text-success ring-success/30";
    case "שולמה מקדמה":
      return "bg-gold/15 text-gold ring-gold/40";
    case "שולם חלקית":
      return "bg-gold/10 text-gold ring-gold/30";
    case "באיחור":
      return "bg-destructive/15 text-destructive ring-destructive/30";
    default:
      return "bg-muted text-muted-foreground ring-border";
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function splitDeposit(total: number, deposit: DepositInfo) {
  if (!deposit.requiresDeposit) return { depositAmount: 0, balanceAmount: round2(total) };
  const percent = Number(deposit.depositPercent) || 0;
  const agorot = wholeAgorot(total);
  if (agorot !== null && Number.isInteger(percent) && percent >= 0 && percent <= 100) {
    // Round half an agora up once, even when the intermediate product exceeds safe integers.
    const depositAgorot = Number((BigInt(agorot) * BigInt(percent) + 50n) / 100n);
    return { depositAmount: depositAgorot / 100, balanceAmount: (agorot - depositAgorot) / 100 };
  }

  // Preserve the previous calculation for legacy prices or percentages outside the input contract.
  const depositAmount = round2((total * percent) / 100);
  return { depositAmount, balanceAmount: round2(Math.max(0, total - depositAmount)) };
}

export function computeFinance(
  price: number,
  payments: readonly PaymentMovement[],
  deposit: DepositInfo,
  today: string = todayISO(),
): ExpenseFinance {
  const total = Math.max(0, Number(price) || 0);
  const recorded = payments.filter((p) => !isFuturePayment(p.paymentDate, today));
  const totalPaid = round2(recorded.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const remaining = round2(Math.max(0, total - totalPaid));
  const overpaid = round2(Math.max(0, totalPaid - total));
  const percentPaid =
    total > 0
      ? remaining === 0
        ? 100
        : Math.min(99, Math.round((totalPaid / total) * 100))
      : totalPaid > 0
        ? 100
        : 0;

  const { depositAmount, balanceAmount } = splitDeposit(total, deposit);

  const sumOf = (type: string) =>
    round2(
      recorded
        .filter((p) => p.paymentType === type)
        .reduce((s, p) => s + (Number(p.amount) || 0), 0),
    );

  const depositPaid = deposit.requiresDeposit ? sumOf("מקדמה") : 0;
  const balancePaid = round2(totalPaid - depositPaid);

  const partStatus = (due: number, paid: number): PaymentStatus => {
    if (due <= 0) return "לא שולם";
    if (paid >= due) return "שולם במלואו";
    if (paid > 0) return "שולם חלקית";
    return "לא שולם";
  };

  const depositStatus = partStatus(depositAmount, depositPaid);
  const balanceStatus = partStatus(balanceAmount, balancePaid);

  // The next due payment is the earliest dated, still-open part of the expense.
  const dueCandidates: { date: string; amount: number }[] = [];
  if (remaining > 0 && deposit.requiresDeposit && deposit.depositDate) {
    dueCandidates.push({
      date: deposit.depositDate,
      amount: round2(Math.max(0, depositAmount - depositPaid)),
    });
  }
  if (remaining > 0 && deposit.balanceDate) {
    dueCandidates.push({
      date: deposit.balanceDate,
      amount: round2(Math.max(0, balanceAmount - balancePaid)),
    });
  }
  const nextDue = dueCandidates
    .filter((candidate) => candidate.amount > 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))[0];
  const nextDueDate = nextDue?.date ?? null;
  // Payment type labels do not increase the total still owed on the expense.
  const nextDueAmount = Math.min(remaining, nextDue?.amount ?? 0);

  let overdueAmount = 0;
  let overdueDays = 0;
  const checkOverdue = (date: string | null, due: number, paid: number) => {
    if (!date || due <= 0) return;
    const missing = round2(Math.max(0, due - paid));
    if (missing <= 0) return;
    const late = daysBetween(date, today);
    if (late > 0) {
      overdueAmount = round2(overdueAmount + missing);
      overdueDays = Math.max(overdueDays, late);
    }
  };
  checkOverdue(deposit.depositDate, depositAmount, depositPaid);
  checkOverdue(deposit.balanceDate, balanceAmount, balancePaid);
  overdueAmount = Math.min(remaining, overdueAmount);

  let status: PaymentStatus;
  if (total > 0 && remaining === 0) status = "שולם במלואו";
  else if (overdueAmount > 0) status = "באיחור";
  else if (deposit.requiresDeposit && depositStatus === "שולם במלואו") status = "שולמה מקדמה";
  else if (totalPaid > 0) status = "שולם חלקית";
  else status = "לא שולם";

  return {
    price: total,
    totalPaid,
    remaining,
    overpaid,
    percentPaid,
    depositAmount,
    balanceAmount,
    depositPaid,
    balancePaid,
    depositStatus,
    balanceStatus,
    status,
    overdueAmount,
    overdueDays,
    nextDueDate,
    nextDueAmount,
  };
}
