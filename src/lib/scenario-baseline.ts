import type { ScenarioInput } from "./scenario-domain.ts";

export type ScenarioSource<T> =
  { status: "ready"; data: T } | { status: "unavailable"; reason: string };

export type ScenarioSettings = {
  total_invited: number;
  attendance_rate: number;
  reserve: number;
  avg_envelope_price: number;
};

export type ScenarioExpense = {
  id: string;
  price: number;
  meal_price: number | null;
  /** Undefined when vendor linkage is outside the viewer's capabilities. */
  vendor_id?: string | null;
};

export type ScenarioGroup = { group_size: number | null };

export type BaselineField = {
  value: number | null;
  source: string;
  reason: string | null;
};

export type ScenarioBaseline = Record<keyof ScenarioInput, BaselineField>;

const known = (value: number, source: string): BaselineField => ({ value, source, reason: null });
const unknown = (reason: string): BaselineField => ({ value: null, source: "לא ידוע", reason });
const validMoney = (value: number) =>
  Number.isFinite(value) && value >= 0 && Math.round(value * 100) / 100 === value;
const sumCents = (values: number[]) => {
  let cents = 0;
  for (const value of values) {
    if (!validMoney(value)) return null;
    cents += Math.round(value * 100);
    if (!Number.isSafeInteger(cents)) return null;
  }
  return cents / 100;
};

/** Maps only saved, authorized sources. A missing source never becomes a default estimate. */
export function buildScenarioBaseline(input: {
  settings: ScenarioSource<ScenarioSettings | null>;
  expenses: ScenarioSource<ScenarioExpense[]>;
  groups: ScenarioSource<ScenarioGroup[]>;
}): ScenarioBaseline {
  const { settings, expenses, groups } = input;
  const savedSettings = settings.status === "ready" ? settings.data : null;
  const settingReason =
    settings.status === "unavailable"
      ? settings.reason
      : savedSettings === null
        ? "אין הגדרות אורחים שמורות"
        : "הנתון השמור אינו תקין";
  const expenseReason =
    expenses.status === "unavailable" ? expenses.reason : "נתוני ההוצאות אינם תקינים";

  let invitedGuests: BaselineField;
  if (groups.status === "ready" && groups.data.length > 0) {
    const sizes = groups.data.map((group) => group.group_size);
    const sum = sizes.every((size) => Number.isSafeInteger(size) && Number(size) >= 1)
      ? sizes.reduce<number>((total, size) => total + Number(size), 0)
      : NaN;
    invitedGuests = Number.isSafeInteger(sum)
      ? known(sum, "רשימת מוזמנים שמורה · סכום גדלי קבוצות")
      : unknown("נתוני קבוצות ההזמנה אינם תקינים");
  } else if (
    savedSettings &&
    Number.isSafeInteger(savedSettings.total_invited) &&
    savedSettings.total_invited >= 0
  ) {
    invitedGuests = known(savedSettings.total_invited, "הגדרות אורחים שמורות בתקציב");
  } else if (groups.status === "ready") {
    invitedGuests = known(0, "רשימת המוזמנים ריקה ואין הגדרת כמות שמורה");
  } else {
    invitedGuests = unknown(groups.reason);
  }

  const attendanceRate =
    savedSettings &&
    Number.isFinite(savedSettings.attendance_rate) &&
    savedSettings.attendance_rate >= 0 &&
    savedSettings.attendance_rate <= 100
      ? known(savedSettings.attendance_rate, "שיעור הגעה צפוי בהגדרות האירוע")
      : unknown(settingReason);
  const averageGift =
    savedSettings && validMoney(savedSettings.avg_envelope_price)
      ? known(savedSettings.avg_envelope_price, "ממוצע מעטפה בהגדרות האירוע")
      : unknown(settingReason);

  let mealPrice = unknown(expenseReason);
  const savedReserve = savedSettings?.reserve;
  const reserveValid = Number.isSafeInteger(savedReserve) && Number(savedReserve) >= 0;
  let reserveGuests = reserveValid
    ? known(Number(savedReserve), "שמורת מקומות בהגדרות האירוע")
    : unknown(settingReason);
  let extraCostPerAttendee = unknown(expenseReason);
  let vendorCosts = unknown(expenseReason);
  let fixedCosts = unknown(expenseReason);
  if (expenses.status === "ready") {
    const rows = expenses.data;
    const ids = new Set(rows.map((row) => row.id));
    const variable = sumCents(rows.map((row) => row.meal_price ?? 0));
    const fixed = sumCents(rows.filter((row) => row.meal_price === null).map((row) => row.price));
    if (
      ids.size === rows.length &&
      rows.every((row) => row.id) &&
      variable !== null &&
      fixed !== null
    ) {
      mealPrice = known(variable, "סכום עלויות לפי אורח בהוצאות שמורות");
      extraCostPerAttendee = known(0, "כל העלויות לפי אורח נכללו בשדה הקודם");
      if (variable === 0 && !reserveValid) {
        reserveGuests = known(0, "אין הוצאות לפי אורח, ולכן שמורת מקומות אינה משפיעה על העלות");
      }
      const vendorLinkVisible = rows.every((row) => row.vendor_id !== undefined);
      if (vendorLinkVisible) {
        const linked = sumCents(
          rows
            .filter((row) => row.meal_price === null && row.vendor_id !== null)
            .map((row) => row.price),
        );
        if (linked !== null) {
          vendorCosts = known(linked, "הוצאות קבועות המקושרות לספק שמור");
          fixedCosts = known(fixed - linked, "יתר ההוצאות הקבועות");
        }
      } else {
        vendorCosts = known(0, "אין פירוק ספקים בהרשאה זו; כל ההוצאות הקבועות נכללות בשדה הבא");
        fixedCosts = known(fixed, "כל ההוצאות הקבועות");
      }
    }
  }

  return {
    invitedGuests,
    attendanceRate,
    actualGuests: unknown("אין במסד שדה שמייצג הגעה בפועל; RSVP אינו הגעה בפועל"),
    mealPrice,
    reserveGuests,
    extraCostPerAttendee,
    vendorCosts,
    fixedCosts,
    averageGift,
    budget: unknown("אין במסד מסגרת תקציב כוללת שמורה"),
  };
}
