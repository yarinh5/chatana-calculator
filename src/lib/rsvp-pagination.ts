import { allOverviewRows, type OverviewPage } from "./dashboard-overview.ts";

/** An RSVP snapshot is usable only after every ordered guest row has loaded. */
export async function loadCompleteRsvpRows<T extends { guest_id: string }>(
  page: (from: number, to: number) => PromiseLike<OverviewPage<T>>,
  pageSize = 500,
): Promise<T[]> {
  const rows = await allOverviewRows(page, pageSize);
  for (let index = 0; index < rows.length; index += 1) {
    const id = rows[index]?.guest_id;
    if (!id || (index > 0 && id <= rows[index - 1].guest_id)) {
      throw new Error("RSVP pages are not in a stable unique guest order");
    }
  }
  return rows;
}
