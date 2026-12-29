import { addSeatingAssignment, type SeatingPlan } from "./seating-domain.ts";
import type { SavedSeatingLayout } from "./seating-persistence.ts";

export type ReceptionTarget = {
  layoutId: string;
  version: number;
  guestId: string;
  groupSize: number;
};

export type ReceptionAssignment = ReceptionTarget & { tableId: string; count: number };

export function receptionTableChoices(plan: SeatingPlan) {
  const occupied = new Map<string, number>();
  for (const { tableId, count } of plan.assignments) {
    occupied.set(tableId, (occupied.get(tableId) ?? 0) + count);
  }
  return plan.tables
    .map(({ id, number, name, locked, capacity }) => ({
      id,
      number,
      name,
      locked,
      capacity,
      free: Math.max(0, capacity - (occupied.get(id) ?? 0)),
    }))
    .sort((a, b) => a.number - b.number);
}

// Reception can allocate additional places. Moving named seats stays in the studio.
export function addReceptionPlaces(
  layout: SavedSeatingLayout,
  request: ReceptionAssignment,
  id: string,
): SeatingPlan {
  if (!layout.isActive || layout.id !== request.layoutId || layout.version !== request.version)
    throw new Error("הסקיצה השתנתה בעמדה אחרת");
  return addSeatingAssignment(
    layout.plan,
    [{ id: request.guestId, groupSize: request.groupSize }],
    {
      id,
      guestId: request.guestId,
      tableId: request.tableId,
      count: request.count,
      seatNumber: null,
      memberId: null,
    },
  );
}

// Count alone cannot identify our save if another operator edited the same group.
export function matchesReceptionSave(
  current: SavedSeatingLayout | undefined,
  request: ReceptionAssignment,
  assignmentId: string,
): boolean {
  return (
    !!current?.isActive &&
    current.id === request.layoutId &&
    current.version > request.version &&
    current.plan.assignments.some(
      (row) =>
        row.id === assignmentId &&
        row.tableId === request.tableId &&
        row.guestId === request.guestId &&
        row.count === request.count &&
        row.memberId === null &&
        row.seatNumber === null,
    )
  );
}
