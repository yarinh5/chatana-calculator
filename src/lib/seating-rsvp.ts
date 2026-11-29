import { getConfirmedCountForStatus, type RsvpStatus } from "./rsvp.ts";

export type SeatingRsvpGuest = { id: string; groupSize: number };
export type SeatingRsvpAssignment = { guestId: string; count: number };
export type SeatingRsvpResponse = {
  guest_id: string;
  status: RsvpStatus;
  confirmed_count: number | null;
};

export type SeatingRsvpConflict = {
  guestId: string;
  status: RsvpStatus;
  seated: number;
  confirmed: number;
  excess: number;
};

export type SeatingRsvpReconciliation = {
  confirmedUnseated: number;
  conflicts: SeatingRsvpConflict[];
  groupsWithoutRsvp: number;
  groupsWithUnknownCount: number;
};

/** Reconcile loaded RSVP responses with a local layout without changing assignments. */
export function reconcileSeatingRsvp(
  guests: readonly SeatingRsvpGuest[],
  assignments: readonly SeatingRsvpAssignment[],
  responses: readonly SeatingRsvpResponse[] | null,
): SeatingRsvpReconciliation | null {
  if (responses === null) return null;

  const responsesByGuest = new Map(responses.map((response) => [response.guest_id, response]));
  const seatedByGuest = new Map<string, number>();
  for (const assignment of assignments) {
    seatedByGuest.set(
      assignment.guestId,
      (seatedByGuest.get(assignment.guestId) ?? 0) + assignment.count,
    );
  }

  const result: SeatingRsvpReconciliation = {
    confirmedUnseated: 0,
    conflicts: [],
    groupsWithoutRsvp: 0,
    groupsWithUnknownCount: 0,
  };
  for (const guest of guests) {
    const response = responsesByGuest.get(guest.id);
    if (!response) {
      result.groupsWithoutRsvp += 1;
      continue;
    }
    if (
      !Number.isSafeInteger(guest.groupSize) ||
      guest.groupSize < 1 ||
      (response.status === "partially_confirmed" &&
        (!Number.isSafeInteger(response.confirmed_count) ||
          response.confirmed_count === null ||
          response.confirmed_count < 1 ||
          response.confirmed_count >= guest.groupSize))
    ) {
      result.groupsWithUnknownCount += 1;
      continue;
    }
    const confirmed = getConfirmedCountForStatus(
      response.status,
      guest.groupSize,
      response.confirmed_count,
    );
    if (confirmed === null) continue;

    const seated = seatedByGuest.get(guest.id) ?? 0;
    if (confirmed > seated) result.confirmedUnseated += confirmed - seated;
    if (seated > confirmed) {
      result.conflicts.push({
        guestId: guest.id,
        status: response.status,
        seated,
        confirmed,
        excess: seated - confirmed,
      });
    }
  }
  return result;
}
