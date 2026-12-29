import type { FinancialAmounts, FinancialSnapshot } from "./financial-domain.ts";
import { canStoreAgorot, wholeAgorot } from "./agorot.ts";
import type { ScenarioResult } from "./scenario-domain.ts";
import {
  HEALTH_AREAS,
  summarizeAreaScores,
  type HealthArea,
  type HealthScoreResult,
} from "./health-score.ts";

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
const MAX_SAVING_TARGET = 1_000_000;

export const ADVISOR_QUESTIONS = {
  budget_review: "איך כדאי לבחון את התקציב?",
  saving_target: "איך אפשר להוריד את עלות החתונה ב־15,000 ₪?",
  guest_count_impact: "האם כדאי להקטין את רשימת המוזמנים?",
  break_even_gift: "כמה צריכה להיות המעטפה הממוצעת כדי שלא נפסיד?",
  payment_risks: "על מה כדאי לשים לב לפני סגירת תשלומים?",
  vendor_review: "מה מצב ההוצאות לספקים?",
  planning_gaps: "אילו פערים בתכנון כדאי לבדוק?",
} as const satisfies Record<AdvisorQuestionIntent["kind"], string>;

/** Reconstruct the canonical calculator question from a validated intent only. */
export function advisorQuestionForIntent(intent: AdvisorQuestionIntent): string {
  const question = ADVISOR_QUESTIONS[intent.kind];
  return intent.kind === "saving_target"
    ? question.replace(/[0-9][0-9,]*/, String(intent.targetAmount))
    : question;
}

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
  return targetAmount <= MAX_SAVING_TARGET ? { kind: "saving_target", targetAmount } : null;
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
function agorot(value: unknown, signed = false): number | null {
  if (typeof value !== "number" || (!signed && value < 0)) return null;
  const cents = wholeAgorot(Math.abs(value));
  if (cents === null || !canStoreAgorot(cents)) return null;
  return value < 0 ? -cents : cents;
}

function validBudget(value: unknown) {
  if (!record(value) || !exactKeys(value, ["planned", "committed", "variance"])) return false;
  const committed = agorot(value.committed);
  if (committed === null) return false;
  if (value.planned === null) return value.variance === null;
  const planned = agorot(value.planned);
  return planned !== null && agorot(value.variance, true) === planned - committed;
}

function validPayments(value: unknown) {
  if (!record(value) || !exactKeys(value, ["committed", "paid", "remaining", "overpaid"]))
    return false;
  const committed = agorot(value.committed);
  const paid = agorot(value.paid);
  const remaining = agorot(value.remaining);
  const overpaid = agorot(value.overpaid);
  // Outstanding and overpaid amounts belong to separate expenses and may coexist.
  return (
    committed !== null &&
    paid !== null &&
    remaining !== null &&
    overpaid !== null &&
    remaining <= committed &&
    overpaid <= paid &&
    committed - remaining === paid - overpaid
  );
}

function validVendors(value: unknown) {
  if (
    !record(value) ||
    !exactKeys(value, ["linkedVendors", "linkedCommitted", "largestCommitment"])
  )
    return false;
  const count = value.linkedVendors;
  const total = agorot(value.linkedCommitted);
  const largest = agorot(value.largestCommitment);
  return (
    typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count > 0 &&
    total !== null &&
    largest !== null &&
    largest <= total &&
    largest >= Math.ceil(total / count)
  );
}

function validGuestImpact(value: unknown) {
  if (
    !record(value) ||
    !exactKeys(value, [
      "expectedAttendees",
      "expectedExpenses",
      "expectedGiftIncome",
      "expectedProfit",
    ])
  )
    return false;
  const guests = value.expectedAttendees;
  const expenses = agorot(value.expectedExpenses);
  const gifts = agorot(value.expectedGiftIncome);
  return (
    typeof guests === "number" &&
    Number.isSafeInteger(guests) &&
    guests >= 0 &&
    expenses !== null &&
    gifts !== null &&
    (guests === 0 ? gifts === 0 : gifts % guests === 0) &&
    agorot(value.expectedProfit, true) === gifts - expenses
  );
}

function validSavingsScenario(value: unknown) {
  if (!record(value) || !exactKeys(value, ["expectedExpenses", "expectedProfit"])) return false;
  const expenses = agorot(value.expectedExpenses);
  const profit = agorot(value.expectedProfit, true);
  // The scenario may differ from the committed budget. Implied income cannot be negative.
  return expenses !== null && profit !== null && canStoreAgorot(expenses + profit);
}

function validHealth(value: unknown) {
  if (!record(value) || !exactKeys(value, ["score", "coveragePercent", "areaScores"])) return false;
  const areas = value.areaScores;
  if (!record(areas) || !exactKeys(areas, HEALTH_AREAS)) return false;
  for (const area of HEALTH_AREAS) {
    const score = areas[area];
    if (
      score !== null &&
      (typeof score !== "number" || !Number.isInteger(score) || score < 0 || score > 100)
    )
      return false;
  }
  // Without a wedding date only budget, payments and tasks can contribute,
  // which is insufficient for an overall score.
  const expected = summarizeAreaScores((name) => areas[name] as number | null);
  return value.coveragePercent === expected.weightedPercent && value.score === expected.score;
}

export function isAdvisorIntent(intent: unknown): intent is AdvisorQuestionIntent {
  if (
    !record(intent) ||
    typeof intent.kind !== "string" ||
    !Object.hasOwn(ADVISOR_QUESTIONS, intent.kind)
  )
    return false;
  if (intent.kind !== "saving_target") return exactKeys(intent, ["kind"]);
  return (
    exactKeys(intent, ["kind", "targetAmount"]) &&
    typeof intent.targetAmount === "number" &&
    Number.isSafeInteger(intent.targetAmount) &&
    intent.targetAmount >= 1 &&
    intent.targetAmount <= MAX_SAVING_TARGET
  );
}

export function validateAdvisorRequest(value: unknown): value is AdvisorRequest {
  if (!record(value) || !exactKeys(value, ["version", "intent", "finance", "scenario", "health"]))
    return false;
  const { version, intent, finance, scenario, health } = value;
  if (version !== 3 || !isAdvisorIntent(intent)) return false;
  if (intent.kind === "saving_target") {
    return health === null && validBudget(finance) && validSavingsScenario(scenario);
  }
  switch (intent.kind) {
    case "budget_review":
      return scenario === null && health === null && validBudget(finance);
    case "vendor_review":
      return scenario === null && health === null && validVendors(finance);
    case "payment_risks":
      return scenario === null && health === null && validPayments(finance);
    case "planning_gaps":
      return finance === null && scenario === null && validHealth(health);
    case "guest_count_impact":
      return finance === null && health === null && validGuestImpact(scenario);
    case "break_even_gift":
      return (
        finance === null &&
        health === null &&
        record(scenario) &&
        exactKeys(scenario, ["breakEvenGift"]) &&
        agorot(scenario.breakEvenGift) !== null
      );
    default:
      return false;
  }
}

// The calculator renders figures. The provider supplies qualitative Hebrew text only.
function commentary(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    /[א-ת]/u.test(value) &&
    /^[\p{Script=Hebrew} .,!?״׳"“”'’():…–—\n-]+$/u.test(value.replace(/\bRSVP\b/gu, ""))
  );
}

export function validateAdvisorResponse(value: unknown): value is AdvisorResponse {
  if (!record(value) || !exactKeys(value, ["version", "summary", "recommendations"])) return false;
  if (
    value.version !== 1 ||
    !commentary(value.summary, 500) ||
    !Array.isArray(value.recommendations) ||
    value.recommendations.length > 5
  )
    return false;
  return value.recommendations.every(
    (item) =>
      record(item) &&
      exactKeys(item, ["code", "reason"]) &&
      ADVISOR_ACTION_CODES.includes(item.code as AdvisorActionCode) &&
      commentary(item.reason, 300),
  );
}

// Validate the same isolated value the next reader will receive, even when a
// caller changes its draft while the adapter is awaiting a network operation.
function snapshot(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return null;
  }
}

/** The application does not configure a provider. The server supplies one after authorization. */
export async function requestAdvisorAdvice(
  provider: AdvisorProvider | null,
  request: unknown,
): Promise<AdvisorResult> {
  if (!provider) return { ok: false, error: "unavailable" };
  const facts = snapshot(request);
  if (!validateAdvisorRequest(facts)) return { ok: false, error: "invalid_request" };
  try {
    const response = snapshot(await provider(facts));
    return validateAdvisorResponse(response)
      ? { ok: true, response }
      : { ok: false, error: "invalid_response" };
  } catch {
    return { ok: false, error: "provider_error" };
  }
}
