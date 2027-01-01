import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import type { SeatingNoticeFocus } from "@/lib/notifications";
import {
  seatingTableLabel,
  type SeatingItemKey,
  type SeatingPlan,
  type SeatingWarning,
} from "@/lib/seating-domain";
import { indexSeatingRsvps, remainingSeatingCandidateCount } from "@/lib/seating-guest-filter";
import { seatingConfirmationTotals } from "@/lib/seating-overview";
import type { SeatingSummary } from "@/lib/seating-summary";
import type {
  seatingConflictTargets,
  SeatingRsvpResponse,
  SeatingRsvpReconciliation,
} from "@/lib/seating-rsvp";
import { seatingWarningTarget } from "@/lib/seating-warning-targets";

type Props = {
  source: "notice" | "summary";
  focus: SeatingNoticeFocus;
  plan: SeatingPlan;
  summary: SeatingSummary;
  guests: readonly { id: string; full_name: string; group_size: number }[];
  guestNames: Readonly<Record<string, string>>;
  assigned: ReadonlyMap<string, number>;
  occupied: ReadonlyMap<string, number>;
  responses: readonly SeatingRsvpResponse[] | null;
  reconciliation: SeatingRsvpReconciliation | null;
  conflictTargets: ReturnType<typeof seatingConflictTargets>;
  warnings: SeatingWarning[];
  canEdit: boolean;
  status: { message: string; refreshing?: boolean } | null;
  onInspect: (key: SeatingItemKey, assignmentId?: string) => void;
  onPrepare: (
    tableId: string,
    guestId: string,
    count: number,
    mode: "confirmed" | "unassigned",
  ) => void;
};

const pageSize = 6;
const title = {
  confirmed: "אורחים שאישרו ועדיין אין להם שולחן",
  unassigned: "מוזמנים ללא שולחן",
  conflicts: "חריגות בסידורי ההושבה",
};
const summaryTitle = {
  confirmed: "מאשרים שטרם שובצו",
  unassigned: "כל המוזמנים שטרם שובצו",
};
const buttonStyle =
  "min-h-11 max-w-full rounded-xl border border-border bg-background px-3 py-2 text-start hover:bg-secondary disabled:opacity-50";

// Use the current plan (including local edits), never counts or names from the alert.
export function SeatingNoticeReview(props: Props) {
  const {
    focus,
    plan,
    summary,
    guests,
    guestNames,
    assigned,
    occupied,
    responses,
    reconciliation,
    conflictTargets,
    warnings,
    canEdit,
    status,
    onInspect,
    onPrepare,
  } = props;
  const inSummary = props.source === "summary" && focus !== "conflicts";
  const [expanded, setExpanded] = useState(!inSummary);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [tableId, setTableId] = useState("");
  const header = useRef<HTMLElement>(null);
  useEffect(() => {
    if (inSummary) return;
    header.current?.focus({ preventScroll: true });
    header.current?.scrollIntoView({ block: "nearest" });
  }, [inSummary]);

  const needsReplies = focus !== "unassigned" && responses !== null;
  const incomplete =
    !summary.guests ||
    summary.guests.assignmentsWithoutGuest > 0 ||
    summary.assignmentsWithoutTable > 0 ||
    (needsReplies &&
      (!reconciliation ||
        reconciliation.groupsWithoutRsvp > 0 ||
        reconciliation.groupsWithUnknownCount > 0 ||
        responses.length !== guests.length));
  const message =
    status?.message ??
    (incomplete
      ? "הרשימות והסקיצה אינן תואמות. רעננו את נתוני המוזמנים ואת חלופות ההושבה כדי לבדוק שוב."
      : null);

  function renderReview() {
    // Keep the local filters mounted during a background check. Only a verified
    // response may populate the results or prepare a new assignment.
    if (message && (!status?.refreshing || focus === "conflicts"))
      return <p role="status">{message}</p>;
    const conflicts = reconciliation?.conflicts ?? [];
    const { shortage } = seatingConfirmationTotals(responses, summary.seatCapacity);
    const answers = focus === "confirmed" ? indexSeatingRsvps(responses ?? []) : undefined;
    const missing =
      focus === "conflicts"
        ? []
        : guests
            .map((guest) => ({
              guest,
              count: remainingSeatingCandidateCount(
                guest,
                assigned.get(guest.id) ?? 0,
                focus,
                answers,
              ),
            }))
            .filter((row) => row.count > 0);
    // During refresh, use the prior list only to decide if filters belong here.
    if (message && missing.length === 0) return <p role="status">{message}</p>;
    const query = search.trim().toLocaleLowerCase("he-IL");
    const matches = message
      ? []
      : query
        ? missing.filter((row) => row.guest.full_name.toLocaleLowerCase("he-IL").includes(query))
        : missing;
    const size = focus === "conflicts" ? conflicts.length + warnings.length : matches.length;
    const lastPage = Math.max(0, Math.ceil(size / pageSize) - 1);
    const current = Math.min(page, lastPage);
    const start = current * pageSize;
    const tables = plan.tables
      .filter((table) => !table.locked && table.capacity > (occupied.get(table.id) ?? 0))
      .sort((a, b) => a.number - b.number);
    const table = tables.find((t) => t.id === tableId);
    const space = table ? table.capacity - (occupied.get(table.id) ?? 0) : 0;
    return (
      <>
        {focus === "conflicts" ? (
          <>
            {shortage > 0 && (
              <p>
                מקומות חסרים למאשרים · {shortage}. הוסיפו מקומות בסקיצה כדי להושיב את כל המאשרים.
              </p>
            )}
            {size === 0 && shortage === 0 && <p role="status">אין כרגע חריגות בסקיצה הפעילה.</p>}
            {size > 0 && (
              <ul className="divide-y divide-border">
                {Array.from({ length: Math.min(pageSize, size - start) }, (_, offset) => {
                  const i = start + offset;
                  const conflict = conflicts[i];
                  const {
                    label,
                    targets,
                  }: {
                    label: string;
                    targets: { key: SeatingItemKey; label: string; assignmentId?: string }[];
                  } = conflict
                    ? {
                        label: `${guestNames[conflict.guestId] || "קבוצה ללא שם"} · ${conflict.seated} שובצו, ${conflict.confirmed} אישרו`,
                        targets: (conflictTargets.get(conflict.guestId) ?? []).map(
                          ({ table, assignmentId }) => ({
                            key: `table:${table.id}`,
                            label: seatingTableLabel(table),
                            assignmentId,
                          }),
                        ),
                      }
                    : seatingWarningTarget(warnings[i - conflicts.length], plan, guestNames);
                  return (
                    <li key={i} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <span>{label}</span>
                      <div className="flex flex-wrap gap-2">
                        {targets.map((target) => (
                          <button
                            type="button"
                            key={target.key}
                            className={buttonStyle}
                            onClick={() => onInspect(target.key, target.assignmentId)}
                          >
                            {target.label}
                          </button>
                        ))}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : missing.length === 0 ? (
          <p role="status">
            {focus === "confirmed" ? "כל מי שאישרו הגעה כבר שובצו." : "כל המוזמנים כבר שובצו."}
          </p>
        ) : (
          <>
            {message ? (
              <p role="status">{message}</p>
            ) : (
              <p>
                {inSummary ? "נותרו לשיבוץ בחלופה זו" : "נותרו לשיבוץ בסקיצה הפעילה"} ·{" "}
                {missing.reduce((sum, row) => sum + row.count, 0)}
              </p>
            )}
            <div className="my-2 grid gap-3 sm:grid-cols-2">
              <label>
                חיפוש לפי שם קבוצה
                <input
                  type="search"
                  value={search}
                  onChange={(e) => {
                    setPage(0);
                    setSearch(e.target.value);
                  }}
                  className="mt-1 min-h-11 w-full rounded-lg border border-border bg-background px-3"
                />
              </label>
              {canEdit &&
                (tables.length > 0 ? (
                  <label className="min-w-0">
                    שולחן לשיבוץ
                    <select
                      value={table?.id ?? ""}
                      onChange={(e) => setTableId(e.target.value)}
                      className="mt-1 min-h-11 w-full rounded-lg border border-border bg-background px-3"
                    >
                      <option value="">בחרו שולחן פנוי</option>
                      {tables.map((t) => (
                        <option key={t.id} value={t.id}>
                          {seatingTableLabel(t)} · מקומות פנויים{" "}
                          {t.capacity - (occupied.get(t.id) ?? 0)}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p>אין כרגע שולחן פנוי שאפשר לערוך. אפשר להוסיף שולחן או לפנות מקומות בסקיצה.</p>
                ))}
            </div>
            {message ? null : size === 0 ? (
              <p role="status">אין קבוצה מתאימה לחיפוש.</p>
            ) : (
              <ul className="divide-y divide-border">
                {matches.slice(start, start + pageSize).map(({ guest, count }) => (
                  <li
                    key={guest.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <span>
                      <strong>{guest.full_name}</strong> · נותרו לשיבוץ {count}
                    </span>
                    {canEdit && table && (
                      <button
                        type="button"
                        className={buttonStyle}
                        onClick={() => onPrepare(table.id, guest.id, Math.min(space, count), focus)}
                      >
                        מעבר לטופס השיבוץ{space < count && ` · יש מקום ל־${space} מתוך ${count}`}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {lastPage > 0 && (
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className={buttonStyle}
              disabled={!current}
              onClick={() => setPage(current - 1)}
            >
              הקודם
            </button>
            <span aria-live="polite">
              {current + 1} מתוך {lastPage + 1}
            </span>
            <button
              type="button"
              className={buttonStyle}
              disabled={current === lastPage}
              onClick={() => setPage(current + 1)}
            >
              הבא
            </button>
          </div>
        )}
      </>
    );
  }

  if (inSummary) {
    const remaining =
      focus === "confirmed" ? reconciliation?.confirmedUnseated : summary.guests?.unseated;
    return (
      <details
        name="seating-unseated-groups"
        open={expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
        className="group px-3 text-sm [overflow-wrap:anywhere]"
      >
        <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 py-2 font-semibold [&::-webkit-details-marker]:hidden">
          <span className="flex-1">{summaryTitle[focus]}</span>
          {!message && remaining !== undefined && (
            <span className="rounded-full bg-secondary px-2.5 py-1 text-xs tabular-nums text-primary-deep">
              {remaining}
            </span>
          )}
          <ChevronDown
            aria-hidden
            size={16}
            className="shrink-0 text-muted-foreground group-open:rotate-180"
          />
        </summary>
        {expanded && <div className="space-y-2 pb-3">{renderReview()}</div>}
      </details>
    );
  }

  return (
    <section
      aria-label="בדיקת התראת הושבה"
      className="mb-4 rounded-2xl border border-border bg-card p-4 text-sm [overflow-wrap:anywhere] print:hidden"
    >
      <details open>
        <summary ref={header} className="cursor-pointer font-semibold">
          {title[focus]}
        </summary>
        <div className="mt-3 space-y-2">{renderReview()}</div>
      </details>
    </section>
  );
}
