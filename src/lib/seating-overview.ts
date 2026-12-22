import { stableNoticeKey } from "./notice-key.ts";
import { getConfirmedCountForStatus, RSVP_STATUSES } from "./rsvp.ts";
import { assessSeating, type SeatingWarning } from "./seating-domain.ts";
import { remainingSeatingCandidateCount } from "./seating-guest-filter.ts";
import type { SavedSeatingLayout } from "./seating-persistence.ts";
import { reconcileSeatingRsvp, type SeatingRsvpResponse } from "./seating-rsvp.ts";
import { summarizeSeatingPlan } from "./seating-summary.ts";

export type SeatingOverview = {
  tableCount: number;
  capacity: number;
  invited: number;
  seated: number;
  unseated: number;
  confirmed: number | null;
  confirmedUnseated: number | null;
  overCapacityTables: number;
  conflictingGroups: number;
  assignmentProblems: number;
  layoutProblems: number;
  shortage: number;
  unseatedKey: string | null;
  conflictsKey: string | null;
};

type Group = { id: string; group_size: number };
type Response = SeatingRsvpResponse & { group_size: number };

/** Aggregate descriptions only. No guest names or table notes are needed outside the studio. */
export function seatingIssueLabels(summary: SeatingOverview): string[] {
  const parts: string[] = [];
  if (summary.overCapacityTables) parts.push(`שולחנות מעל הקיבולת · ${summary.overCapacityTables}`);
  if (summary.shortage) parts.push(`מקומות חסרים למאשרים · ${summary.shortage}`);
  if (summary.conflictingGroups)
    parts.push(`קבוצות ששובצו מעבר לאישור · ${summary.conflictingGroups}`);
  if (summary.assignmentProblems) parts.push(`שיבוצים לבדיקה · ${summary.assignmentProblems}`);
  if (summary.layoutProblems) parts.push(`חריגות בסקיצה · ${summary.layoutProblems}`);
  return parts;
}

function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

function uniqueIds(rows: readonly { id: string }[]) {
  return rows.every((row) => row.id) && new Set(rows.map((row) => row.id)).size === rows.length;
}

// A pairwise overlap is the same warning regardless of the order of the saved objects.
function warningPart(warning: SeatingWarning) {
  if (warning.kind === "objects_overlap")
    return `objects:${[...warning.objectIds].sort().join(":")}`;
  if (warning.kind === "tables_overlap") return `tables:${[...warning.tableIds].sort().join(":")}`;
  return JSON.stringify(warning);
}

/** Both lists must describe the same complete event snapshot. A null RSVP source means no access. */
export function summarizeActiveSeating(
  layout: SavedSeatingLayout,
  guests: readonly Group[],
  responses: readonly Response[] | null,
): SeatingOverview {
  const { plan } = layout;
  if (
    !layout.isActive ||
    !uniqueIds(guests) ||
    guests.some((g) => !positive(g.group_size)) ||
    !uniqueIds(plan.tables) ||
    !uniqueIds(plan.assignments) ||
    plan.tables.some((t) => !positive(t.capacity) || !positive(t.number)) ||
    new Set(plan.tables.map((t) => t.number)).size !== plan.tables.length
  ) {
    throw new Error("סקיצת ההושבה או רשימת המוזמנים אינן תקינות.");
  }
  const assigned = new Map<string, number>();
  for (const row of plan.assignments) {
    if (
      !positive(row.count) ||
      ((row.memberId !== null || row.seatNumber !== null) && row.count !== 1)
    ) {
      throw new Error("כמות המשובצים אינה תקינה.");
    }
    assigned.set(row.guestId, (assigned.get(row.guestId) ?? 0) + row.count);
  }
  const groups = guests.map((g) => ({ id: g.id, groupSize: g.group_size }));
  const summary = summarizeSeatingPlan(plan, groups);
  if (
    !summary.guests ||
    summary.assignmentsWithoutTable ||
    summary.guests.assignmentsWithoutGuest ||
    ![summary.seatCapacity, summary.occupiedPlaces, summary.guests.invited].every(
      Number.isSafeInteger,
    )
  ) {
    throw new Error("השיבוצים אינם תואמים לשולחנות ולקבוצות ההזמנה.");
  }

  const answers = new Map(responses?.map((row) => [row.guest_id, row]));
  const reconciliation = reconcileSeatingRsvp(groups, plan.assignments, responses);
  if (
    responses &&
    (responses.length !== groups.length ||
      answers.size !== groups.length ||
      reconciliation?.groupsWithoutRsvp ||
      reconciliation?.groupsWithUnknownCount)
  ) {
    throw new Error("אישורי ההגעה אינם תואמים לרשימת המוזמנים.");
  }
  let confirmedTotal = 0;
  const missing: string[] = [];
  for (const group of guests) {
    const answer = answers.get(group.id);
    if (answer) {
      const { status, confirmed_count, group_size } = answer;
      if (
        group_size !== group.group_size ||
        !RSVP_STATUSES.includes(status) ||
        confirmed_count !== getConfirmedCountForStatus(status, group_size, confirmed_count)
      ) {
        throw new Error("מספר המאשרים אינו תואם לקבוצת ההזמנה ולמצב האישור.");
      }
      confirmedTotal += confirmed_count ?? 0;
    }
    const mode = answer ? "confirmed" : "all";
    const remaining = remainingSeatingCandidateCount(
      group,
      assigned.get(group.id) ?? 0,
      mode,
      answer && [answer],
    );
    if (remaining) missing.push(`${mode}:${group.id}:${remaining}`);
  }

  const warnings = assessSeating(plan, groups);
  const overCapacityTables = warnings.filter((w) => w.kind === "over_capacity").length;
  const layoutProblems = warnings.filter(
    (w) =>
      w.kind === "table_out_of_bounds" ||
      w.kind === "object_out_of_bounds" ||
      w.kind === "tables_overlap" ||
      w.kind === "objects_overlap" ||
      w.kind === "table_object_overlap",
  ).length;
  const conflicts = reconciliation?.conflicts ?? [];
  const shortage = Math.max(0, confirmedTotal - summary.seatCapacity);
  const conflictParts = warnings.map(warningPart);
  for (const row of conflicts)
    conflictParts.push(`rsvp:${row.guestId}:${row.confirmed}:${row.seated}`);
  if (shortage) conflictParts.push(`shortage:${shortage}`);

  const { invited, unseated } = summary.guests;
  return {
    tableCount: summary.tableCount,
    capacity: summary.seatCapacity,
    invited,
    seated: invited - unseated,
    unseated,
    confirmed: responses === null ? null : confirmedTotal,
    confirmedUnseated: reconciliation?.confirmedUnseated ?? null,
    overCapacityTables,
    conflictingGroups: conflicts.length,
    assignmentProblems: warnings.length - layoutProblems - overCapacityTables,
    layoutProblems,
    shortage,
    unseatedKey: stableNoticeKey(missing),
    conflictsKey: stableNoticeKey(conflictParts),
  };
}
