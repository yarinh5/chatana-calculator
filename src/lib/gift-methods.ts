import { canStoreAgorot, wholeAgorot } from "./agorot.ts";
import {
  formatGiftAmount,
  listRecordedGifts,
  type GiftLedgerEntry,
  type GiftLedgerInput,
} from "./gifts.ts";

export type MethodGift = {
  id: string;
  event_id: string;
  guest_id: string;
  amount: number;
  payment_method: string | null;
};

type MethodBucket = { cents: number; entries: number; groups: Map<string, number> };
type Group = Omit<GiftLedgerInput, "payment_method"> & { event_id: string };

// Both RPC readers order by gift ID. A repeated page or foreign row invalidates the chart.
function collectGiftMethods(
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
    const bucket = methods.get(label) ?? {
      cents: 0,
      entries: 0,
      groups: new Map<string, number>(),
    };
    bucket.cents += cents;
    bucket.entries += 1;
    bucket.groups.set(row.guest_id, (bucket.groups.get(row.guest_id) ?? 0) + cents);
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
  return {
    summary: { total: totalCents / 100, giftedGroups: totals.size, byPaymentMethod },
    methods,
  };
}

export function summarizeGiftMethods(
  eventId: string,
  rows: readonly MethodGift[],
  groups?: readonly Group[],
) {
  return collectGiftMethods(eventId, rows, groups).summary;
}

export type GiftMethodSummary = ReturnType<typeof summarizeGiftMethods>;

export function groupGiftLedger<T extends MethodGift>(
  eventId: string,
  rows: readonly T[],
  groups: readonly Group[],
) {
  const { summary, methods } = collectGiftMethods(eventId, rows, groups);
  // The legacy group column merges Bit and PayBox and loses split payments.
  // Use only verified, positive ledger entries for per-family method labels.
  const breakdown = new Map<string, { label: string; cents: number }[]>();
  for (const [label, bucket] of methods) {
    for (const [guestId, cents] of bucket.groups) {
      if (!canStoreAgorot(cents)) throw new Error("Gift method subtotal cannot be represented");
      const parts = breakdown.get(guestId) ?? [];
      parts.push({ label, cents });
      breakdown.set(guestId, parts);
    }
  }
  const methodByGuest = new Map<string, string>();
  for (const [id, parts] of breakdown) {
    parts.sort((a, b) => b.cents - a.cents || a.label.localeCompare(b.label, "he"));
    methodByGuest.set(
      id,
      parts.length === 1
        ? parts[0].label
        : parts
            .map(({ label, cents }) => `${label} (${formatGiftAmount(cents / 100)})`)
            .join(" · "),
    );
  }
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
  const records = new Map(rows.map((row) => [row.id, row]));
  return {
    summary,
    methodByGuest,
    entries: entries.map((entry) => ({ ...entry, gift: records.get(entry.id)! })),
  };
}

export const checkFilters = {
  "": "כל המתנות",
  pending: "צ׳קים שטרם הופקדו",
  due: "טרם הופקדו ומועד הפירעון הגיע",
  upcoming: "מועד פירעון עתידי",
  undated: "טרם הופקדו וללא מועד פירעון",
  deposited: "צ׳קים שהופקדו",
} as const;

type LedgerGift = MethodGift & {
  member_id: string | null;
  check_due_on: string | null;
  deposit_status: string;
};
type LedgerFilter = {
  search: string;
  side: string;
  method: string;
  check: keyof typeof checkFilters;
};

// A check may have been deposited before its due date. Status and maturity
// are independent filters, not additional amounts to add to the cash balance.
function matchesCheck(gift: LedgerGift, check: LedgerFilter["check"], today: string) {
  if (!check) return true;
  if (gift.payment_method !== "צ'ק") return false;
  const due = gift.check_due_on;
  if (check === "upcoming") return due !== null && due > today;
  if (check === "deposited") return gift.deposit_status === "deposited";
  if (gift.deposit_status !== "pending") return false;
  if (check === "due") return due !== null && due <= today;
  return check === "pending" || (check === "undated" && due === null);
}

/** Filter the reconciled positive ledger before pagination, counting each group once. */
export function selectLedgerEntries<T extends LedgerGift>(
  rows: readonly (GiftLedgerEntry & { gift: T })[],
  memberNames: ReadonlyMap<string, string>,
  today: string,
  { search, side, method, check }: LedgerFilter,
) {
  const term = search.trim().toLocaleLowerCase("he");
  const groups = new Set<string>();
  let cents = 0;
  const entries = rows.filter((entry) => {
    const { gift } = entry;
    if (
      (side && entry.side !== side) ||
      (method && entry.paymentMethod !== method) ||
      !matchesCheck(gift, check, today)
    )
      return false;
    if (
      term &&
      !entry.name.toLocaleLowerCase("he").includes(term) &&
      !(gift.member_id && memberNames.get(gift.member_id)?.toLocaleLowerCase("he").includes(term))
    )
      return false;
    groups.add(gift.guest_id);
    cents += wholeAgorot(entry.amount) ?? NaN;
    return true;
  });
  if (check) {
    entries.sort((a, b) => {
      const left = a.gift.check_due_on;
      const right = b.gift.check_due_on;
      if (!left || !right) return Number(!left) - Number(!right);
      return left.localeCompare(right);
    });
  }
  return { entries, groups: groups.size, total: canStoreAgorot(cents) ? cents / 100 : null };
}
