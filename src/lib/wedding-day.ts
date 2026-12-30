import { compactPhoneInput, normalizePhone } from "./contact-import.ts";
import { rsvpMatchesGroup, RSVP_STATUS_LABELS, type RsvpStatus } from "./rsvp.ts";

export function receptionRsvpLabel(
  groupSize: number,
  answer?: { group_size: number; status: RsvpStatus; confirmed_count: number | null },
): string | null {
  if (!answer || !rsvpMatchesGroup(groupSize, answer)) return null;
  const { status, confirmed_count: count } = answer;
  const label = RSVP_STATUS_LABELS[status];
  return status === "confirmed" || status === "partially_confirmed"
    ? `${label} · ${count} מתוך ${groupSize}`
    : label;
}

export type ReceptionGuest = {
  id: string;
  full_name: string;
  phone: string | null;
  arrived: boolean | null;
  arrived_count: number | null;
  group_size: number;
};

export function arrivalCount(guest: ReceptionGuest) {
  return guest.arrived
    ? Math.max(0, Math.min(guest.group_size, guest.arrived_count ?? guest.group_size))
    : 0;
}

type ReceptionAnswer = {
  guest_id: string;
  group_size: number;
  status: RsvpStatus;
  confirmed_count: number | null;
};

/** Count gaps within each invitation. Extra arrivals cannot offset another family's places. */
export function receptionResponses(
  guests: readonly ReceptionGuest[],
  rows: readonly ReceptionAnswer[],
) {
  const byGuest = new Map(rows.map((row) => [row.guest_id, row]));
  const labels = new Map<string, string>();
  const pending = new Map<string, number>();
  let confirmed = 0;
  let remaining = 0;
  let complete = guests.length === rows.length && byGuest.size === rows.length;
  for (const guest of guests) {
    const answer = byGuest.get(guest.id);
    const label = receptionRsvpLabel(guest.group_size, answer);
    if (!guest.id || !label || !answer || labels.has(guest.id)) {
      complete = false;
      continue;
    }
    labels.set(guest.id, label);
    const arrived = guest.arrived_count;
    if (
      arrived !== null &&
      (!Number.isSafeInteger(arrived) ||
        arrived < 0 ||
        arrived > guest.group_size ||
        (!guest.arrived && arrived > 0))
    ) {
      complete = false;
      continue;
    }
    const expected = answer.confirmed_count ?? 0;
    confirmed += expected;
    const gap = expected - arrivalCount(guest);
    if (gap > 0) {
      remaining += gap;
      pending.set(guest.id, gap);
    }
  }
  return { labels, summary: complete ? { confirmed, remaining, pending } : null };
}

function israeliSearchPrefix(digits: string): string | null {
  if (/^0[2-9]\d*$/.test(digits)) return `972${digits.slice(1)}`;
  if (/^972(?:[2-9]\d*)?$/.test(digits)) return digits;
  if (/^00972(?:[2-9]\d*)?$/.test(digits)) return digits.slice(2);
  return null;
}

function tableSearchNumber(term: string): number | null {
  const match = /^(?:שולחן|שולחנות|#)\s*(\d+)$/u.exec(term);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function receptionSearchResult<T extends ReceptionGuest>(
  guests: readonly T[],
  term: string,
  limit = 40,
  tablesByGuestId?: Readonly<Record<string, readonly number[]>>,
  membersByGuestId?: Readonly<Record<string, readonly string[]>>,
  tableNamesByGuestId?: Readonly<Record<string, readonly string[]>>,
  openGuestId?: string | null,
  expectedOnly?: ReadonlyMap<string, number>,
): { rows: T[]; total: number } {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid reception page size");
  const text = term.trim().toLocaleLowerCase("he-IL");
  const tableNumber = tablesByGuestId ? tableSearchNumber(text) : null;
  const tableText = text.replace(/^(שולחן|שולחנות)\s+/u, "");
  const digits = compactPhoneInput(text)?.replace(/^\+/, "") ?? "";
  const israeliPrefix = digits.length >= 3 ? israeliSearchPrefix(digits) : null;
  const rows: T[] = [];
  let total = 0;
  for (const guest of guests) {
    if (expectedOnly && !expectedOnly.has(guest.id) && (text || guest.id !== openGuestId)) continue;
    const matches =
      tableNumber !== null
        ? (tablesByGuestId?.[guest.id] ?? []).includes(tableNumber)
        : text
          ? guest.full_name.toLocaleLowerCase("he-IL").includes(text) ||
            membersByGuestId?.[guest.id]?.some((name) =>
              name.toLocaleLowerCase("he-IL").includes(text),
            ) ||
            tableNamesByGuestId?.[guest.id]?.some((name) =>
              name.toLocaleLowerCase("he-IL").includes(tableText),
            ) ||
            (digits.length >= 3 &&
              (israeliPrefix
                ? (normalizePhone(guest.phone ?? "") ?? "").startsWith(`+${israeliPrefix}`)
                : (guest.phone ?? "").replace(/\D/g, "").includes(digits)))
          : // Finish check-in on the same card. An explicit search still filters every group.
            guest.id === openGuestId ||
            guest.arrived !== true ||
            (guest.arrived_count ?? guest.group_size) < guest.group_size;
    if (!matches) continue;
    total += 1;
    if (rows.length < limit) rows.push(guest);
    // Clearing a search must recover the open card even if it is past the first page.
    else if (!text && limit > 0 && guest.id === openGuestId) rows[limit - 1] = guest;
  }
  return { rows, total };
}

export function receptionSearch<T extends ReceptionGuest>(
  guests: readonly T[],
  term: string,
  limit = 40,
  tablesByGuestId?: Readonly<Record<string, readonly number[]>>,
): T[] {
  return receptionSearchResult(guests, term, limit, tablesByGuestId).rows;
}

export function arrivalPatch(
  count: number,
  groupSize: number,
): { arrived: boolean; arrived_count: number } {
  if (!Number.isSafeInteger(groupSize) || groupSize < 1)
    throw new Error("גודל קבוצת ההזמנה אינו תקין");
  if (!Number.isSafeInteger(count) || count < 0 || count > groupSize) {
    throw new Error(`יש להזין מספר שהגיעו בין 0 ל־${groupSize}`);
  }
  return { arrived: count > 0, arrived_count: count };
}

export function receptionSummary(guests: readonly ReceptionGuest[]) {
  const invited = guests.reduce((sum, guest) => sum + Math.max(0, guest.group_size), 0);
  const arrived = guests.reduce((sum, guest) => sum + arrivalCount(guest), 0);
  const partialGroups = guests.filter(
    (guest) =>
      guest.arrived &&
      (guest.arrived_count ?? guest.group_size) > 0 &&
      (guest.arrived_count ?? guest.group_size) < guest.group_size,
  ).length;
  return { invited, arrived, missing: Math.max(0, invited - arrived), partialGroups };
}
