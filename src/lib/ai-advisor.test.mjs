import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAdvisorRequest,
  parseAdvisorQuestionIntent,
  requestAdvisorAdvice,
  validateAdvisorRequest,
  validateAdvisorResponse,
  validateLocalAdvisorQuestion,
} from "./ai-advisor.ts";
import { buildFinancialSnapshot } from "./financial-domain.ts";
import { simulateScenario } from "./scenario-domain.ts";
import { calculateHealthScore } from "./health-score.ts";

const financial = buildFinancialSnapshot(
  [
    {
      id: "private-expense-id",
      category: "private-category",
      vendorId: "private-vendor-id",
      plannedCost: 1000,
      committedCost: 900,
      payments: [300],
    },
  ],
  1200,
);
const scenario = simulateScenario({
  invitedGuests: 10,
  attendanceRate: 0.8,
  mealPrice: 100,
  extraCostPerAttendee: 20,
  fixedCosts: 500,
  averageGift: 200,
  budget: 2000,
});
const health = calculateHealthScore({
  daysUntilWedding: 14,
  budget: { plannedAmount: 1200, projectedAmount: 900 },
  payments: { dueCount: 2, overdueCount: 0 },
  rsvp: { invitedCount: 10, respondedCount: 8 },
  vendors: { requiredCount: 2, confirmedCount: 2 },
  tasks: { openCount: 1, overdueCount: 0 },
  seating: { guestCount: 10, seatedCount: 8 },
  documents: { requiredCount: 1, completeCount: 1 },
});
const budgetQuestion = "איך כדאי לבחון את התקציב?";

test("sends only the aggregate evidence needed for the recognized question", () => {
  const request = buildAdvisorRequest({ question: budgetQuestion, financial, scenario, health });
  assert.equal(validateAdvisorRequest(request), true);
  assert.equal(request.version, 3);
  assert.deepEqual(request.intent, { kind: "budget_review" });
  assert.deepEqual(request.finance, {
    planned: financial.event.planned,
    committed: financial.event.committed,
    variance: financial.event.variance,
  });
  assert.equal(request.scenario, null);
  assert.equal(request.health, null);
  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes("private-expense-id"), false);
  assert.equal(serialized.includes("private-vendor-id"), false);
  assert.equal(serialized.includes("private-category"), false);
  assert.equal(serialized.includes(budgetQuestion), false);
  assert.deepEqual(Object.keys(request), ["version", "intent", "finance", "scenario", "health"]);
});

test("request validation rejects extra personal fields and absent evidence", () => {
  const request = buildAdvisorRequest({ question: budgetQuestion, financial });
  assert.equal(validateAdvisorRequest({ ...request, guestName: "דנה" }), false);
  assert.equal(validateAdvisorRequest({ ...request, question: "דנה" }), false);
  assert.equal(
    validateAdvisorRequest({ ...request, intent: { kind: "budget_review", name: "דנה" } }),
    false,
  );
  assert.equal(validateAdvisorRequest({ ...request, intent: { kind: "unknown" } }), false);
  assert.equal(validateAdvisorRequest({ ...request, version: 1 }), false);
  assert.equal(
    validateAdvisorRequest({ ...request, finance: { ...request.finance, email: "a@example.com" } }),
    false,
  );
  assert.equal(
    validateAdvisorRequest({ ...request, finance: { ...request.finance, planned: -1 } }),
    false,
  );
  assert.throws(() => buildAdvisorRequest({ question: budgetQuestion }), /matching aggregate data/);
  assert.equal(validateAdvisorRequest({ ...request, finance: null }), false);
  assert.equal(validateAdvisorRequest({ ...request, scenario }), false);
  assert.equal(validateAdvisorRequest({ ...request, health: { score: health.score } }), false);
});

test("unconfigured provider is unavailable and never called", async () => {
  assert.deepEqual(
    await requestAdvisorAdvice(null, buildAdvisorRequest({ question: budgetQuestion, financial })),
    {
      ok: false,
      error: "unavailable",
    },
  );
  let called = false;
  const invalid = await requestAdvisorAdvice(
    async () => {
      called = true;
      return {};
    },
    { version: 3, intent: { kind: "budget_review" }, finance: null, scenario: null, health: null },
  );
  assert.deepEqual(invalid, { ok: false, error: "invalid_request" });
  assert.equal(called, false);
});

test("response validation accepts a bounded structured result and rejects arbitrary output", async () => {
  const response = {
    version: 1,
    summary: "בדקו את התשלומים הקרובים.",
    recommendations: [{ code: "CHECK_PAYMENTS", reason: "קיימת יתרה לתשלום." }],
  };
  assert.equal(validateAdvisorResponse(response), true);
  const result = await requestAdvisorAdvice(
    async () => response,
    buildAdvisorRequest({ question: budgetQuestion, financial }),
  );
  assert.deepEqual(result, { ok: true, response });
  assert.equal(validateAdvisorResponse({ ...response, rawHtml: "<script>" }), false);
  assert.equal(
    validateAdvisorResponse({
      ...response,
      recommendations: [{ code: "SEND_WHATSAPP", reason: "לא מאושר" }],
    }),
    false,
  );
  assert.deepEqual(
    await requestAdvisorAdvice(
      async () => ({ answer: "טקסט חופשי" }),
      buildAdvisorRequest({ question: budgetQuestion, financial }),
    ),
    {
      ok: false,
      error: "invalid_response",
    },
  );
});

test("provider errors are contained without showing a fabricated answer", async () => {
  const result = await requestAdvisorAdvice(
    async () => {
      throw new Error("provider unavailable");
    },
    buildAdvisorRequest({ question: budgetQuestion, financial }),
  );
  assert.deepEqual(result, { ok: false, error: "provider_error" });
});

test("recognized questions become bounded intents without exposing the original text", () => {
  assert.deepEqual(parseAdvisorQuestionIntent("אילו פערים בתכנון כדאי לבדוק?"), {
    kind: "planning_gaps",
  });
  assert.deepEqual(parseAdvisorQuestionIntent("האם כדאי להקטין את רשימת המוזמנים?"), {
    kind: "guest_count_impact",
  });
  assert.deepEqual(parseAdvisorQuestionIntent("כמה צריכה להיות המעטפה הממוצעת כדי שלא נפסיד?"), {
    kind: "break_even_gift",
  });
  assert.deepEqual(parseAdvisorQuestionIntent("איך אפשר להוריד את עלות החתונה ב־15,000 ₪?"), {
    kind: "saving_target",
    targetAmount: 15000,
  });
  assert.equal(
    validateAdvisorRequest(
      buildAdvisorRequest({
        question: "איך אפשר להוריד את עלות החתונה ב־15,000 ₪?",
        financial,
        scenario,
      }),
    ),
    true,
  );
  const planning = buildAdvisorRequest({
    question: "אילו פערים בתכנון כדאי לבדוק?",
    financial,
    scenario,
    health,
  });
  assert.equal(planning.finance, null);
  assert.equal(planning.scenario, null);
  assert.equal(planning.health.score, health.score);
  const guestImpact = buildAdvisorRequest({
    question: "האם כדאי להקטין את רשימת המוזמנים?",
    financial,
    scenario,
    health,
  });
  assert.equal(guestImpact.finance, null);
  assert.deepEqual(guestImpact.scenario, {
    expectedAttendees: scenario.expectedAttendees,
    expectedExpenses: scenario.expectedExpenses,
    expectedGiftIncome: scenario.expectedGiftIncome,
    expectedProfit: scenario.expectedProfit,
  });
  assert.equal(guestImpact.health, null);
});

test("each question sends only its needed aggregate fields", () => {
  const payment = buildAdvisorRequest({
    question: "על מה כדאי לשים לב לפני סגירת תשלומים?",
    financial,
    scenario,
    health,
  });
  assert.deepEqual(Object.keys(payment.finance).sort(), [
    "committed",
    "overpaid",
    "paid",
    "remaining",
  ]);
  assert.equal(validateAdvisorRequest({ ...payment, finance: financial.event }), false);

  const breakEven = buildAdvisorRequest({
    question: "כמה צריכה להיות המעטפה הממוצעת כדי שלא נפסיד?",
    financial,
    scenario,
    health,
  });
  assert.deepEqual(breakEven.scenario, { breakEvenGift: scenario.breakEvenGift });
  assert.equal(
    validateAdvisorRequest({
      ...breakEven,
      scenario: { ...breakEven.scenario, expectedProfit: 1 },
    }),
    false,
  );

  const saving = buildAdvisorRequest({
    question: "איך אפשר להוריד את עלות החתונה ב־15,000 ₪?",
    financial,
    scenario,
    health,
  });
  assert.deepEqual(saving.scenario, {
    expectedExpenses: scenario.expectedExpenses,
    expectedProfit: scenario.expectedProfit,
  });
  assert.deepEqual(Object.keys(saving.finance).sort(), ["committed", "planned", "variance"]);
});

test("unsupported or identifying drafts are rejected before provider input", async () => {
  assert.equal(validateLocalAdvisorQuestion("   "), "empty");
  assert.equal(validateLocalAdvisorQuestion(budgetQuestion), null);
  assert.equal(validateLocalAdvisorQuestion("מה כדאי לבדוק?"), "unsupported");
  assert.equal(validateLocalAdvisorQuestion(`${budgetQuestion} דנה`), "unsupported");
  assert.equal(validateLocalAdvisorQuestion(`${budgetQuestion} dana@example.com`), "unsupported");
  assert.equal(
    validateLocalAdvisorQuestion("איך אפשר להוריד את עלות החתונה ב־0501234567 ₪?"),
    "unsupported",
  );
  assert.equal(validateLocalAdvisorQuestion("א".repeat(301)), "too_long");
  assert.throws(
    () => buildAdvisorRequest({ question: `${budgetQuestion} דנה`, financial }),
    /Unsupported advisor question/,
  );
  const request = buildAdvisorRequest({ question: budgetQuestion, financial });
  assert.equal(JSON.stringify(request).includes(budgetQuestion), false);
  let called = false;
  const invalid = await requestAdvisorAdvice(
    async () => {
      called = true;
    },
    { ...request, intent: { kind: "saving_target", targetAmount: "דנה" } },
  );
  assert.deepEqual(invalid, { ok: false, error: "invalid_request" });
  assert.equal(called, false);
});
