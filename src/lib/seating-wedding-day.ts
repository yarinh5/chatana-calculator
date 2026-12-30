import {
  TABLE_SIDES,
  hallCanvasSize,
  seatSideRanges,
  tableDimensions,
  type SeatingHall,
  type SeatingPlan,
  type SeatingTable,
} from "./seating-domain.ts";

/** Keep the locator in frame at an outer wall. A close-up shows the table
 * and nearby landmarks without changing the studio's hall coordinates. */
export function receptionMapFrame(hall: SeatingHall, table: SeatingTable, closeUp: boolean) {
  const room = hallCanvasSize(hall);
  const size = tableDimensions(table);
  const span = Math.max(size.width, size.height);
  const viewWidth = closeUp ? Math.min(room.width, 4 * span) : room.width;
  const viewHeight = closeUp ? Math.min(room.height, 3 * span) : room.height;
  const radius = Math.max(span * 0.78, Math.max(viewWidth, viewHeight) * 0.04);
  const margin = radius + Math.max(8, radius * 0.25);

  function axis(center: number, length: number, extent: number) {
    const start = Math.min(-16, center - margin);
    const end = Math.max(length + 16, center + margin);
    const visible =
      extent === length ? end - start : Math.min(end - start, Math.max(extent, 2 * margin));
    return {
      start: Math.max(start, Math.min(center - visible / 2, end - visible)),
      size: visible,
    };
  }
  const horizontal = axis(table.x, room.width, viewWidth);
  const vertical = axis(table.y, room.height, viewHeight);
  return {
    x: horizontal.start,
    y: vertical.start,
    width: horizontal.size,
    height: vertical.size,
    radius,
    canMagnify: room.width > 4 * span || room.height > 3 * span,
  };
}

/** Describe just this group's numbered seats, relative to the displayed floor plan. */
export function receptionSeatDirections(plan: SeatingPlan, guestId: string, tableId: string) {
  const table = plan.tables.find((t) => t.id === tableId);
  if (!table?.seatsBySide) return [];
  const directions = [
    "למעלה",
    "למעלה מימין",
    "מימין",
    "למטה מימין",
    "למטה",
    "למטה משמאל",
    "משמאל",
    "למעלה משמאל",
  ];
  const ranges = seatSideRanges(table.seatsBySide);
  return plan.assignments
    .flatMap((row) => {
      const seat = row.seatNumber;
      if (row.guestId !== guestId || row.tableId !== tableId || !seat) return [];
      const range = ranges.find((r) => r.first <= seat && r.last >= seat);
      if (!range) return [];
      const angle = (TABLE_SIDES.indexOf(range.side) * 90 + (table.rotation % 360) + 360) % 360;
      return [{ seat, angle, direction: directions[Math.round(angle / 45) % 8] }];
    })
    .sort((a, b) => a.seat - b.seat);
}

// For an open reception map, a family still using the same table is not enough:
// one person may have moved while a sibling remained. Ignore changes to other
// groups and the order in which the server returns the assignments.
export function receptionMapPlaces(
  plan: SeatingPlan,
  guestId: string,
  tableId: string,
  memberVersions: ReadonlyMap<string, string> | null,
) {
  const places: string[] = [];
  for (const row of plan.assignments) {
    if (row.guestId !== guestId || row.tableId !== tableId) continue;
    // Renaming someone does not change the layout version. Keep revisions, never names.
    const version = row.memberId ? memberVersions?.get(row.memberId) : null;
    if (row.memberId && !version) return null;
    places.push(JSON.stringify([row.memberId, version, row.seatNumber, row.count]));
  }
  return JSON.stringify([receptionSeatDirections(plan, guestId, tableId), places.sort()]);
}

export type ReceptionTable = {
  id: string;
  number: number;
  name: string;
  count: number;
  occupied: number;
  capacity: number;
  overCapacity: boolean;
  invalidSeats: boolean;
  hasMembers: boolean;
  places: { count: number; seatNumber: number | null; memberName: string | null }[];
};

function positiveInteger(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

function indexTables(plan: SeatingPlan) {
  const byId = new Map<string, SeatingTable>();
  const usedNumbers = new Set<number>();
  for (const table of plan.tables) {
    if (
      !table.id ||
      byId.has(table.id) ||
      !positiveInteger(table.number) ||
      usedNumbers.has(table.number)
    )
      throw new Error("מספרי השולחנות אינם עקביים");
    byId.set(table.id, table);
    usedNumbers.add(table.number);
  }
  return byId;
}

/** Only share each group's own places. Occupancy and capacity warnings cover the entire table. */
export function receptionTables(
  plan: SeatingPlan,
  guests: readonly { id: string; group_size: number }[],
  members: readonly { id: string; guest_id: string; full_name: string | null }[] | null,
): Record<string, ReceptionTable[]> {
  const remaining = new Map<string, number>();
  for (const guest of guests) {
    if (!guest.id || remaining.has(guest.id) || !positiveInteger(guest.group_size))
      throw new Error("רשימת המוזמנים אינה עקבית");
    remaining.set(guest.id, guest.group_size);
  }
  const identities = new Map(members?.map((member) => [member.id, member]));
  if (
    members &&
    (identities.size !== members.length || members.some((m) => !m.id || !remaining.has(m.guest_id)))
  )
    throw new Error("רשימת המשתתפים אינה עקבית");

  const tables = indexTables(plan);
  for (const table of tables.values()) {
    if (!positiveInteger(table.capacity) || typeof table.name !== "string")
      throw new Error("נתוני השולחנות אינם תקינים");
  }
  type Allocation = Pick<ReceptionTable, "count" | "places" | "hasMembers">;
  const byGuest = new Map<string, Map<string, Allocation>>();
  const occupancy = new Map<
    string,
    { occupied: number; seats: Set<number>; invalidSeats: boolean }
  >();
  const assignedMembers = new Set<string>();
  const assignmentIds = new Set<string>();
  for (const { id, guestId, tableId, count, seatNumber, memberId } of plan.assignments) {
    const table = tables.get(tableId);
    const available = remaining.get(guestId);
    if (!table || available === undefined || !id || assignmentIds.has(id))
      throw new Error("השיבוצים אינם תואמים לשולחנות ולקבוצות ההזמנה");
    assignmentIds.add(id);
    if (
      !positiveInteger(count) ||
      count > available ||
      ((memberId !== null || seatNumber !== null) && count !== 1)
    )
      throw new Error("כמות המשובצים אינה תקינה");
    remaining.set(guestId, available - count);

    let memberName: string | null = null;
    if (memberId !== null) {
      const member = identities.get(memberId);
      if (
        !memberId ||
        assignedMembers.has(memberId) ||
        (members !== null && member?.guest_id !== guestId)
      )
        throw new Error("שיבוץ המשתתף אינו תקין");
      assignedMembers.add(memberId);
      memberName = member?.full_name?.trim() || null;
    }
    const usage = occupancy.get(tableId) ?? {
      occupied: 0,
      seats: new Set<number>(),
      invalidSeats: false,
    };
    if (seatNumber !== null) {
      if (!positiveInteger(seatNumber) || usage.seats.has(seatNumber))
        throw new Error("מספר המושב אינו תקין או כבר תפוס");
      usage.seats.add(seatNumber);
      if (seatNumber > table.capacity) usage.invalidSeats = true;
    }
    usage.occupied += count;
    if (!Number.isSafeInteger(usage.occupied)) throw new Error("תפוסת השולחן אינה תקינה");
    occupancy.set(tableId, usage);

    const group = byGuest.get(guestId) ?? new Map<string, Allocation>();
    const allocation = group.get(tableId) ?? { count: 0, places: [], hasMembers: false };
    allocation.hasMembers ||= memberId !== null;
    allocation.count += count;
    allocation.places.push({ count, seatNumber, memberName });
    group.set(tableId, allocation);
    byGuest.set(guestId, group);
  }

  const result: Record<string, ReceptionTable[]> = Object.create(null);
  for (const [guestId, group] of byGuest) {
    const placements: ReceptionTable[] = [];
    for (const [id, { count, places, hasMembers }] of group) {
      const { number, name, capacity } = tables.get(id)!;
      const { occupied, invalidSeats } = occupancy.get(id)!;
      places.sort((a, b) => (a.seatNumber ?? Infinity) - (b.seatNumber ?? Infinity));
      placements.push({
        id,
        number,
        name,
        count,
        occupied,
        capacity,
        overCapacity: occupied > capacity,
        invalidSeats,
        hasMembers,
        places,
      });
    }
    result[guestId] = placements.sort((a, b) => a.number - b.number);
  }
  return result;
}

export function guestTableNumbers(
  plan: SeatingPlan,
  guestIds: readonly string[],
): Record<string, number[]> {
  const knownGuests = new Set(guestIds);
  if (knownGuests.size !== guestIds.length) throw new Error("רשימת המוזמנים אינה עקבית");
  const tables = indexTables(plan);

  const byGuest = new Map<string, Set<number>>();
  for (const assignment of plan.assignments) {
    const tableNumber = tables.get(assignment.tableId)?.number;
    if (!knownGuests.has(assignment.guestId) || tableNumber === undefined)
      throw new Error("השיבוצים אינם תואמים לרשימת המוזמנים");
    const numbers = byGuest.get(assignment.guestId) ?? new Set<number>();
    numbers.add(tableNumber);
    byGuest.set(assignment.guestId, numbers);
  }

  return Object.fromEntries(
    [...byGuest].map(([guestId, numbers]) => [guestId, [...numbers].sort((a, b) => a - b)]),
  );
}

export function guestTableLabel(numbers: readonly number[]): string {
  if (!numbers.length) return "טרם שובצו לשולחן";
  return numbers.length === 1 ? `שולחן ${numbers[0]}` : `שולחנות ${numbers.join(", ")}`;
}
