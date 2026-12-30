import { addSeatingAssignment, type SeatingPlan } from "./seating-domain.ts";
import { isUnansweredRsvp, rsvpMatchesGroup } from "./rsvp.ts";
import type { SeatingRsvpResponse } from "./seating-rsvp.ts";

export type SeatingCandidateMode =
  "all" | "confirmed" | "awaiting" | "unassigned" | "category" | "side";

export type SeatingCandidateGuest = {
  id: string;
  group_size: number;
  group_category: string | null;
  side: string | null;
};

export type SeatingCandidateRsvp = SeatingRsvpResponse;
type CandidateRsvps = readonly SeatingCandidateRsvp[] | ReadonlyMap<string, SeatingCandidateRsvp>;

/** Index once per snapshot. Keep the first answer, as in the single-guest lookup. */
export function indexSeatingRsvps(rows: readonly SeatingCandidateRsvp[]) {
  const byGuest = new Map<string, SeatingCandidateRsvp>();
  for (const row of rows) {
    const id = row.guest_id;
    if (!byGuest.has(id)) byGuest.set(id, row);
  }
  return byGuest;
}

/** A filter changes who may be newly seated, never existing assignments. */
export function remainingSeatingCandidateCount(
  guest: Pick<SeatingCandidateGuest, "id" | "group_size">,
  assignedCount: number,
  mode: SeatingCandidateMode,
  rsvpRows?: CandidateRsvps,
): number {
  if (
    !Number.isSafeInteger(guest.group_size) ||
    guest.group_size < 1 ||
    !Number.isSafeInteger(assignedCount) ||
    assignedCount < 0
  )
    throw new Error("נתוני קבוצת ההזמנה אינם תקינים");
  let limit = guest.group_size;
  if (mode === "confirmed" || mode === "awaiting") {
    if (!rsvpRows) throw new Error("נתוני אישורי ההגעה אינם זמינים לסינון");
    const rsvp =
      "get" in rsvpRows
        ? rsvpRows.get(guest.id)
        : rsvpRows.find((row) => row.guest_id === guest.id);
    if (!rsvp || rsvp.guest_id !== guest.id || !rsvpMatchesGroup(guest.group_size, rsvp)) return 0;
    if (mode === "confirmed") limit = rsvp.confirmed_count ?? 0;
    else if (!isUnansweredRsvp(rsvp.status)) return 0;
  }
  return Math.max(0, limit - assignedCount);
}

export function assertSeatingCandidateCount(
  guest: Pick<SeatingCandidateGuest, "id" | "group_size">,
  assignedCount: number,
  requestedCount: number,
  mode: SeatingCandidateMode,
  rsvpRows?: CandidateRsvps,
): void {
  if (!Number.isSafeInteger(requestedCount) || requestedCount < 1)
    throw new Error("יש להזין מספר מוזמנים חיובי ושלם");
  if (requestedCount > remainingSeatingCandidateCount(guest, assignedCount, mode, rsvpRows))
    throw new Error("מספר המוזמנים לשיבוץ חורג מהמקומות הזמינים במסנן הנוכחי");
}

export function filterSeatingCandidates<T extends SeatingCandidateGuest>(
  guests: readonly T[],
  assignments: readonly { guestId: string; count: number }[],
  mode: SeatingCandidateMode,
  value = "",
  rsvpRows?: readonly SeatingCandidateRsvp[],
): T[] {
  if ((mode === "confirmed" || mode === "awaiting") && !rsvpRows)
    throw new Error("נתוני אישורי ההגעה אינם זמינים לסינון");

  const assigned = new Map<string, number>();
  for (const item of assignments)
    assigned.set(item.guestId, (assigned.get(item.guestId) ?? 0) + item.count);
  const rsvpByGuest = new Map(rsvpRows?.map((row) => [row.guest_id, row]));

  return guests.filter((guest) => {
    if (mode === "all") return true;
    if (mode === "unassigned") return (assigned.get(guest.id) ?? 0) < guest.group_size;
    if (mode === "category") return value !== "" && guest.group_category?.trim() === value;
    if (mode === "side") return value !== "" && guest.side === value;
    const rsvp = rsvpByGuest.get(guest.id);
    if (!rsvp || !rsvpMatchesGroup(guest.group_size, rsvp)) return false;
    if (mode === "confirmed") return (rsvp.confirmed_count ?? 0) > 0;
    if (mode === "awaiting") return isUnansweredRsvp(rsvp.status);
    return false;
  });
}
/** Seat each eligible group's remaining allotment as one local plan transition. */
export function addSeatingCandidateGroups<T extends SeatingCandidateGuest>(
  plan: SeatingPlan,
  guests: readonly T[],
  selectedIds: readonly string[],
  tableId: string,
  mode: SeatingCandidateMode,
  value: string,
  rsvpRows: readonly SeatingCandidateRsvp[] | undefined,
  createId: () => string,
): SeatingPlan {
  if (selectedIds.length === 0) throw new Error("בחרו קבוצות הזמנה לשיבוץ");
  if (new Set(selectedIds).size !== selectedIds.length)
    throw new Error("קבוצת הזמנה נבחרה יותר מפעם אחת");

  const eligible = new Map(
    filterSeatingCandidates(guests, plan.assignments, mode, value, rsvpRows).map((guest) => [
      guest.id,
      guest,
    ]),
  );
  const seatingGuests = guests.map((guest) => ({ id: guest.id, groupSize: guest.group_size }));
  const answers = rsvpRows && indexSeatingRsvps(rsvpRows);
  let next = plan;
  for (const id of selectedIds) {
    const guest = eligible.get(id);
    if (!guest) throw new Error("קבוצת הזמנה כבר אינה זמינה במסנן הנוכחי");
    const assignedCount = next.assignments
      .filter((item) => item.guestId === id)
      .reduce((sum, item) => sum + item.count, 0);
    const count = remainingSeatingCandidateCount(guest, assignedCount, mode, answers);
    assertSeatingCandidateCount(guest, assignedCount, count, mode, answers);
    next = addSeatingAssignment(next, seatingGuests, {
      id: createId(),
      tableId,
      guestId: id,
      memberId: null,
      count,
      seatNumber: null,
    });
  }
  return next;
}
