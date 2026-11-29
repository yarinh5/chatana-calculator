import { allOverviewRows, type OverviewPage } from "./dashboard-overview.ts";

/** Finance totals must never be computed from a truncated Data API page. */
export async function loadCompleteFinanceRows<T extends { id: string }>(
  page: (from: number, to: number) => PromiseLike<OverviewPage<T>>,
  pageSize = 500,
): Promise<T[]> {
  const rows = await allOverviewRows(page, pageSize);
  for (let index = 0; index < rows.length; index += 1) {
    const id = rows[index]?.id;
    if (!id || (index > 0 && id <= rows[index - 1].id)) {
      throw new Error("Finance pages are not in a stable unique id order");
    }
  }
  return rows;
}

/** Restore the calculator's position/creation order after stable id pagination. */
export function orderExpenseRows<T extends { id: string; position: number; created_at: string }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort(
    (a, b) =>
      a.position - b.position ||
      a.created_at.localeCompare(b.created_at) ||
      a.id.localeCompare(b.id),
  );
}

export function orderPaymentRows<T extends { id: string; payment_date: string }>(
  rows: readonly T[],
): T[] {
  return [...rows].sort(
    (a, b) => a.payment_date.localeCompare(b.payment_date) || a.id.localeCompare(b.id),
  );
}
