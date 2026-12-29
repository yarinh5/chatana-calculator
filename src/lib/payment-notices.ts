import { computeFinance, type PaymentMovement } from "./payments.ts";
import { buildPaymentTimeline, type PaymentTimelineExpense } from "./payment-timeline.ts";

export type ExpensePaymentNoticeSource = {
  id: string;
  name: string;
  price: number | string;
  meal_price: number | string | null;
  requires_deposit: boolean;
  deposit_percent: number | string;
  deposit_date: string | null;
  balance_date: string | null;
};

export type PaymentDueItem = {
  id: string;
  name: string;
  part: "deposit" | "balance";
  dueDate: string;
  dueAmount: number;
};

/** Use the calculator's finance contract; per-person prices need guest settings and are excluded. */
export function derivePaymentDueItems(
  expenses: readonly ExpensePaymentNoticeSource[],
  payments: readonly PaymentMovement[],
  today: string,
): { items: PaymentDueItem[]; excludedVariableCount: number; invalidExpenseCount: number } {
  const byExpense = new Map<string, PaymentMovement[]>();
  for (const payment of payments) {
    if (!Number.isFinite(payment.amount) || payment.amount < 0) {
      throw new Error("Invalid recorded payment amount");
    }
    const current = byExpense.get(payment.expenseId) ?? [];
    current.push(payment);
    byExpense.set(payment.expenseId, current);
  }
  const timelineExpenses: PaymentTimelineExpense[] = [];
  const names = new Map<string, string>();
  let excludedVariableCount = 0;
  let invalidExpenseCount = 0;
  for (const expense of expenses) {
    if (expense.meal_price !== null) {
      excludedVariableCount += 1;
      continue;
    }
    const price = Number(expense.price);
    const depositPercent = Number(expense.deposit_percent);
    if (
      !Number.isFinite(price) ||
      price < 0 ||
      !Number.isFinite(depositPercent) ||
      depositPercent < 0 ||
      depositPercent > 100
    ) {
      invalidExpenseCount += 1;
      continue;
    }
    const finance = computeFinance(
      price,
      byExpense.get(expense.id) ?? [],
      {
        requiresDeposit: expense.requires_deposit,
        depositPercent,
        depositDate: expense.deposit_date,
        balanceDate: expense.balance_date,
      },
      today,
    );
    timelineExpenses.push({
      id: expense.id,
      finance,
      depositDate: expense.deposit_date,
      balanceDate: expense.balance_date,
    });
    names.set(expense.id, expense.name);
  }
  const includedIds = new Set(timelineExpenses.map((expense) => expense.id));
  const dueItems = buildPaymentTimeline(
    timelineExpenses,
    payments.filter((payment) => includedIds.has(payment.expenseId)),
    today,
  ).dueItems;
  const items: PaymentDueItem[] = dueItems.map((item) => ({
    id: item.expenseId,
    name: names.get(item.expenseId) ?? "הוצאה",
    part: item.part,
    dueDate: item.dueDate,
    dueAmount: item.amount,
  }));
  return { items, excludedVariableCount, invalidExpenseCount };
}
