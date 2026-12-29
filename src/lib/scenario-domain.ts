import { canStoreAgorot, wholeAgorot } from "./agorot.ts";
import { forecastAttendees } from "./attendance-forecast.ts";

/** Scenario inputs are hypothetical; this module never reads or writes event records. */
export type ScenarioInput = {
  invitedGuests: number;
  attendanceRate: number; // 0..1
  actualGuests?: number | null; // when entered, overrides the estimate from attendanceRate
  mealPrice: number;
  reserveGuests?: number; // saved reserve is charged at the variable meal rate
  extraCostPerAttendee: number;
  vendorCosts?: number; // fixed vendor commitments in this hypothetical scenario
  fixedCosts: number;
  averageGift: number;
  budget: number;
};

export type ScenarioResult = {
  expectedAttendees: number;
  expectedExpenses: number;
  expectedGiftIncome: number;
  expectedProfit: number;
  budgetVariance: number;
  breakEvenGift: number | null;
};

/** Minimum attendees needed to cover fixed costs when each attendee contributes a positive margin. */
export function calculateBreakEvenAttendees(
  input: Pick<
    ScenarioInput,
    | "mealPrice"
    | "reserveGuests"
    | "extraCostPerAttendee"
    | "vendorCosts"
    | "fixedCosts"
    | "averageGift"
  >,
): number | null {
  const perAttendeeCost = checkedSum(
    [
      moneyToCents(input.mealPrice, "mealPrice"),
      moneyToCents(input.extraCostPerAttendee, "extraCostPerAttendee"),
    ],
    "per-attendee cost",
  );
  const fixedCosts = checkedSum(
    [
      moneyToCents(input.fixedCosts, "fixedCosts"),
      moneyToCents(input.vendorCosts ?? 0, "vendorCosts"),
      checkedProduct(
        nonnegativeCount(input.reserveGuests ?? 0, "reserveGuests"),
        moneyToCents(input.mealPrice, "mealPrice"),
        "reserve meal cost",
      ),
    ],
    "fixed costs",
  );
  const contribution = checkedSum(
    [moneyToCents(input.averageGift, "averageGift"), -perAttendeeCost],
    "per-attendee contribution",
  );
  if (contribution < 0 || (contribution === 0 && fixedCosts > 0)) return null;
  return fixedCosts === 0 ? 0 : Math.ceil(fixedCosts / contribution);
}

function nonnegative(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${field} must be nonnegative`);
  return value;
}

function nonnegativeCount(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a nonnegative integer`);
  }
  return value;
}

function moneyToCents(value: number, field: string): number {
  return signedMoneyToCents(nonnegative(value, field), field);
}

function signedMoneyToCents(value: number, field: string): number {
  if (!Number.isFinite(value)) throw new RangeError(`${field} must be finite`);
  const cents = wholeAgorot(Math.abs(value));
  if (cents === null) throw new RangeError(`${field} must be an exact amount in agorot`);
  return value < 0 ? -cents : cents;
}

function amountFromAgorot(cents: number) {
  if (!canStoreAgorot(Math.abs(cents))) throw new RangeError("Amount outside exact range");
  return cents / 100;
}

function checkedSum(values: number[], field: string): number {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || !Number.isSafeInteger(total + value)) {
      throw new RangeError(`${field} is too large`);
    }
    total += value;
  }
  return total;
}

function checkedProduct(left: number, right: number, field: string): number {
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) {
    throw new RangeError(`${field} is too large`);
  }
  if (left !== 0 && Math.abs(right) > Number.MAX_SAFE_INTEGER / Math.abs(left)) {
    throw new RangeError(`${field} is too large`);
  }
  return left * right;
}

/** Smallest per-attendee gift in ILS that covers every agora, including reserve costs. */
export function breakEvenGiftFromAgorot(totalAgorot: number, attendees: number): number | null {
  if (
    !Number.isSafeInteger(totalAgorot) ||
    totalAgorot < 0 ||
    !Number.isSafeInteger(attendees) ||
    attendees <= 0
  )
    return null;
  return Math.ceil(totalAgorot / attendees) / 100;
}

export function simulateScenario(input: ScenarioInput): ScenarioResult {
  if (!Number.isSafeInteger(input.invitedGuests) || input.invitedGuests < 0) {
    throw new RangeError("invitedGuests must be a nonnegative integer");
  }
  if (
    !Number.isFinite(input.attendanceRate) ||
    input.attendanceRate < 0 ||
    input.attendanceRate > 1
  ) {
    throw new RangeError("attendanceRate must be between 0 and 1");
  }
  if (
    input.actualGuests != null &&
    (!Number.isSafeInteger(input.actualGuests) || input.actualGuests < 0)
  ) {
    throw new RangeError("actualGuests must be a nonnegative integer");
  }
  const reserveGuests = nonnegativeCount(input.reserveGuests ?? 0, "reserveGuests");
  const expectedAttendees =
    input.actualGuests ?? forecastAttendees(input.invitedGuests, input.attendanceRate);
  if (!Number.isSafeInteger(expectedAttendees))
    throw new RangeError("expectedAttendees is too large");
  const perAttendee = checkedSum(
    [
      moneyToCents(input.mealPrice, "mealPrice"),
      moneyToCents(input.extraCostPerAttendee, "extraCostPerAttendee"),
    ],
    "per-attendee cost",
  );
  const expectedExpensesCents = checkedSum(
    [
      moneyToCents(input.fixedCosts, "fixedCosts"),
      moneyToCents(input.vendorCosts ?? 0, "vendorCosts"),
      checkedProduct(expectedAttendees, perAttendee, "attendee cost"),
      checkedProduct(
        reserveGuests,
        moneyToCents(input.mealPrice, "mealPrice"),
        "reserve meal cost",
      ),
    ],
    "scenario expenses",
  );
  const expectedGiftIncomeCents = checkedProduct(
    expectedAttendees,
    moneyToCents(input.averageGift, "averageGift"),
    "gift income",
  );
  const budgetCents = moneyToCents(input.budget, "budget");
  const profitCents = checkedSum(
    [expectedGiftIncomeCents, -expectedExpensesCents],
    "scenario profit",
  );
  const varianceCents = checkedSum([budgetCents, -expectedExpensesCents], "budget variance");
  return {
    expectedAttendees,
    expectedExpenses: amountFromAgorot(expectedExpensesCents),
    expectedGiftIncome: amountFromAgorot(expectedGiftIncomeCents),
    expectedProfit: amountFromAgorot(profitCents),
    budgetVariance: amountFromAgorot(varianceCents),
    breakEvenGift: breakEvenGiftFromAgorot(expectedExpensesCents, expectedAttendees),
  };
}

export function compareScenarios(current: ScenarioResult, alternative: ScenarioResult) {
  const expenseDifferenceCents = checkedSum(
    [
      moneyToCents(alternative.expectedExpenses, "alternative expenses"),
      -moneyToCents(current.expectedExpenses, "current expenses"),
    ],
    "expense difference",
  );
  const incomeDifferenceCents = checkedSum(
    [
      moneyToCents(alternative.expectedGiftIncome, "alternative income"),
      -moneyToCents(current.expectedGiftIncome, "current income"),
    ],
    "income difference",
  );
  const profitDifferenceCents = checkedSum(
    [
      signedMoneyToCents(alternative.expectedProfit, "alternative profit"),
      -signedMoneyToCents(current.expectedProfit, "current profit"),
    ],
    "profit difference",
  );
  return {
    expenseDifference: amountFromAgorot(expenseDifferenceCents),
    incomeDifference: amountFromAgorot(incomeDifferenceCents),
    profitDifference: amountFromAgorot(profitDifferenceCents),
    potentialSavings: amountFromAgorot(Math.max(0, -expenseDifferenceCents)),
  };
}
