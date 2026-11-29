import { allOverviewRows, type OverviewPage } from "./dashboard-overview.ts";

/** Exact pagination plus a stable unique id order for a complete guest snapshot. */
export async function loadCompleteGuestRows<T extends { id: string }>(
  page: (from: number, to: number) => PromiseLike<OverviewPage<T>>,
  pageSize = 500,
): Promise<T[]> {
  const rows = await allOverviewRows(page, pageSize);
  for (let index = 0; index < rows.length; index += 1) {
    const id = rows[index]?.id;
    if (!id || (index > 0 && id <= rows[index - 1].id)) {
      throw new Error("Guest pages are not in a stable unique id order");
    }
  }
  return rows;
}
