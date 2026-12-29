import { canStoreAgorot, wholeAgorot } from "./agorot.ts";
import { listRecordedGifts, type GiftLedgerInput } from "./gifts.ts";

export type MethodGift = {
  id: string;
  event_id: string;
  guest_id: string;
  amount: number;
  payment_method: string | null;
};

type MethodBucket = { cents: number; entries: number; groups: Set<string> };
type Group = Omit<GiftLedgerInput, "payment_method"> & { event_id: string };

// Both RPC readers order by gift ID. A repeated page or foreign row invalidates the chart.
export function summarizeGiftMethods(
  eventId: string,
  rows: readonly MethodGift[],
  groups?: readonly Group[],
) {
  const totals = new Map<string, number>();
  const methods = new Map<string, MethodBucket>();
  let totalCents = 0;
  let previousId = "";
  for (const row of rows) {
    if (
      !eventId ||
      row.event_id !== eventId ||
      typeof row.id !== "string" ||
      row.id <= previousId ||
      typeof row.guest_id !== "string" ||
      !row.guest_id ||
      (row.payment_method !== null && typeof row.payment_method !== "string")
    )
      throw new Error("Invalid gift ledger scope or order");
    previousId = row.id;
    const cents = typeof row.amount === "number" ? wholeAgorot(row.amount) : null;
    if (cents === null || !Number.isSafeInteger(totalCents + cents))
      throw new Error("Invalid recorded gift amount");
    if (cents === 0) continue;
    totalCents += cents;
    totals.set(row.guest_id, (totals.get(row.guest_id) ?? 0) + cents);
    const label = row.payment_method?.trim() || "לא צוין";
    const bucket = methods.get(label) ?? { cents: 0, entries: 0, groups: new Set<string>() };
    bucket.cents += cents;
    bucket.entries += 1;
    bucket.groups.add(row.guest_id);
    methods.set(label, bucket);
  }

  // Guest totals are a projection of the ledger and may have loaded at a different time.
  if (groups) {
    const matched = new Set<string>();
    for (const group of groups) {
      if (group.event_id !== eventId || matched.has(group.id))
        throw new Error("Invalid invitation group");
      const expected = wholeAgorot(Number(group.gift_amount ?? 0));
      if (expected !== (totals.get(group.id) ?? 0)) throw new Error("Gift projection changed");
      if (expected) matched.add(group.id);
    }
    if (matched.size !== totals.size) throw new Error("Incomplete gift projection");
  }
  if (!canStoreAgorot(totalCents)) throw new Error("Gift total cannot be represented");
  const byPaymentMethod = Array.from(methods, ([label, bucket]) => {
    if (!canStoreAgorot(bucket.cents)) throw new Error("Gift subtotal cannot be represented");
    return {
      label,
      total: bucket.cents / 100,
      groups: bucket.groups.size,
      entries: bucket.entries,
    };
  }).sort((a, b) => b.total - a.total || a.label.localeCompare(b.label, "he"));
  return { total: totalCents / 100, giftedGroups: totals.size, byPaymentMethod };
}

export type GiftMethodSummary = ReturnType<typeof summarizeGiftMethods>;

export function groupGiftLedger(
  eventId: string,
  rows: readonly MethodGift[],
  groups: readonly Group[],
) {
  const summary = summarizeGiftMethods(eventId, rows, groups);
  const byId = new Map(groups.map((group) => [group.id, group]));
  const entries = listRecordedGifts(
    rows.map((row) => {
      const guest = byId.get(row.guest_id);
      if (!guest) throw new Error("Unknown invitation group");
      return {
        id: row.id,
        full_name: guest.full_name,
        side: guest.side,
        group_size: guest.group_size,
        gift_amount: row.amount,
        payment_method: row.payment_method,
      };
    }),
  );
  return { summary, entries };
}
