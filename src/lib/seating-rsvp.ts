import { rsvpMatchesGroup, type RsvpStatus } from "./rsvp.ts";
import type { SeatingPlan, SeatingTable } from "./seating-domain.ts";

export type SeatingRsvpGuest = { id: string; groupSize: number };
export type SeatingRsvpAssignment = { guestId: string; count: number };
export type SeatingRsvpResponse = {
  guest_id: string;
  group_size: number;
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

type ConflictTarget = { table: SeatingTable; count: number; assignmentId: string };

/** One jump per family and table, even when several members have numbered seats. */
export function seatingConflictTargets(
  plan: SeatingPlan,
  conflicts: readonly SeatingRsvpConflict[],
) {
  const targets = new Map<string, ConflictTarget[]>();
  if (!conflicts.length) return targets;
  const tables = new Map(plan.tables.map((table) => [table.id, table]));
  const groups = new Map(
    conflicts.map(({ guestId }) => [guestId, new Map<string, ConflictTarget>()]),
  );
  for (const assignment of plan.assignments) {
    const group = groups.get(assignment.guestId);
    const table = tables.get(assignment.tableId);
    if (!group || !table) continue;
    const row = group.get(table.id);
    if (!row) {
      group.set(table.id, { table, count: assignment.count, assignmentId: assignment.id });
    } else {
      row.count += assignment.count;
      if (assignment.count > 1 && assignment.memberId === null && assignment.seatNumber === null)
        row.assignmentId = assignment.id;
    }
  }
  for (const [guestId, group] of groups) {
    targets.set(
      guestId,
      [...group.values()].sort((a, b) => a.table.number - b.table.number),
    );
  }
  return targets;
}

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
    if (!rsvpMatchesGroup(guest.groupSize, response)) {
      result.groupsWithUnknownCount += 1;
      continue;
    }
    const confirmed = response.confirmed_count;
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
