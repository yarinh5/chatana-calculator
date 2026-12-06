import type { SeatingPlan } from "./seating-domain.ts";

/** The reception desk needs table numbers only, never the layout's private notes. */
export function guestTableNumbers(
  plan: SeatingPlan,
  guestIds: readonly string[],
): Record<string, number[]> {
  const knownGuests = new Set(guestIds);
  if (knownGuests.size !== guestIds.length) throw new Error("רשימת המוזמנים אינה עקבית");

  const tableNumberById = new Map<string, number>();
  const usedNumbers = new Set<number>();
  for (const table of plan.tables) {
    if (
      tableNumberById.has(table.id) ||
      !Number.isSafeInteger(table.number) ||
      table.number < 1 ||
      usedNumbers.has(table.number)
    )
      throw new Error("מספרי השולחנות אינם עקביים");
    tableNumberById.set(table.id, table.number);
    usedNumbers.add(table.number);
  }

  const byGuest = new Map<string, Set<number>>();
  for (const assignment of plan.assignments) {
    const tableNumber = tableNumberById.get(assignment.tableId);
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
