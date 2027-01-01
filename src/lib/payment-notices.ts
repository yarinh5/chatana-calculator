import { computeFinance, type PaymentMovement } from "./payments.ts";
import { buildPaymentTimeline, type PaymentTimelineExpense } from "./payment-timeline.ts";
import { canStoreAgorot } from "./agorot.ts";
import { listPricing, type BudgetRows, type GuestCounts } from "./budget-comparison.ts";
import { committedLineAgorot, savedMealCount } from "./expense-pricing.ts";
import type { Evidence } from "./health-score-evidence.ts";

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
  forecastCount?: number;
};

/** Use the calculator's schedule. Only variable prices depend on the shared guest forecast. */
export function derivePaymentDueItems(
  expenses: readonly ExpensePaymentNoticeSource[],
  payments: readonly PaymentMovement[],
  today: string,
  forecast?: { settings: BudgetRows["settings"]; guestCounts?: Evidence<GuestCounts> },
) {
  const byExpense = new Map<string, PaymentMovement[]>();
  for (const payment of payments) {
    if (!Number.isFinite(payment.amount) || payment.amount < 0) {
      throw new Error("Invalid recorded payment amount");
    }
    const current = byExpense.get(payment.expenseId) ?? [];
    current.push(payment);
    byExpense.set(payment.expenseId, current);
  }
  const obligations: (PaymentTimelineExpense & { requiresDeposit: boolean })[] = [];
  const included = new Map<string, { name: string; forecastCount?: number }>();
  let forecastCount: number | undefined;
  if (expenses.some((expense) => expense.meal_price !== null) && forecast) {
    const pricing = listPricing(forecast.settings, forecast.guestCounts);
    if (pricing.status === "ready") {
      try {
        forecastCount = savedMealCount(pricing.data);
      } catch {
        // A count outside the supported range must not hide fixed-price reminders.
      }
    }
  }
  let excludedVariableCount = 0;
  let invalidExpenseCount = 0;
  for (const expense of expenses) {
    const perGuest = expense.meal_price !== null;
    if (perGuest && forecastCount === undefined) {
      excludedVariableCount += 1;
      continue;
    }
    let amount: number;
    try {
      amount = committedLineAgorot(expense, forecastCount ?? 0);
    } catch {
      invalidExpenseCount += 1;
      continue;
    }
    const depositPercent = Number(expense.deposit_percent);
    if (
      !canStoreAgorot(amount) ||
      !Number.isFinite(depositPercent) ||
      depositPercent < 0 ||
      depositPercent > 100
    ) {
      invalidExpenseCount += 1;
      continue;
    }
    const finance = computeFinance(
      amount / 100,
      byExpense.get(expense.id) ?? [],
      {
        requiresDeposit: expense.requires_deposit,
        depositPercent,
        depositDate: expense.deposit_date,
        balanceDate: expense.balance_date,
      },
      today,
    );
    obligations.push({
      id: expense.id,
      finance,
      requiresDeposit: expense.requires_deposit,
      depositDate: expense.deposit_date,
      balanceDate: expense.balance_date,
    });
    included.set(
      expense.id,
      perGuest ? { name: expense.name, forecastCount } : { name: expense.name },
    );
  }
  const dueItems = buildPaymentTimeline(
    obligations,
    payments.filter((payment) => included.has(payment.expenseId)),
    today,
  ).dueItems;
  const items: PaymentDueItem[] = dueItems.map((item) => ({
    id: item.expenseId,
    ...included.get(item.expenseId)!,
    part: item.part,
    dueDate: item.dueDate,
    dueAmount: item.amount,
  }));
  return { items, obligations, forecastCount, excludedVariableCount, invalidExpenseCount };
}
