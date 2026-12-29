import { canStoreAgorot, parseAgorot } from "./agorot.ts";
import { newSecureUuid } from "./secure-uuid.ts";

/** Never coerce an empty input to zero or round a fraction of an agora before validation. */
export function expenseInputPrice(input: string, multiplier = 1) {
  const cents = parseAgorot(input);
  return canStoreAgorot(cents) &&
    Number.isSafeInteger(multiplier) &&
    multiplier >= 0 &&
    canStoreAgorot(cents * multiplier)
    ? cents / 100
    : null;
}

type Item = { name: string; category: string; price: number; meal_price: number | null };
type Receipt = Pick<Item, "name" | "category"> & {
  id: string;
  event_id: string;
  price: number | string | null;
  meal_price: number | string | null;
};

export function expenseAttempt(eventId: string, items: readonly Item[], position: number) {
  return items.map((item, index) => ({
    ...item,
    id: newSecureUuid(),
    event_id: eventId,
    position: position + index,
  }));
}
export type ExpenseAttempt = ReturnType<typeof expenseAttempt>;

function matches(item: Item, row: Omit<Receipt, "event_id" | "id">) {
  return (
    row.name === item.name &&
    row.category === item.category &&
    row.price != null &&
    String(row.price).trim() !== "" &&
    Number(row.price) === item.price &&
    (item.meal_price === null
      ? row.meal_price === null
      : row.meal_price != null &&
        String(row.meal_price).trim() !== "" &&
        Number(row.meal_price) === item.meal_price)
  );
}

export function sameExpenseSelection(batch: ExpenseAttempt, items: readonly Item[]) {
  return batch.length === items.length && batch.every((item, i) => matches(item, items[i]));
}

// PostgREST may return rows in any order. Confirmation requires every original ID,
// the correct workspace, and the submitted values, including the pricing basis.
export function expenseReceipt<T extends Receipt>(batch: ExpenseAttempt, rows: readonly T[]) {
  const wanted = new Set(batch.map((row) => row.id));
  const found = new Map<string, T>();
  for (const row of rows) {
    if (!wanted.has(row.id)) continue;
    if (found.has(row.id)) return { state: "changed" } as const;
    found.set(row.id, row);
  }
  if (!found.size) return { state: "absent" } as const;
  const saved: T[] = [];
  for (const item of batch) {
    const row = found.get(item.id);
    if (!row || row.event_id !== item.event_id || !matches(item, row))
      return { state: "changed" } as const;
    saved.push(row);
  }
  return { state: "saved", rows: saved } as const;
}
