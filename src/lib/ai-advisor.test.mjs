import assert from "node:assert/strict";
import test from "node:test";
import {
  ADVISOR_QUESTIONS,
  advisorQuestionForIntent,
  isAdvisorIntent,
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

test("server intents round-trip through the calculator without free text or extra fields", () => {
  const intents = Object.values(ADVISOR_QUESTIONS).map(parseAdvisorQuestionIntent);
  for (const targetAmount of [1, 1000000]) intents.push({ kind: "saving_target", targetAmount });
  for (const intent of intents) {
    assert.ok(isAdvisorIntent(intent));
    assert.deepEqual(parseAdvisorQuestionIntent(advisorQuestionForIntent(intent)), intent);
    assert.equal(isAdvisorIntent({ ...intent, name: "private" }), false);
  }
  for (const targetAmount of [0, -1, 1000001, "1", 1.1, undefined, NaN])
    assert.equal(isAdvisorIntent({ kind: "saving_target", targetAmount }), false);
  for (const kind of ["constructor", "__proto__", "unknown", null, []])
    assert.equal(isAdvisorIntent({ kind }), false);
});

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

test("a delayed adapter only sees the validated snapshot and cannot mutate an accepted reply", async () => {
  const request = buildAdvisorRequest({ question: budgetQuestion, financial });
  const snapshot = structuredClone(request);
  const response = {
    version: 1,
    summary: "בדקו את הפער מול התקציב.",
    recommendations: [{ code: "REVIEW_BUDGET", reason: "השוו בין הסכומים ששמרתם." }],
  };
  const expected = structuredClone(response);
  let observed;
  const pending = requestAdvisorAdvice(async (facts) => {
    await Promise.resolve();
    observed = structuredClone(facts);
    return response;
  }, request);
  request.finance.guestName = "private guest";
  request.intent.email = "private@example.test";
  const result = await pending;
  response.recommendations[0].reason = "הסכום הוא 1,000 ₪";
  assert.deepEqual(observed, snapshot);
  assert.deepEqual(result, { ok: true, response: expected });
  assert.deepEqual(
    await requestAdvisorAdvice(async () => response, { ...snapshot, callback() {} }),
    { ok: false, error: "invalid_request" },
  );
  assert.deepEqual(
    await requestAdvisorAdvice(async () => ({ ...expected, callback() {} }), snapshot),
    { ok: false, error: "invalid_response" },
  );
});

function evidence(kind, finance = null, scenario = null, health = null) {
  return { version: 3, intent: { kind }, finance, scenario, health };
}

test("only consistent exact financial evidence reaches a provider", async () => {
  const valid = [
    evidence("budget_review", { planned: 0, committed: 0.29, variance: -0.29 }),
    evidence("budget_review", { planned: null, committed: 10, variance: null }),
    // Overpaying one vendor does not erase the balance owed to another one.
    evidence("payment_risks", { committed: 60.42, paid: 20.03, remaining: 50.41, overpaid: 10.02 }),
    evidence("vendor_review", { linkedVendors: 3, linkedCommitted: 0.29, largestCommitment: 0.1 }),
    evidence("vendor_review", { linkedVendors: 1, linkedCommitted: 0, largestCommitment: 0 }),
    evidence("break_even_gift", null, { breakEvenGift: 0 }),
    evidence("guest_count_impact", null, {
      expectedAttendees: 3,
      expectedExpenses: 0.31,
      expectedGiftIncome: 0.3,
      expectedProfit: -0.01,
    }),
  ];
  for (const request of valid) assert.ok(validateAdvisorRequest(request), request.intent.kind);
  const saving = buildAdvisorRequest({
    question: "איך אפשר להוריד את עלות החתונה ב־15,000 ₪?",
    financial,
    scenario,
  });
  const invalid = [
    evidence("budget_review", { planned: 30000, committed: 32000, variance: 5000 }),
    evidence("budget_review", { planned: null, committed: 5, variance: -5 }),
    evidence("budget_review", { planned: 10, committed: 2, variance: null }),
    evidence("budget_review", { planned: 1.001, committed: 1.001, variance: 0 }),
    evidence("payment_risks", { committed: 100, paid: 40, remaining: 10, overpaid: 0 }),
    evidence("payment_risks", { committed: 100, paid: 40, remaining: 110, overpaid: 50 }),
    evidence("payment_risks", { committed: 100, paid: 40, remaining: null, overpaid: 0 }),
    evidence("payment_risks", { committed: 100, paid: null, remaining: null, overpaid: null }),
    evidence("vendor_review", { linkedVendors: 2, linkedCommitted: 1000, largestCommitment: 5 }),
    evidence("break_even_gift", null, { breakEvenGift: 90.009 }),
    evidence("break_even_gift", null, { breakEvenGift: null }),
    evidence("guest_count_impact", null, {
      expectedAttendees: 0,
      expectedExpenses: 1,
      expectedGiftIncome: 2,
      expectedProfit: 1,
    }),
    evidence("guest_count_impact", null, {
      expectedAttendees: 3,
      expectedExpenses: 1,
      expectedGiftIncome: 1,
      expectedProfit: 0,
    }),
    evidence("guest_count_impact", null, {
      expectedAttendees: 100,
      expectedExpenses: 15000,
      expectedGiftIncome: 10000,
      expectedProfit: 5000,
    }),
    { ...saving, scenario: { expectedExpenses: 50, expectedProfit: -50.01 } },
    { ...saving, scenario: { expectedExpenses: 100.001, expectedProfit: 0 } },
  ];
  let calls = 0;
  for (const request of invalid) {
    const result = await requestAdvisorAdvice(async () => {
      calls++;
    }, request);
    assert.equal(result.error, "invalid_request", request.intent.kind);
  }
  assert.equal(calls, 0);
});

test("advisor score and coverage must match the shared health engine for every available subset", () => {
  const inputs = {
    budget: { plannedAmount: 30, projectedAmount: 35 },
    payments: { dueCount: 2, overdueCount: 1 },
    rsvp: { invitedCount: 100, respondedCount: 55 },
    vendors: { requiredCount: 3, confirmedCount: 2 },
    tasks: { openCount: 3, overdueCount: 2 },
    seating: { guestCount: 100, seatedCount: 52 },
    documents: { requiredCount: 1, completeCount: 1 },
  };
  for (const daysUntilWedding of [null, 10]) {
    for (let mask = 0; mask < 128; mask++) {
      const scores = calculateHealthScore({
        daysUntilWedding,
        ...Object.fromEntries(Object.entries(inputs).filter((_, index) => mask & (1 << index))),
      });
      const request = buildAdvisorRequest({
        question: "אילו פערים בתכנון כדאי לבדוק?",
        health: scores,
      });
      const h = request.health;
      assert.ok(validateAdvisorRequest(request));
      for (const patch of [
        { score: h.score === null ? 90 : null },
        { coveragePercent: (h.coveragePercent + 1) % 101 },
        { areaScores: { ...h.areaScores, budget: 92.5 } },
      ])
        assert.equal(validateAdvisorRequest({ ...request, health: { ...h, ...patch } }), false);
    }
  }
});

test("provider commentary stays in Hebrew and cannot inject numerical claims, links or markup", async () => {
  const request = buildAdvisorRequest({ question: budgetQuestion, financial });
  const response = { version: 1, summary: "בדקו את ההתחייבויות שנותרו.", recommendations: [] };
  for (const text of [
    "הרווח הצפוי הוא 5,000 ₪",
    "חסכו ٣ אחוזים",
    "Save money",
    "בחרו <a>קישור</a>",
    "עיינו ב־https://example.test",
    "שלחו אל test@example.test",
    "בדקו\u202e עכשיו",
  ]) {
    for (const value of [
      { ...response, summary: text },
      { ...response, recommendations: [{ code: "REVIEW_BUDGET", reason: text }] },
    ]) {
      assert.deepEqual(await requestAdvisorAdvice(async () => value, request), {
        ok: false,
        error: "invalid_response",
      });
    }
  }
  assert.ok(validateAdvisorResponse(response));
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
