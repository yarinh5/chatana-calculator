import {
  allOverviewRows,
  checkEventRows,
  daysUntilWedding,
  summarizeInvitationGroups,
  summarizeVendorReadiness,
} from "../../../src/lib/dashboard-overview.ts";
import { summarizeDocumentRequirements } from "../../../src/lib/document-requirements.ts";
import { loadCompleteFinanceRows } from "../../../src/lib/finance-pagination.ts";
import { loadCompleteGuestRows } from "../../../src/lib/guest-pagination.ts";
import { buildHealthScoreEvidence, type Evidence } from "../../../src/lib/health-score-evidence.ts";
import type { HealthScoreResult } from "../../../src/lib/health-score.ts";
import { calculateRsvpStats, rsvpMatchesGroup } from "../../../src/lib/rsvp.ts";
import { loadCompleteRsvpRows } from "../../../src/lib/rsvp-pagination.ts";
import { summarizeActiveSeating } from "../../../src/lib/seating-overview.ts";
import { parseSeatingLayouts } from "../../../src/lib/seating-persistence.ts";
import type { WeddingTask } from "../../../src/lib/task-domain.ts";
import type { AdvisorScope } from "./advisor-scope.ts";

// A missing permission, failed page or inconsistent snapshot must never become
// a zero count. Do not propagate database diagnostics to the advisor.
async function optional<T>(allowed: boolean, load: () => Promise<T>): Promise<T | undefined> {
  if (!allowed) return undefined;
  try {
    return await load();
  } catch {
    return undefined;
  }
}

function evidence<T>(data: T | undefined): Evidence<T> {
  return data === undefined
    ? { status: "unavailable", reason: "אין נתונים מאומתים" }
    : { status: "ready", data };
}

async function taskRows({ client, eventId }: AdvisorScope) {
  const rows = await allOverviewRows((from, to) =>
    client
      .rpc("list_workspace_tasks", { _event_id: eventId }, { count: "exact" })
      .select("id,event_id,due_date,status")
      .order("id")
      .range(from, to),
  );
  checkEventRows(eventId, rows);
  return rows.map(
    ({
      id,
      due_date,
      status,
    }): { id: string; due_date: string | null; status: WeddingTask["status"] } => {
      if (status !== "todo" && status !== "in_progress" && status !== "done") {
        throw new Error("Invalid task status");
      }
      return { id, due_date, status };
    },
  );
}

async function vendorEvidence({ client, eventId, can }: AdvisorScope, dated: boolean) {
  const source = await optional(dated && can("vendors_view"), async () => {
    const rows = await allOverviewRows((from, to) =>
      client
        .from("vendors")
        .select("id,event_id,status,is_required", { count: "exact" })
        .eq("event_id", eventId)
        .order("id")
        .range(from, to),
    );
    return {
      summary: summarizeVendorReadiness(eventId, rows),
      booked: rows.filter((row) => row.status === "booked"),
    };
  });
  const documents =
    source && source.booked.length > 0
      ? await optional(can("documents_view"), async () => {
          const contracts = await allOverviewRows((from, to) =>
            client
              .rpc("list_event_documents", { _event_id: eventId }, { count: "exact" })
              .select("id,event_id,vendor_id,state,category")
              .eq("state", "ready")
              .eq("category", "contract")
              .not("vendor_id", "is", null)
              .order("id")
              .range(from, to),
          );
          return summarizeDocumentRequirements(eventId, source.booked, contracts);
        })
      : undefined;
  return { vendors: evidence(source?.summary), documents: evidence(documents) };
}

async function financeEvidence({ client, eventId, can, canViewPayments }: AdvisorScope) {
  const [plan, obligations] = await Promise.all([
    optional(can("budget_view") && can("expenses_view"), async () => {
      const { data, error } = await client
        .from("event_budget_plans")
        .select("amount")
        .eq("event_id", eventId)
        .maybeSingle();
      if (error) throw error;
      // A valid empty response has no target. A failed or unauthorized read stays undefined.
      return data?.amount ?? null;
    }),
    optional(canViewPayments && can("payments_view") && can("expenses_view"), () =>
      loadCompleteFinanceRows((from, to) =>
        client
          .from("expenses")
          .select(
            "id,price,meal_price,requires_deposit,deposit_percent,deposit_date,balance_date",
            { count: "exact" },
          )
          .eq("event_id", eventId)
          .order("id")
          .range(from, to),
      ),
    ),
  ]);
  // Payment deadlines still apply when the event has no budget target or wedding date.
  const needsMealPricing = obligations?.some((row) => row.meal_price !== null) ?? false;
  const budget = await optional(
    plan !== undefined && ((plan !== null && plan > 0) || needsMealPricing),
    async () => {
      const expenses =
        obligations ??
        (await loadCompleteFinanceRows((from, to) =>
          client
            .from("expenses")
            .select("id,price,meal_price", { count: "exact" })
            .eq("event_id", eventId)
            .order("id")
            .range(from, to),
        ));
      const planAmount = plan ?? null;
      if (!expenses.some((row) => row.meal_price !== null)) {
        return { planAmount, expenses, settings: null };
      }
      if (!can("guests_view")) return undefined;
      const { data: settings, error } = await client
        .from("guest_settings")
        .select("attendance_rate,reserve")
        .eq("event_id", eventId)
        .maybeSingle();
      if (error || !settings) return undefined;
      return { planAmount, expenses, settings };
    },
  );
  const payments =
    obligations?.length && (!needsMealPricing || budget?.settings)
      ? await optional(true, async () => {
          const rows = await loadCompleteFinanceRows((from, to) =>
            client
              .from("expense_payments")
              .select("id,expense_id,amount,payment_date,payment_type,expenses!inner(event_id)", {
                count: "exact",
              })
              .eq("expenses.event_id", eventId)
              .order("id")
              .range(from, to),
          );
          return {
            // The dashboard timeline accepts a display label; scoring does not use it.
            expenses: obligations.map((row) => ({ ...row, name: "" })),
            payments: rows.map((row) => ({
              id: row.id,
              expenseId: row.expense_id,
              amount: row.amount,
              paymentDate: row.payment_date,
              paymentType: row.payment_type,
            })),
          };
        })
      : undefined;
  return { budget: evidence(budget), payments: evidence(payments) };
}

async function audienceEvidence(
  { client, eventId, can }: AdvisorScope,
  dated: boolean,
  needsGuests: boolean,
) {
  const canSeat = dated && can("seating_view") && can("rsvp_view") && can("guests_view");
  const [responses, groups] = await Promise.all([
    optional(dated && can("rsvp_view"), async () => {
      const rows = await loadCompleteRsvpRows((from, to) =>
        client
          .rpc("list_workspace_rsvps", { _event_id: eventId }, { count: "exact" })
          .select("guest_id,group_size,status,confirmed_count")
          .order("guest_id")
          .range(from, to),
      );
      if (!rows.every((row) => rsvpMatchesGroup(row.group_size, row))) {
        throw new Error("Inconsistent RSVP");
      }
      return { rows, summary: calculateRsvpStats(rows) };
    }),
    optional(can("guests_view") && (canSeat || needsGuests), async () => {
      const rows = await loadCompleteGuestRows((from, to) =>
        client
          .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
          .select("id,group_size")
          .order("id")
          .range(from, to),
      );
      return { rows, summary: summarizeInvitationGroups(rows) };
    }),
  ]);
  const seating =
    responses && responses.summary.confirmed > 0 && groups
      ? await optional(canSeat, async () => {
          // Project the active plan only. Its JSON arrays include table labels;
          // reduce them here and never expose the layout or retain it in evidence.
          const { data, error } = await client
            .rpc("list_seating_layouts", { _event_id: eventId })
            .select(
              "id,event_id,is_active,version,updated_at,hall:plan->hall,tables:plan->tables,objects:plan->objects,assignments:plan->assignments",
            )
            .eq("is_active", true)
            .maybeSingle();
          if (error || !data) return undefined;
          const { hall, tables, objects, assignments, ...layout } = data;
          const [active] = parseSeatingLayouts(
            [{ ...layout, name: "", plan: { hall, tables, objects, assignments } }],
            eventId,
          );
          return summarizeActiveSeating(active, groups.rows, responses.rows);
        })
      : undefined;
  return {
    rsvp: evidence(responses?.summary),
    guestCounts: evidence(groups?.summary),
    seating: evidence(seating),
  };
}

/** Use only the authenticated workspace and the dashboard's verified scoring rules. */
export async function loadAdvisorHealth(scope: AdvisorScope): Promise<HealthScoreResult> {
  const days = daysUntilWedding(scope.weddingDate, scope.today);
  const [tasks, vendors, finance] = await Promise.all([
    optional(scope.can("tasks_view"), () => taskRows(scope)),
    vendorEvidence(scope, days !== null),
    financeEvidence(scope),
  ]);
  const needsGuests = finance.budget.status === "ready" && finance.budget.data.settings !== null;
  const audience = await audienceEvidence(scope, days !== null, needsGuests);
  return buildHealthScoreEvidence({
    daysUntilWedding: days,
    today: scope.today,
    tasks: evidence(tasks),
    ...vendors,
    ...finance,
    ...audience,
  }).result;
}
