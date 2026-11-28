import { computeFinance, type Payment } from "./payments.ts";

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
  dueDate: string;
  dueAmount: number;
};

/** Use the calculator's finance contract; per-person prices need guest settings and are excluded. */
export function derivePaymentDueItems(
  expenses: readonly ExpensePaymentNoticeSource[],
  payments: readonly Payment[],
  today: string,
): { items: PaymentDueItem[]; excludedVariableCount: number; invalidExpenseCount: number } {
  const byExpense = new Map<string, Payment[]>();
  for (const payment of payments) {
    if (!Number.isFinite(payment.amount) || payment.amount < 0) {
      throw new Error("Invalid recorded payment amount");
    }
    const current = byExpense.get(payment.expenseId) ?? [];
    current.push(payment);
    byExpense.set(payment.expenseId, current);
  }
  const items: PaymentDueItem[] = [];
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
    if (!finance.nextDueDate || finance.remaining <= 0 || finance.nextDueAmount <= 0) continue;
    items.push({
      id: expense.id,
      name: expense.name,
      dueDate: finance.nextDueDate,
      dueAmount: Math.min(finance.remaining, finance.nextDueAmount),
    });
  }
  return { items, excludedVariableCount, invalidExpenseCount };
}
