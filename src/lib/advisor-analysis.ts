import { canStoreAgorot, wholeAgorot } from "./agorot.ts";
import { attendanceRatio } from "./attendance-forecast.ts";
import { buildAdvisorRequest, parseAdvisorQuestionIntent } from "./ai-advisor.ts";
import type { PricedExpense } from "./expense-pricing.ts";
import type { FinancialSnapshot } from "./financial-domain.ts";
import type { HealthScoreResult } from "./health-score.ts";
import { compareScenarios, simulateScenario, type ScenarioInput } from "./scenario-domain.ts";

export type AdvisorDashboard = {
  health: HealthScoreResult;
  healthPending: boolean;
  canViewPayments: boolean;
};

export type AdvisorContext = AdvisorDashboard & {
  assumptions: {
    invitedGuests: number;
    attendanceRate: number;
    reserveGuests: number;
    averageGift: number;
  } | null;
  overdueCount: number | null;
};

export type AdvisorSources = AdvisorContext & {
  financial: FinancialSnapshot | null;
  expenses: readonly PricedExpense[];
  canViewVendors: boolean;
  planPending: boolean;
};

function cents(amount: number) {
  const value = wholeAgorot(amount);
  if (value === null) throw new RangeError("Invalid amount");
  return value;
}

function money(value: number) {
  if (!canStoreAgorot(Math.abs(value))) throw new RangeError("Amount outside exact range");
  return value / 100;
}

// Use the calculator's active guest source, including a manual override. Reserve
// seats incur the same variable costs but never contribute gift income.
function projection(
  sources: Pick<AdvisorSources, "expenses">,
  committed: number,
  assumptions: NonNullable<AdvisorContext["assumptions"]>,
) {
  let fixed = 0,
    variable = 0;
  for (const expense of sources.expenses) {
    if (expense.mealPrice == null) fixed += cents(expense.price);
    else variable += cents(expense.mealPrice);
  }
  const input: ScenarioInput = {
    ...assumptions,
    attendanceRate: attendanceRatio(assumptions.attendanceRate),
    mealPrice: money(variable),
    fixedCosts: money(fixed),
    extraCostPerAttendee: 0,
    // Scenario comparison uses the current cost as its reference, never as a saved plan.
    budget: committed,
  };
  const current = simulateScenario(input);
  if (current.expectedExpenses !== committed) throw new RangeError("Expense basis changed");
  return { input, current };
}

function unavailable(reason: string) {
  return { kind: "unavailable" as const, reason };
}

/** Only a planning question requires a health score. Other topics need no health data. */
export function analyzeAdvisorQuestion(
  question: string,
  sources: Omit<AdvisorSources, "health" | "healthPending"> &
    Partial<Pick<AdvisorSources, "health" | "healthPending">>,
  fewerInvitations?: number,
) {
  const intent = parseAdvisorQuestionIntent(question);
  if (!intent) return unavailable("בחרו אחת משאלות התכנון המוצעות.");
  const { financial, health, assumptions, canViewVendors } = sources;
  const kind = intent.kind;
  try {
    if (kind === "planning_gaps") {
      if (!health || sources.healthPending) return unavailable("מדד מצב החתונה מתעדכן כעת.");
      const request = buildAdvisorRequest({ question, health });
      return { kind, request, health } as const;
    }
    if (kind === "payment_risks" && !sources.canViewPayments)
      return unavailable("נתוני התשלומים אינם זמינים בהרשאות ובמסלול הנוכחיים.");
    if (kind === "vendor_review" && !canViewVendors) return unavailable("אין הרשאה לצפייה בספקים.");
    if (sources.planPending) return unavailable("נתוני התקציב מתעדכנים כעת.");
    if (!financial || !assumptions)
      return unavailable("חסרים נתוני תקציב או הגדרות אורחים. בדקו את הנתונים במחשבון ונסו שוב.");
    if (!sources.expenses.length)
      return unavailable("הוסיפו הוצאות למחשבון כדי לחשב את עלות האירוע.");
    if (financial.expenses.size !== sources.expenses.length)
      throw new RangeError("Incomplete budget");
    const { event } = financial;
    const committed = cents(event.committed);
    if (kind === "budget_review") {
      const request = buildAdvisorRequest({ question, financial });
      let aboveTarget = 0,
        overrun = 0,
        withTargets = 0;
      for (const line of financial.expenses.values()) {
        if (line.variance === null) continue;
        withTargets++;
        if (line.variance < 0) {
          aboveTarget++;
          overrun += cents(-line.variance);
        }
      }
      return {
        kind,
        request,
        aboveTarget,
        overrun: money(overrun),
        withTargets,
        expenseCount: financial.expenses.size,
        planned: event.planned,
        committed: event.committed,
        variance: event.variance,
      } as const;
    }
    if (kind === "vendor_review") {
      if (!financial.vendors.size)
        return unavailable("עדיין אין הוצאות שמקושרות לספק. אפשר לשייך ספק בפירוט ההוצאות.");
      const request = buildAdvisorRequest({ question, financial, canViewVendors });
      if (!request.finance || !("linkedVendors" in request.finance))
        throw new RangeError("Missing vendor summary");
      return {
        kind,
        request,
        ...request.finance,
        unlinked: money(committed - cents(request.finance.linkedCommitted)),
      } as const;
    }
    if (kind === "payment_risks") {
      if (
        event.paid === null ||
        event.remaining === null ||
        event.overpaid === null ||
        sources.overdueCount === null
      )
        return unavailable("סיכום התשלומים אינו זמין. בדקו את הטעינה באזור התשלומים.");
      const request = buildAdvisorRequest({ question, financial });
      return {
        kind,
        request,
        paid: event.paid,
        remaining: event.remaining,
        overpaid: event.overpaid,
        overdueCount: sources.overdueCount,
      } as const;
    }

    const { current, input } = projection(sources, event.committed, assumptions);
    if (kind === "break_even_gift") {
      if (current.breakEvenGift === null)
        return unavailable("אין כרגע מגיעים צפויים. בדקו את כמות המוזמנים ואת שיעור ההגעה.");
      const request = buildAdvisorRequest({ question, scenario: current });
      return {
        kind,
        request,
        attendees: current.expectedAttendees,
        reserve: assumptions.reserveGuests,
        cost: current.expectedExpenses,
        breakEvenGift: current.breakEvenGift,
        average: input.averageGift,
      } as const;
    }
    if (kind === "guest_count_impact") {
      if (
        fewerInvitations === undefined ||
        !Number.isSafeInteger(fewerInvitations) ||
        fewerInvitations < 1 ||
        fewerInvitations > input.invitedGuests
      )
        return unavailable("הזינו מספר שלם של מוזמנים לצמצום, עד גודל הרשימה הנוכחית.");
      const alternative = simulateScenario({
        ...input,
        invitedGuests: input.invitedGuests - fewerInvitations,
      });
      const delta = compareScenarios(current, alternative);
      const request = buildAdvisorRequest({ question, scenario: alternative });
      return {
        kind,
        request,
        alternative,
        delta,
        previousAttendees: current.expectedAttendees,
        rate: assumptions.attendanceRate,
        reserve: assumptions.reserveGuests,
      } as const;
    }

    const target = cents(intent.targetAmount);
    if (target > committed) return unavailable("יעד החיסכון גבוה מסך ההוצאות. בחרו סכום קטן יותר.");
    const request = buildAdvisorRequest({ question, financial, scenario: current });
    const seats = current.expectedAttendees + assumptions.reserveGuests;
    // A uniform discount must round up to whole agorot. Reprice the scenario
    // because that discount may save more than the requested total.
    const price = cents(input.mealPrice);
    const discount = seats > 0 ? Math.ceil(target / seats) : null;
    let seatOffer = null;
    if (discount !== null && discount <= price) {
      const mealPrice = money(price - discount);
      const alternative = simulateScenario({ ...input, mealPrice });
      seatOffer = {
        price: mealPrice,
        saving: compareScenarios(current, alternative).potentialSavings,
        cost: alternative.expectedExpenses,
        profit: alternative.expectedProfit,
      };
    }
    const fixedCut = Math.min(target, cents(input.fixedCosts));
    return {
      kind,
      request,
      target: intent.targetAmount,
      costAfter: money(committed - target),
      profitAfter: money(cents(current.expectedGiftIncome) - (committed - target)),
      fixedCut: money(fixedCut),
      variableCut: money(target - fixedCut),
      seats,
      perSeat: seatOffer && discount !== null ? money(discount) : null,
      seatOffer,
    } as const;
  } catch {
    return unavailable("לא ניתן לאמת את החישוב. בדקו שסכומי ההוצאות והגדרות האורחים תקינים.");
  }
}

export type AdvisorAnalysis = ReturnType<typeof analyzeAdvisorQuestion>;
