import { normalizePhone } from "./contact-import.ts";

export type ReceptionGuest = {
  id: string;
  full_name: string;
  phone: string | null;
  arrived: boolean | null;
  arrived_count: number | null;
  group_size: number;
};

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
): { rows: T[]; total: number } {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid reception page size");
  const text = term.trim().toLocaleLowerCase("he-IL");
  const tableNumber = tablesByGuestId ? tableSearchNumber(text) : null;
  const digits = text.replace(/\D/g, "");
  const israeliPrefix = digits.length >= 3 ? israeliSearchPrefix(digits) : null;
  const rows: T[] = [];
  let total = 0;
  for (const guest of guests) {
    const matches =
      tableNumber !== null
        ? (tablesByGuestId?.[guest.id] ?? []).includes(tableNumber)
        : text
          ? guest.full_name.toLocaleLowerCase("he-IL").includes(text) ||
            (digits.length >= 3 &&
              (israeliPrefix
                ? (normalizePhone(guest.phone ?? "") ?? "").startsWith(`+${israeliPrefix}`)
                : (guest.phone ?? "").replace(/\D/g, "").includes(digits)))
          : guest.arrived !== true || (guest.arrived_count ?? guest.group_size) < guest.group_size;
    if (!matches) continue;
    total += 1;
    if (rows.length < limit) rows.push(guest);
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
  const arrived = guests.reduce(
    (sum, guest) =>
      sum +
      (guest.arrived
        ? Math.max(0, Math.min(guest.group_size, guest.arrived_count ?? guest.group_size))
        : 0),
    0,
  );
  const partialGroups = guests.filter(
    (guest) =>
      guest.arrived &&
      (guest.arrived_count ?? guest.group_size) > 0 &&
      (guest.arrived_count ?? guest.group_size) < guest.group_size,
  ).length;
  return { invited, arrived, missing: Math.max(0, invited - arrived), partialGroups };
}
