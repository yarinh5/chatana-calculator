import type { SeatingGuest, SeatingPlan } from "./seating-domain.ts";

export type SeatingSummary = {
  tableCount: number;
  seatCapacity: number;
  occupiedPlaces: number;
  vacantPlaces: number;
  emptyTableIds: string[];
  assignmentsWithoutTable: number;
  guests: {
    invited: number;
    unseated: number;
    seatShortage: number;
    splitGuestIds: string[];
    assignmentsWithoutGuest: number;
  } | null;
};

/** Guest totals are unknown until the complete authorized guest source is available. */
export function summarizeSeatingPlan(
  plan: SeatingPlan,
  guests: readonly SeatingGuest[] | null,
): SeatingSummary {
  const occupiedByTable = new Map(plan.tables.map((table) => [table.id, 0]));
  const assignedByGuest = new Map<string, number>();
  const tablesByGuest = new Map<string, Set<string>>();
  let assignmentsWithoutTable = 0;
  for (const assignment of plan.assignments) {
    if (!occupiedByTable.has(assignment.tableId)) {
      assignmentsWithoutTable += 1;
      continue;
    }
    occupiedByTable.set(
      assignment.tableId,
      (occupiedByTable.get(assignment.tableId) ?? 0) + assignment.count,
    );
    assignedByGuest.set(
      assignment.guestId,
      (assignedByGuest.get(assignment.guestId) ?? 0) + assignment.count,
    );
    const tables = tablesByGuest.get(assignment.guestId) ?? new Set<string>();
    tables.add(assignment.tableId);
    tablesByGuest.set(assignment.guestId, tables);
  }

  const seatCapacity = plan.tables.reduce((sum, table) => sum + table.capacity, 0);
  const occupiedPlaces = [...occupiedByTable.values()].reduce((sum, count) => sum + count, 0);
  const vacantPlaces = plan.tables.reduce(
    (sum, table) => sum + Math.max(0, table.capacity - (occupiedByTable.get(table.id) ?? 0)),
    0,
  );
  const emptyTableIds = plan.tables
    .filter((table) => (occupiedByTable.get(table.id) ?? 0) === 0)
    .map((table) => table.id);

  if (guests === null) {
    return {
      tableCount: plan.tables.length,
      seatCapacity,
      occupiedPlaces,
      vacantPlaces,
      emptyTableIds,
      assignmentsWithoutTable,
      guests: null,
    };
  }

  const invited = guests.reduce((sum, guest) => sum + guest.groupSize, 0);
  const guestIds = new Set(guests.map((guest) => guest.id));
  const unseated = guests.reduce(
    (sum, guest) => sum + Math.max(0, guest.groupSize - (assignedByGuest.get(guest.id) ?? 0)),
    0,
  );
  return {
    tableCount: plan.tables.length,
    seatCapacity,
    occupiedPlaces,
    vacantPlaces,
    emptyTableIds,
    assignmentsWithoutTable,
    guests: {
      invited,
      unseated,
      seatShortage: Math.max(0, invited - seatCapacity),
      splitGuestIds: guests
        .filter((guest) => (tablesByGuest.get(guest.id)?.size ?? 0) > 1)
        .map((guest) => guest.id),
      assignmentsWithoutGuest: plan.assignments.filter(
        (assignment) => !guestIds.has(assignment.guestId),
      ).length,
    },
  };
}
