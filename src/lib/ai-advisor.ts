import type { FinancialAmounts, FinancialSnapshot } from "./financial-domain.ts";
import { canStoreAgorot, wholeAgorot } from "./agorot.ts";
import type { ScenarioResult } from "./scenario-domain.ts";
import { HEALTH_AREAS, type HealthArea, type HealthScoreResult } from "./health-score.ts";

/** A bounded request topic. Free-text questions never cross the provider boundary. */
export type AdvisorQuestionIntent =
  | { kind: "budget_review" }
  | { kind: "vendor_review" }
  | { kind: "payment_risks" }
  | { kind: "planning_gaps" }
  | { kind: "saving_target"; targetAmount: number }
  | { kind: "guest_count_impact" }
  | { kind: "break_even_gift" };

type BudgetEvidence = Pick<FinancialAmounts, "planned" | "committed" | "variance">;
type PaymentEvidence = Pick<FinancialAmounts, "committed" | "paid" | "remaining" | "overpaid">;
type VendorEvidence = { linkedVendors: number; linkedCommitted: number; largestCommitment: number };
type GuestImpactEvidence = Pick<
  ScenarioResult,
  "expectedAttendees" | "expectedExpenses" | "expectedGiftIncome" | "expectedProfit"
>;
type SavingScenarioEvidence = Pick<ScenarioResult, "expectedExpenses" | "expectedProfit">;
type BreakEvenEvidence = Pick<ScenarioResult, "breakEvenGift">;

export type AdvisorRequest = {
  version: 3;
  intent: AdvisorQuestionIntent;
  finance: BudgetEvidence | PaymentEvidence | VendorEvidence | null;
  scenario: GuestImpactEvidence | SavingScenarioEvidence | BreakEvenEvidence | null;
  health: {
    score: number | null;
    coveragePercent: number;
    areaScores: Record<HealthArea, number | null>;
  } | null;
};

export const ADVISOR_ACTION_CODES = [
  "REVIEW_BUDGET",
  "CHECK_PAYMENTS",
  "FOLLOW_UP_RSVP",
  "CONFIRM_VENDORS",
  "REVIEW_TASKS",
  "REVIEW_SEATING",
  "REVIEW_DOCUMENTS",
] as const;

export type AdvisorActionCode = (typeof ADVISOR_ACTION_CODES)[number];
export type AdvisorResponse = {
  version: 1;
  summary: string;
  recommendations: { code: AdvisorActionCode; reason: string }[];
};

export type AdvisorResult =
  | { ok: true; response: AdvisorResponse }
  | {
      ok: false;
      error: "unavailable" | "invalid_request" | "invalid_response" | "provider_error";
    };

export type AdvisorProvider = (request: AdvisorRequest) => Promise<unknown>;
export const ADVISOR_QUESTION_MAX_LENGTH = 300;

export const ADVISOR_QUESTIONS = {
  budget_review: "איך כדאי לבחון את התקציב?",
  saving_target: "איך אפשר להוריד את עלות החתונה ב־15,000 ₪?",
  guest_count_impact: "האם כדאי להקטין את רשימת המוזמנים?",
  break_even_gift: "כמה צריכה להיות המעטפה הממוצעת כדי שלא נפסיד?",
  payment_risks: "על מה כדאי לשים לב לפני סגירת תשלומים?",
  vendor_review: "מה מצב ההוצאות לספקים?",
  planning_gaps: "אילו פערים בתכנון כדאי לבדוק?",
} as const satisfies Record<AdvisorQuestionIntent["kind"], string>;

/** Recognize only fixed aggregate questions; unknown text may contain private details. */
export function parseAdvisorQuestionIntent(value: string): AdvisorQuestionIntent | null {
  const question = value.trim();
  switch (question) {
    case ADVISOR_QUESTIONS.budget_review:
      return { kind: "budget_review" };
    case ADVISOR_QUESTIONS.vendor_review:
      return { kind: "vendor_review" };
    case ADVISOR_QUESTIONS.payment_risks:
      return { kind: "payment_risks" };
    case ADVISOR_QUESTIONS.planning_gaps:
      return { kind: "planning_gaps" };
    case ADVISOR_QUESTIONS.guest_count_impact:
      return { kind: "guest_count_impact" };
    case ADVISOR_QUESTIONS.break_even_gift:
      return { kind: "break_even_gift" };
  }
  const savings = /^איך אפשר להוריד את עלות החתונה ב[־-]?\s*([0-9][0-9,]*)\s*₪\?$/u.exec(question);
  if (!savings) return null;
  const rawAmount = savings[1];
  if (!/^(?:[1-9]\d{0,6}|[1-9]\d{0,2}(?:,\d{3}){1,2})$/u.test(rawAmount)) return null;
  const targetAmount = Number(rawAmount.replaceAll(",", ""));
  return targetAmount <= 1_000_000 ? { kind: "saving_target", targetAmount } : null;
}

export function validateLocalAdvisorQuestion(
  value: string,
): "empty" | "too_long" | "unsupported" | null {
  const length = value.trim().length;
  if (!length) return "empty";
  if (length > ADVISOR_QUESTION_MAX_LENGTH) return "too_long";
  return parseAdvisorQuestionIntent(value) ? null : "unsupported";
}

function vendorEvidence(financial: FinancialSnapshot): VendorEvidence {
  let total = 0,
    largest = 0;
  for (const vendor of financial.vendors.values()) {
    const amount = wholeAgorot(vendor.committed);
    if (amount === null || !canStoreAgorot(total + amount))
      throw new RangeError("Invalid vendor commitment");
    total += amount;
    largest = Math.max(largest, amount);
  }
  if (total / 100 > financial.event.committed)
    throw new RangeError("Inconsistent vendor commitments");
  return {
    linkedVendors: financial.vendors.size,
    linkedCommitted: total / 100,
    largestCommitment: largest / 100,
  };
}

/** Select aggregate fields only; never serialize expense/vendor IDs or personal records. */
export function buildAdvisorRequest(input: {
  question: string;
  financial?: FinancialSnapshot | null;
  scenario?: ScenarioResult | null;
  health?: HealthScoreResult | null;
  canViewVendors?: boolean;
}): AdvisorRequest {
  const intent = parseAdvisorQuestionIntent(input.question);
  if (!intent || validateLocalAdvisorQuestion(input.question) !== null) {
    throw new RangeError("Unsupported advisor question");
  }
  const event = input.financial?.event;
  const scenario = input.scenario;
  const health = input.health;
  const needsHealth = intent.kind === "planning_gaps";
  const request: AdvisorRequest = {
    version: 3,
    intent,
    finance:
      (intent.kind === "budget_review" || intent.kind === "saving_target") && event
        ? {
            planned: event.planned,
            committed: event.committed,
            variance: event.variance,
          }
        : intent.kind === "vendor_review" && input.financial && input.canViewVendors === true
          ? vendorEvidence(input.financial)
          : intent.kind === "payment_risks" && event
            ? {
                committed: event.committed,
                paid: event.paid,
                remaining: event.remaining,
                overpaid: event.overpaid,
              }
            : null,
    scenario:
      intent.kind === "guest_count_impact" && scenario
        ? {
            expectedAttendees: scenario.expectedAttendees,
            expectedExpenses: scenario.expectedExpenses,
            expectedGiftIncome: scenario.expectedGiftIncome,
            expectedProfit: scenario.expectedProfit,
          }
        : intent.kind === "saving_target" && scenario
          ? {
              expectedExpenses: scenario.expectedExpenses,
              expectedProfit: scenario.expectedProfit,
            }
          : intent.kind === "break_even_gift" && scenario
            ? { breakEvenGift: scenario.breakEvenGift }
            : null,
    health:
      needsHealth && health
        ? {
            score: health.score,
            coveragePercent: health.coverage.weightedPercent,
            areaScores: Object.fromEntries(
              HEALTH_AREAS.map((name) => [name, health.areas[name]?.score ?? null]),
            ) as Record<HealthArea, number | null>,
          }
        : null,
  };
  if (!validateAdvisorRequest(request)) {
    throw new RangeError("Advisor question requires matching aggregate data");
  }
  return request;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const amount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const nullableAmount = (value: unknown) => value === null || amount(value);
const nonnegativeAmount = (value: unknown): value is number => amount(value) && value >= 0;
const nullableNonnegativeAmount = (value: unknown) => value === null || nonnegativeAmount(value);
const boundedScore = (value: unknown) =>
  value === null || (amount(value) && value >= 0 && value <= 100);

export function validateAdvisorRequest(value: unknown): value is AdvisorRequest {
  if (!record(value) || !exactKeys(value, ["version", "intent", "finance", "scenario", "health"]))
    return false;
  if (value.version !== 3 || (!value.finance && !value.scenario && !value.health)) return false;
  if (!record(value.intent) || typeof value.intent.kind !== "string") return false;
  switch (value.intent.kind) {
    case "budget_review":
    case "vendor_review":
    case "payment_risks":
    case "planning_gaps":
    case "guest_count_impact":
    case "break_even_gift":
      if (!exactKeys(value.intent, ["kind"])) return false;
      break;
    case "saving_target":
      if (
        !exactKeys(value.intent, ["kind", "targetAmount"]) ||
        !Number.isSafeInteger(value.intent.targetAmount) ||
        (value.intent.targetAmount as number) < 1 ||
        (value.intent.targetAmount as number) > 1_000_000
      )
        return false;
      break;
    default:
      return false;
  }
  const needsFinance =
    value.intent.kind === "budget_review" ||
    value.intent.kind === "vendor_review" ||
    value.intent.kind === "payment_risks" ||
    value.intent.kind === "saving_target";
  const needsScenario =
    value.intent.kind === "guest_count_impact" ||
    value.intent.kind === "break_even_gift" ||
    value.intent.kind === "saving_target";
  const needsHealth = value.intent.kind === "planning_gaps";
  if (
    Boolean(value.finance) !== needsFinance ||
    Boolean(value.scenario) !== needsScenario ||
    Boolean(value.health) !== needsHealth
  )
    return false;

  if (value.intent.kind === "vendor_review") {
    const v = value.finance;
    return (
      value.health === null &&
      value.scenario === null &&
      record(v) &&
      exactKeys(v, ["linkedVendors", "linkedCommitted", "largestCommitment"]) &&
      nonnegativeAmount(v.linkedVendors) &&
      Number.isSafeInteger(v.linkedVendors) &&
      v.linkedVendors > 0 &&
      nonnegativeAmount(v.linkedCommitted) &&
      wholeAgorot(v.linkedCommitted) !== null &&
      nonnegativeAmount(v.largestCommitment) &&
      wholeAgorot(v.largestCommitment) !== null &&
      v.largestCommitment <= v.linkedCommitted &&
      (v.linkedVendors === 1
        ? v.largestCommitment === v.linkedCommitted
        : v.linkedCommitted === 0 || v.largestCommitment > 0)
    );
  }
  if (value.finance !== null) {
    if (!record(value.finance) || !nonnegativeAmount(value.finance.committed)) return false;
    if (value.intent.kind === "payment_risks") {
      if (
        !exactKeys(value.finance, ["committed", "paid", "remaining", "overpaid"]) ||
        !nullableNonnegativeAmount(value.finance.paid) ||
        !nullableNonnegativeAmount(value.finance.remaining) ||
        !nullableNonnegativeAmount(value.finance.overpaid)
      )
        return false;
    } else if (
      !exactKeys(value.finance, ["planned", "committed", "variance"]) ||
      !nullableNonnegativeAmount(value.finance.planned) ||
      !nullableAmount(value.finance.variance)
    )
      return false;
  }

  if (value.scenario !== null) {
    if (!record(value.scenario)) return false;
    if (value.intent.kind === "break_even_gift") {
      if (
        !exactKeys(value.scenario, ["breakEvenGift"]) ||
        !nullableNonnegativeAmount(value.scenario.breakEvenGift)
      )
        return false;
    } else if (value.intent.kind === "saving_target") {
      if (
        !exactKeys(value.scenario, ["expectedExpenses", "expectedProfit"]) ||
        !nonnegativeAmount(value.scenario.expectedExpenses) ||
        !amount(value.scenario.expectedProfit)
      )
        return false;
    } else if (
      !exactKeys(value.scenario, [
        "expectedAttendees",
        "expectedExpenses",
        "expectedGiftIncome",
        "expectedProfit",
      ]) ||
      !nonnegativeAmount(value.scenario.expectedAttendees) ||
      !Number.isSafeInteger(value.scenario.expectedAttendees) ||
      !nonnegativeAmount(value.scenario.expectedExpenses) ||
      !nonnegativeAmount(value.scenario.expectedGiftIncome) ||
      !amount(value.scenario.expectedProfit)
    )
      return false;
  }

  const healthValue = value.health;
  if (healthValue !== null) {
    if (
      !record(healthValue) ||
      !exactKeys(healthValue, ["score", "coveragePercent", "areaScores"]) ||
      !boundedScore(healthValue.score) ||
      !amount(healthValue.coveragePercent) ||
      healthValue.coveragePercent < 0 ||
      healthValue.coveragePercent > 100 ||
      !record(healthValue.areaScores) ||
      !exactKeys(healthValue.areaScores, HEALTH_AREAS)
    )
      return false;
    const areaScores = healthValue.areaScores as Record<string, unknown>;
    if (!HEALTH_AREAS.every((name) => boundedScore(areaScores[name]))) return false;
  }
  return true;
}

export function validateAdvisorResponse(value: unknown): value is AdvisorResponse {
  if (!record(value) || !exactKeys(value, ["version", "summary", "recommendations"])) return false;
  if (
    value.version !== 1 ||
    typeof value.summary !== "string" ||
    !value.summary.trim() ||
    value.summary.length > 500 ||
    !Array.isArray(value.recommendations) ||
    value.recommendations.length > 5
  )
    return false;
  return value.recommendations.every(
    (item) =>
      record(item) &&
      exactKeys(item, ["code", "reason"]) &&
      ADVISOR_ACTION_CODES.includes(item.code as AdvisorActionCode) &&
      typeof item.reason === "string" &&
      !!item.reason.trim() &&
      item.reason.length <= 300,
  );
}

/** No provider is configured in the app; a future backend can implement this boundary. */
export async function requestAdvisorAdvice(
  provider: AdvisorProvider | null,
  request: unknown,
): Promise<AdvisorResult> {
  if (!provider) return { ok: false, error: "unavailable" };
  if (!validateAdvisorRequest(request)) return { ok: false, error: "invalid_request" };
  try {
    const response = await provider(request);
    return validateAdvisorResponse(response)
      ? { ok: true, response }
      : { ok: false, error: "invalid_response" };
  } catch {
    return { ok: false, error: "provider_error" };
  }
}
