import { checkEventRows } from "./dashboard-overview.ts";
import { stableNoticeKey } from "./notice-key.ts";

type Vendor = { id: string; status: string };
type DocumentLink = { vendor_id: string | null; category: string; state: string };
type ScopedRow = { id: string; event_id: string };

export type DocumentRequirementSummary = {
  requiredCount: number;
  completeCount: number;
  missingCount: number;
  noticeKey: string | null;
};

// One ready contract covers its booked vendor, even when several files are linked.
export function vendorContracts<T extends Vendor>(
  vendors: readonly T[],
  documents: readonly DocumentLink[],
) {
  const covered = new Set<string>();
  for (const row of documents) {
    if (row.category === "contract" && row.state === "ready" && row.vendor_id) {
      covered.add(row.vendor_id);
    }
  }
  const booked = vendors.filter((vendor) => vendor.status === "booked");
  const missing = booked.filter((vendor) => !covered.has(vendor.id));
  return { booked, missing };
}

export function summarizeDocumentRequirements(
  eventId: string,
  vendors: readonly (ScopedRow & Vendor)[],
  contracts: readonly (ScopedRow & DocumentLink)[],
): DocumentRequirementSummary {
  checkEventRows(eventId, vendors);
  checkEventRows(eventId, contracts);
  if (
    vendors.some((row) => row.status !== "booked") ||
    contracts.some(
      (row) =>
        row.state !== "ready" ||
        row.category !== "contract" ||
        typeof row.vendor_id !== "string" ||
        !row.vendor_id,
    )
  ) {
    throw new Error("נתוני חוזי הספקים אינם תקינים.");
  }
  const { booked, missing } = vendorContracts(vendors, contracts);
  return {
    requiredCount: booked.length,
    completeCount: booked.length - missing.length,
    missingCount: missing.length,
    noticeKey: stableNoticeKey(missing.map((vendor) => vendor.id)),
  };
}
