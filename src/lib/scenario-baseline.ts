import { canStoreAgorot, wholeAgorot } from "./agorot.ts";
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

export type ScenarioGroup = {
  group_size: number | null;
  arrived?: boolean | null;
  arrived_count?: number | null;
  can_view_attendance?: boolean | null;
};

export type BaselineField = {
  value: number | null;
  source: string;
  reason: string | null;
};

export type ScenarioBaseline = Record<keyof ScenarioInput, BaselineField>;

const known = (value: number, source: string): BaselineField => ({ value, source, reason: null });
const unknown = (reason: string): BaselineField => ({ value: null, source: "לא ידוע", reason });
const validMoney = (value: number) => wholeAgorot(value) !== null;
const sumCents = (values: number[]) => {
  let cents = 0;
  for (const value of values) {
    const amount = wholeAgorot(value);
    if (amount === null) return null;
    cents += amount;
    if (!Number.isSafeInteger(cents)) return null;
  }
  return canStoreAgorot(cents) ? cents : null;
};

/** Maps only saved, authorized sources. A missing source never becomes a default estimate. */
export function buildScenarioBaseline(input: {
  settings: ScenarioSource<ScenarioSettings | null>;
  expenses: ScenarioSource<ScenarioExpense[]>;
  groups: ScenarioSource<ScenarioGroup[]>;
  budget?: ScenarioSource<number | null>;
  attendanceAllowed?: boolean;
  /** An explicit manual selection uses saved settings regardless of group count. */
  preferList?: boolean;
  /** In linked mode, a denied list is distinct from a failed authorized read. */
  allowSettingsWhenGroupsUnavailable?: boolean;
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
  const budget = input.budget;
  const savedBudget =
    budget?.status === "ready" && budget.data !== null && validMoney(budget.data)
      ? known(budget.data, "יעד אירוע שמור")
      : unknown(
          budget?.status === "unavailable"
            ? budget.reason
            : budget?.status === "ready" && budget.data !== null
              ? "יעד האירוע השמור אינו תקין"
              : "לא נשמר יעד תקציב לאירוע",
        );

  const manualInvited =
    savedSettings &&
    Number.isSafeInteger(savedSettings.total_invited) &&
    savedSettings.total_invited >= 0
      ? savedSettings.total_invited
      : null;
  let invitedGuests: BaselineField;
  if (input.preferList === false) {
    invitedGuests =
      manualInvited === null
        ? unknown(settingReason)
        : known(manualInvited, "חישוב ידני · הגדרות אורחים שמורות בתקציב");
  } else if (groups.status === "ready" && groups.data.length > 0) {
    const sizes = groups.data.map((group) => group.group_size);
    const sum = sizes.every((size) => Number.isSafeInteger(size) && Number(size) >= 1)
      ? sizes.reduce<number>((total, size) => total + Number(size), 0)
      : NaN;
    invitedGuests = Number.isSafeInteger(sum)
      ? known(sum, "רשימת מוזמנים שמורה · סכום גדלי קבוצות")
      : unknown("נתוני קבוצות ההזמנה אינם תקינים");
  } else if (
    (groups.status === "ready" || input.allowSettingsWhenGroupsUnavailable === true) &&
    manualInvited !== null
  ) {
    invitedGuests = known(manualInvited, "הגדרות אורחים שמורות בתקציב");
  } else if (groups.status === "ready") {
    invitedGuests = known(0, "רשימת המוזמנים ריקה ואין הגדרת כמות שמורה");
  } else {
    invitedGuests = unknown(groups.reason);
  }

  let actualGuests = unknown("נתוני ההגעה אינם זמינים בהרשאה ובמסלול הנוכחיים");
  if (input.attendanceAllowed) {
    if (groups.status === "unavailable") {
      actualGuests = unknown(groups.reason);
    } else if (groups.data.length === 0) {
      actualGuests = unknown("אין קבוצות הזמנה עם רישום הגעה");
    } else if (groups.data.some((group) => group.can_view_attendance !== true)) {
      actualGuests = unknown("אין הרשאה לצפייה בנתוני הגעה");
    } else if (
      groups.data.some(
        (group) =>
          !Number.isSafeInteger(group.group_size) ||
          group.group_size === null ||
          group.group_size < 1,
      )
    ) {
      actualGuests = unknown("גדלי קבוצות ההזמנה אינם תקינים");
    } else if (groups.data.some((group) => typeof group.arrived !== "boolean")) {
      actualGuests = unknown("לא כל קבוצות ההזמנה סומנו כהגיעו או לא הגיעו");
    } else {
      let arrivedTotal = 0;
      let valid = true;
      for (const group of groups.data) {
        const count = group.arrived_count;
        if (
          (count !== null &&
            count !== undefined &&
            (!Number.isSafeInteger(count) || count < 0 || count > Number(group.group_size))) ||
          (group.arrived === true && count === 0) ||
          (group.arrived === false && count !== null && count !== undefined && count !== 0)
        ) {
          valid = false;
          break;
        }
        arrivedTotal += group.arrived ? (count ?? Number(group.group_size)) : 0;
        if (!Number.isSafeInteger(arrivedTotal)) {
          valid = false;
          break;
        }
      }
      actualGuests = valid
        ? known(arrivedTotal, "רישום הגעה שמור · כל קבוצות ההזמנה סומנו")
        : unknown("נתוני ההגעה אינם עקביים");
    }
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
      mealPrice = known(variable / 100, "סכום עלויות לפי אורח בהוצאות שמורות");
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
        if (linked !== null && canStoreAgorot(fixed - linked)) {
          vendorCosts = known(linked / 100, "הוצאות קבועות המקושרות לספק שמור");
          fixedCosts = known((fixed - linked) / 100, "יתר ההוצאות הקבועות");
        }
      } else {
        vendorCosts = known(0, "אין פירוק ספקים בהרשאה זו; כל ההוצאות הקבועות נכללות בשדה הבא");
        fixedCosts = known(fixed / 100, "כל ההוצאות הקבועות");
      }
    }
  }

  return {
    invitedGuests,
    attendanceRate,
    actualGuests,
    mealPrice,
    reserveGuests,
    extraCostPerAttendee,
    vendorCosts,
    fixedCosts,
    averageGift,
    budget: savedBudget,
  };
}
