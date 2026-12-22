import type { CatalogPrice, PriceCatalog, PricingModel } from "./market-catalog.ts";
import { parseAgorot, canStoreAgorot } from "./agorot.ts";
import { MARKET_ITEMS, type CategoryKey } from "./wedding-data.ts";

type Unit = PricingModel | "item" | "invited";
export const MARKET_UNIT_LABELS: Record<Unit, string> = {
  event: "אירוע",
  guest: "אורח",
  meal: "מנה",
  table: "שולחן",
  hour: "שעה",
  package: "חבילה",
  item: "פריט",
  invited: "מוזמן",
};

export type MarketImportRow = {
  name: string;
  category: CategoryKey;
  unit: Unit;
  published?: CatalogPrice;
  selected: boolean;
  quantity: string;
  price: string;
};

export type MarketExpense = {
  name: string;
  category: CategoryKey;
  price: number;
  meal_price: number | null;
};

export function marketImportRows(
  catalog: PriceCatalog | null,
  expectedAttending: number,
  totalInvited: number,
): MarketImportRow[] {
  function row(
    name: string,
    category: CategoryKey,
    unit: Unit,
    price: number,
    published?: CatalogPrice,
  ): MarketImportRow {
    const quantity =
      unit === "table" ? Math.ceil(expectedAttending / 12) : unit === "invited" ? totalInvited : 1;
    return {
      name,
      category,
      unit,
      published,
      selected: false,
      price: String(price),
      quantity: String(Math.max(1, quantity)),
    };
  }
  if (catalog) {
    return catalog.items.map((item) => {
      if (!item.pricingModel) throw new Error("חסר מודל תמחור לפריט שפורסם.");
      return row(item.name, item.category, item.pricingModel, item.typical, item);
    });
  }
  return MARKET_ITEMS.map(({ name, category, perUnit, price }) =>
    row(name, category, perUnit === "tables" ? "table" : (perUnit ?? "item"), price),
  );
}

export const guestPriced = (unit: Unit) => unit === "guest" || unit === "meal";
export const editableQuantity = (unit: Unit) =>
  !guestPriced(unit) && unit !== "event" && unit !== "item";

/** A single price calculation for the preview and the actual expenses insert. */
export function prepareMarketImport(rows: readonly MarketImportRow[], guestCount: number) {
  let totalCents = 0;
  let error: string | null = null;
  const expenses: MarketExpense[] = [];
  const subtotals = rows.map(({ name, category, selected, price, quantity, unit }) => {
    const dynamic = guestPriced(unit);
    const count = dynamic ? guestCount : editableQuantity(unit) ? Number(quantity) : 1;
    const cents = parseAgorot(price);
    const amount = cents * count;
    if (!Number.isFinite(cents) || !Number.isSafeInteger(count) || count < (dynamic ? 0 : 1)) {
      if (selected)
        error ??= `בדקו את הכמות והמחיר של ${name}. יש להזין כמות שלמה ומחיר תקין עד שתי ספרות אחרי הנקודה.`;
      return null;
    }
    if (
      !canStoreAgorot(cents) ||
      !canStoreAgorot(amount) ||
      (selected && !canStoreAgorot(totalCents + amount))
    ) {
      if (selected) error ??= "הסכום גבוה מדי לחישוב מדויק. בדקו את הכמויות והמחירים.";
      return null;
    }
    if (selected) {
      totalCents += amount;
      expenses.push({
        name: editableQuantity(unit) ? `${name} × ${count}` : name,
        category,
        price: dynamic ? 0 : amount / 100,
        meal_price: dynamic ? cents / 100 : null,
      });
    }
    return amount / 100;
  });
  return {
    subtotals,
    expenses: error ? [] : expenses,
    total: error ? null : totalCents / 100,
    error,
  };
}
