import {
  seatingTableLabel,
  type SeatingItemKey,
  type SeatingPlan,
  type SeatingWarning,
} from "./seating-domain.ts";

function extraPlaces(excess: number) {
  return excess === 1 ? "מקום אחד" : `${excess} מקומות`;
}

/** Resolve only items still present on the displayed plan, once per table or object. */
export function seatingWarningTarget(
  warning: SeatingWarning,
  plan: SeatingPlan,
  guestNames: Readonly<Record<string, string>>,
): { label: string; targets: { key: SeatingItemKey; label: string }[] } {
  function describe(
    label: string,
    tableIds: readonly string[] = [],
    objectIds: readonly string[] = [],
  ) {
    const requested = new Set(tableIds);
    const targets: { key: SeatingItemKey; label: string }[] = [];
    const tables = plan.tables
      .filter((table) => requested.has(table.id))
      .sort((a, b) => a.number - b.number);
    for (const table of tables)
      targets.push({ key: `table:${table.id}`, label: seatingTableLabel(table) });
    for (const item of plan.objects) {
      if (objectIds.includes(item.id))
        targets.push({ key: `object:${item.id}`, label: item.label.trim() || "פריט באולם" });
    }
    return { label, targets };
  }

  switch (warning.kind) {
    case "over_capacity":
      return describe(`${extraPlaces(warning.excess)} מעבר לקיבולת השולחן`, [warning.tableId]);
    case "table_out_of_bounds":
      return describe("השולחן חורג מגבולות האולם", [warning.tableId]);
    case "group_over_assigned": {
      const group = guestNames[warning.guestId]?.trim() || "קבוצה ללא שם";
      const rows = plan.assignments.filter((row) => row.guestId === warning.guestId);
      return describe(
        `${group} · ${extraPlaces(warning.excess)} מעבר לגודל הקבוצה`,
        rows.map((row) => row.tableId),
      );
    }
    case "duplicate_member":
    case "unknown_member": {
      const rows = plan.assignments.filter((row) => row.memberId === warning.memberId);
      const groups = new Set(rows.map((row) => guestNames[row.guestId]?.trim()).filter(Boolean));
      const label =
        warning.kind === "duplicate_member" ? "שיבוץ אישי כפול" : "שיבוץ אישי שאינו תואם לקבוצה";
      return describe(
        [label, ...groups].join(" · "),
        rows.map((row) => row.tableId),
      );
    }
    case "duplicate_seat":
      return describe(`מושב ${warning.seatNumber} שובץ יותר מפעם אחת`, [warning.tableId]);
    case "invalid_seat":
      return describe(`מושב ${warning.seatNumber} חורג מטווח המושבים בשולחן`, [warning.tableId]);
    case "object_out_of_bounds":
      return describe("הפריט חורג מגבולות האולם", [], [warning.objectId]);
    case "objects_overlap":
      return describe("חפיפה בין פריטים באולם", [], warning.objectIds);
    case "tables_overlap":
      return describe("חפיפה בין שולחנות", warning.tableIds);
    case "table_object_overlap":
      return describe("חפיפה בין שולחן לפריט באולם", [warning.tableId], [warning.objectId]);
  }
}
