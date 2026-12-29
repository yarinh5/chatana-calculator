import type { AdvisorScope } from "./advisor-scope.ts";
import type { Database } from "../../../src/integrations/supabase/types.ts";
import { analyzeAdvisorQuestion } from "../../../src/lib/advisor-analysis.ts";
import { wholeAgorot } from "../../../src/lib/agorot.ts";
import {
  advisorQuestionForIntent,
  buildAdvisorRequest,
  type AdvisorQuestionIntent,
  type AdvisorRequest,
} from "../../../src/lib/ai-advisor.ts";
import { attendanceRatio, forecastAttendees } from "../../../src/lib/attendance-forecast.ts";
import { summarizeInvitationGroups } from "../../../src/lib/dashboard-overview.ts";
import { estimateCommittedAgorot } from "../../../src/lib/expense-pricing.ts";
import { loadCompleteFinanceRows } from "../../../src/lib/finance-pagination.ts";
import { buildPlanPreviewSnapshot } from "../../../src/lib/financial-plan-preview.ts";
import { resolveGuestCountSource } from "../../../src/lib/guest-count-source.ts";
import { loadCompleteGuestRows } from "../../../src/lib/guest-pagination.ts";
import { isFuturePayment } from "../../../src/lib/payments.ts";

type Expense = Database["public"]["Tables"]["expenses"]["Row"];
type AdvisorExpense = Pick<Expense, "id" | "category" | "price" | "meal_price"> &
  Partial<Pick<Expense, "vendor_id">>;

async function loadAssumptions({ client, eventId, can }: AdvisorScope, basis: "manual" | "list") {
  const [{ data, error }, groups] = await Promise.all([
    client
      .from("guest_settings")
      .select("total_invited,attendance_rate,reserve,avg_envelope_price")
      .eq("event_id", eventId)
      .single(),
    basis === "list"
      ? loadCompleteGuestRows((from, to) =>
          client
            .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
            .select("id,group_size")
            .order("id")
            .range(from, to),
        )
      : [],
  ]);
  if (error || !data) throw new Error("Guest settings unavailable");
  const { invited } = resolveGuestCountSource({
    preferList: basis === "list",
    canViewList: can("guests_view"),
    listLoading: false,
    listError: false,
    listInvited: summarizeInvitationGroups(groups).invited,
    manualInvited: data.total_invited,
  });
  if (invited === null) throw new Error("Guest count unavailable");
  return {
    invitedGuests: invited,
    attendanceRate: data.attendance_rate,
    reserveGuests: data.reserve,
    averageGift: data.avg_envelope_price,
  };
}

async function loadPlan({ client, eventId }: AdvisorScope, expenseIds: ReadonlySet<string>) {
  const { data, error } = await client
    .from("event_budget_plans")
    .select("amount")
    .eq("event_id", eventId)
    .maybeSingle();
  if (error) throw new Error("Budget unavailable");
  const targets = new Map<string, number>();
  // The event target takes precedence. Line targets only contribute if the event has none.
  if (data) {
    if (wholeAgorot(data.amount) === null) throw new Error("Invalid event budget");
    return { targets, eventTarget: data.amount };
  }
  const lines = await loadCompleteFinanceRows((from, to) =>
    client
      .from("expense_budget_targets")
      .select("id:expense_id,amount,expenses!inner(event_id)", { count: "exact" })
      .eq("expenses.event_id", eventId)
      .order("expense_id")
      .range(from, to),
  );
  for (const line of lines) {
    if (!expenseIds.has(line.id) || wholeAgorot(line.amount) === null)
      throw new Error("Invalid expense target");
    targets.set(line.id, line.amount);
  }
  return { targets, eventTarget: null };
}

async function loadPayments(
  { client, eventId, today }: AdvisorScope,
  expenseIds: ReadonlySet<string>,
) {
  const rows = await loadCompleteFinanceRows((from, to) =>
    client
      .from("expense_payments")
      .select("id,expense_id,amount,payment_date,expenses!inner(event_id)", { count: "exact" })
      .eq("expenses.event_id", eventId)
      .order("id")
      .range(from, to),
  );
  const payments = new Map<string, number[]>();
  for (const row of rows) {
    if (!expenseIds.has(row.expense_id) || wholeAgorot(row.amount) === null)
      throw new Error("Invalid expense payment");
    if (isFuturePayment(row.payment_date, today)) continue;
    const amounts = payments.get(row.expense_id) ?? [];
    amounts.push(row.amount);
    payments.set(row.expense_id, amounts);
  }
  return payments;
}

/** Read saved calculator inputs using the caller's session and return only topic-specific facts. */
export async function loadAdvisorFinance(
  scope: AdvisorScope,
  intent: Exclude<AdvisorQuestionIntent, { kind: "planning_gaps" }>,
  basis: "manual" | "list",
  fewerInvitations?: number,
): Promise<AdvisorRequest> {
  const { client, eventId, can, canViewPayments } = scope;
  const vendors = intent.kind === "vendor_review";
  const paymentRisks = intent.kind === "payment_risks";
  if (
    (basis === "list" && !can("guests_view")) ||
    (vendors && !can("vendors_view")) ||
    (paymentRisks && !canViewPayments)
  )
    throw new Error("Advisor source unavailable");

  const [assumptions, rows] = await Promise.all([
    loadAssumptions(scope, basis),
    loadCompleteFinanceRows<AdvisorExpense>((from, to) => {
      const expenses = client.from("expenses");
      const query = vendors
        ? expenses.select("id,category,price,meal_price,vendor_id", { count: "exact" })
        : expenses.select("id,category,price,meal_price", { count: "exact" });
      return query.eq("event_id", eventId).order("id").range(from, to);
    }),
  ]);
  if (!rows.length) throw new Error("No saved expenses");
  const committed = estimateCommittedAgorot(rows, {
    total_invited: assumptions.invitedGuests,
    attendance_rate: assumptions.attendanceRate,
    reserve: assumptions.reserveGuests,
  });
  const guestCount =
    forecastAttendees(assumptions.invitedGuests, attendanceRatio(assumptions.attendanceRate)) +
    assumptions.reserveGuests;
  const expenses = rows.map((row) => ({
    id: row.id,
    category: row.category,
    price: row.price,
    mealPrice: row.meal_price,
    vendorId: row.vendor_id ?? null,
  }));
  const expenseIds = new Set(expenses.map(({ id }) => id));
  const plan =
    intent.kind === "budget_review" || intent.kind === "saving_target"
      ? await loadPlan(scope, expenseIds)
      : null;
  const payments = paymentRisks ? await loadPayments(scope, expenseIds) : null;
  const financial = buildPlanPreviewSnapshot(
    expenses,
    guestCount,
    plan?.targets ?? new Map(),
    plan?.eventTarget ?? null,
    payments,
    vendors,
  );
  if (wholeAgorot(financial.event.committed) !== committed)
    throw new Error("Expense basis changed");

  const question = advisorQuestionForIntent(intent);
  // The provider receives cash totals only. The calculator's overdue count is UI-only.
  if (paymentRisks) return buildAdvisorRequest({ question, financial });
  const analysis = analyzeAdvisorQuestion(
    question,
    {
      financial,
      assumptions,
      expenses,
      canViewVendors: vendors,
      canViewPayments,
      planPending: false,
      overdueCount: null,
    },
    fewerInvitations,
  );
  if (analysis.kind !== intent.kind) throw new Error("Advisor projection unavailable");
  return analysis.request;
}
