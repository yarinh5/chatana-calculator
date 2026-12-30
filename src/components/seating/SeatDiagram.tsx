import {
  SEATING_SEAT_VISUAL_LIMIT,
  seatingTableLabel,
  seatDiagramPosition,
  type SeatingAssignment,
  type SeatingTable,
} from "@/lib/seating-domain";

type Props = {
  table: SeatingTable;
  assignments: readonly SeatingAssignment[];
  guestNames: Readonly<Record<string, string>>;
  memberNames: Readonly<Record<string, string>>;
};

/** Numbered seats only: table-only assignments never claim a specific chair. */
export function SeatDiagram({ table, assignments, guestNames, memberNames }: Props) {
  const seatedByNumber = new Map<number, SeatingAssignment[]>();
  let withoutNumber = 0;
  let invalidNumbered = 0;
  for (const assignment of assignments) {
    if (assignment.seatNumber === null) {
      withoutNumber += assignment.count;
    } else if (
      !Number.isSafeInteger(assignment.seatNumber) ||
      assignment.seatNumber < 1 ||
      assignment.seatNumber > table.capacity ||
      assignment.count !== 1
    ) {
      invalidNumbered += assignment.count;
    } else {
      const atSeat = seatedByNumber.get(assignment.seatNumber) ?? [];
      atSeat.push(assignment);
      seatedByNumber.set(assignment.seatNumber, atSeat);
    }
  }
  const perimeter = table.shape === "round" ? 2 * Math.PI * 96 : 680;
  const sides = table.seatsBySide;
  const spacing = sides
    ? Math.min(152 / Math.max(sides.top, sides.bottom), 92 / Math.max(sides.left, sides.right))
    : perimeter / table.capacity;
  const markerRadius = Math.min(10, spacing / 2.5);
  const showNumbers = table.capacity <= 24 && markerRadius >= 7;
  const conflicts = [...seatedByNumber.values()].filter((occupants) => occupants.length > 1).length;

  return (
    <div className="rounded-xl border border-border bg-background p-3">
      <h3 className="font-semibold">מפת מושבים · {seatingTableLabel(table)}</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        מושב ירוק משויך לפי מספר; אדום מציין שיבוץ כפול. שיבוץ לשולחן בלבד אינו קובע מיקום של אדם
        סביב השולחן.
      </p>
      {table.capacity > SEATING_SEAT_VISUAL_LIMIT ? (
        <p className="mt-3 rounded-lg bg-secondary/50 p-3 text-sm">
          לשולחן הזה {table.capacity} מקומות. המפה המפורטת מוסתרת מעל {SEATING_SEAT_VISUAL_LIMIT}{" "}
          מקומות כדי לשמור על מסך מהיר. מספרי מושבים שכבר שויכו מופיעים ברשימת השיבוצים. בהרשאת
          עריכה אפשר לשייך מספר מושב בשדה המספרי.
        </p>
      ) : (
        <svg
          viewBox="-150 -150 300 300"
          className="mx-auto mt-2 block aspect-square w-full max-w-[320px]"
          role="img"
          aria-label={`מפת ${table.capacity} מושבים סביב ${table.shape === "round" ? "שולחן עגול" : table.shape === "square" ? "שולחן מרובע" : "שולחן מלבני"}`}
        >
          <g transform={`rotate(${table.rotation})`}>
            {table.shape === "round" ? (
              <circle r="67" fill="#fff7e7" stroke="#9f8c75" strokeWidth="2" />
            ) : (
              <rect
                x={table.shape === "rectangle" ? -76 : -61}
                y={table.shape === "rectangle" ? -46 : -61}
                width={table.shape === "rectangle" ? 152 : 122}
                height={table.shape === "rectangle" ? 92 : 122}
                rx="8"
                fill="#fff7e7"
                stroke="#9f8c75"
                strokeWidth="2"
              />
            )}
            {Array.from({ length: table.capacity }, (_, index) => index + 1).map((number) => {
              const { x, y } = seatDiagramPosition(table.shape, number, table.capacity, sides);
              const occupants = seatedByNumber.get(number) ?? [];
              const conflict = occupants.length > 1;
              const name = occupants
                .map((assignment) =>
                  assignment.memberId
                    ? memberNames[assignment.memberId]?.trim() || "משתתף אישי ששמו אינו זמין"
                    : guestNames[assignment.guestId] || "קבוצת הזמנה ששמה אינו זמין",
                )
                .join(" ו־");
              return (
                <g key={number} transform={`translate(${x} ${y})`}>
                  <title>{`מושב ${number}: ${conflict ? `שיבוץ כפול, ${name}` : name || "פנוי"}`}</title>
                  <circle
                    r={markerRadius}
                    fill={conflict ? "#b42318" : occupants.length ? "#167d68" : "#ffffff"}
                    stroke={conflict ? "#b42318" : "#48636a"}
                    strokeWidth={Math.min(1.5, markerRadius / 3)}
                  />
                  {showNumbers && (
                    <text
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize="8"
                      fontWeight="bold"
                      fill={occupants.length ? "#ffffff" : "#17232a"}
                      transform={`rotate(${-table.rotation})`}
                    >
                      {number}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
      )}
      <p className="mt-2 text-xs text-muted-foreground">
        {seatedByNumber.size} מושבים ממוספרים משויכים · {withoutNumber} משובצים ללא מושב מסוים
        {invalidNumbered > 0 ? ` · ${invalidNumbered} עם מספר מושב לא תקין` : ""}
        {conflicts > 0 ? ` · ${conflicts} מושבים עם שיבוץ כפול` : ""}
      </p>
      {!showNumbers && table.capacity <= SEATING_SEAT_VISUAL_LIMIT && (
        <p className="mt-1 text-xs text-muted-foreground">
          במפה צפופה מוצגות נקודות. מספרי המושבים מופיעים ברשימת השיבוצים.
        </p>
      )}
    </div>
  );
}
