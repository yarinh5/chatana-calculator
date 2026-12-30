import { useState } from "react";
import { ArrowUp, Map as MapIcon, MapPin, ZoomIn } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  hallCanvasSize,
  hallForPlan,
  isTableInsideHall,
  seatingTableLabel,
  tableDimensions,
  type SeatingPlan,
  type SeatingTable,
} from "@/lib/seating-domain";
import {
  receptionMapPlaces,
  receptionMapFrame,
  receptionSeatDirections,
  type ReceptionTable,
} from "@/lib/seating-wedding-day";

export type ReceptionSeating =
  | { kind: "hidden" | "unavailable" | "no_layout" | "loading" }
  | {
      kind: "ready";
      plan: SeatingPlan;
      layoutId: string;
      version: number;
      layoutName: string;
      byGuestId: Record<string, ReceptionTable[]>;
      memberVersions: ReadonlyMap<string, string> | null;
      checkingMembers: boolean;
    };

function MapTable({ table, focusRadius }: { table: SeatingTable; focusRadius?: number }) {
  const { width, height } = tableDimensions(table);
  const focus = focusRadius !== undefined;
  const fill = focus ? "var(--primary-deep)" : "var(--secondary)";
  const stroke = focus ? "var(--accent-foreground)" : "var(--muted-foreground)";
  const size = Math.min(height * 0.54, (width * 0.96) / String(table.number).length, 35);
  return (
    <g transform={`translate(${table.x} ${table.y})`}>
      {focus && (
        <circle
          r={focusRadius}
          fill="var(--primary)"
          fillOpacity={0.16}
          stroke="var(--primary-deep)"
          strokeDasharray="6 4"
          strokeWidth={2}
          vectorEffect="non-scaling-stroke"
        />
      )}
      <g transform={`rotate(${table.rotation})`} fill={fill} stroke={stroke} strokeWidth={3}>
        {table.shape === "round" ? (
          <circle r={width / 2} />
        ) : (
          <rect x={-width / 2} y={-height / 2} width={width} height={height} rx={8} />
        )}
      </g>
      <text
        textAnchor="middle"
        dominantBaseline="central"
        direction="ltr"
        fontSize={size}
        fontWeight={700}
        fill={focus ? "var(--primary-foreground)" : "var(--secondary-foreground)"}
      >
        {table.number}
      </text>
    </g>
  );
}

// Read-only floor plan. Use the studio's units and transforms without rendering notes or names.
function ReceptionMap({
  plan,
  tableId,
  closeUp,
  onChangeView,
}: {
  plan: SeatingPlan;
  tableId: string;
  closeUp: boolean;
  onChangeView: (close: boolean) => void;
}) {
  const hall = hallForPlan(plan);
  const { width, height } = hallCanvasSize(hall);
  const selected = plan.tables.find((table) => table.id === tableId);
  if (!selected || !isTableInsideHall(selected, hall))
    return (
      <p role="alert" className="text-sm text-destructive">
        מיקום השולחן חורג מגבולות האולם. בדקו את הסקיצה לפני ההכוונה.
      </p>
    );
  const frame = receptionMapFrame(hall, selected, closeUp);
  const control =
    "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-3 text-sm font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-sm focus-visible:outline-2 focus-visible:outline-primary-deep";
  return (
    <div className="min-w-0 space-y-3">
      {frame.canMagnify && (
        <div
          role="group"
          aria-label="תצוגת המפה"
          className="mx-auto grid w-full max-w-sm grid-cols-2 rounded-xl bg-secondary/70 p-1"
        >
          <button
            type="button"
            className={control}
            aria-pressed={!closeUp}
            onClick={() => onChangeView(false)}
          >
            <MapIcon aria-hidden="true" size={17} /> כל האולם
          </button>
          <button
            type="button"
            className={control}
            aria-pressed={closeUp}
            onClick={() => onChangeView(true)}
          >
            <ZoomIn aria-hidden="true" size={17} /> תקריב לשולחן
          </button>
        </div>
      )}
      <svg
        role="img"
        aria-label={`סקיצת האולם · שולחן ${selected.number} מודגש`}
        viewBox={`${frame.x} ${frame.y} ${frame.width} ${frame.height}`}
        className="block aspect-[4/3] max-h-[54dvh] w-full rounded-xl bg-secondary/50 p-2"
      >
        <g fill="var(--card)" stroke="var(--muted-foreground)" strokeWidth={3}>
          {hall.shape === "rectangle" ? (
            <rect width={width} height={height} rx={8} />
          ) : (
            <ellipse cx={width / 2} cy={height / 2} rx={width / 2} ry={height / 2} />
          )}
        </g>
        {plan.objects.map((item) => (
          <g
            key={item.id}
            transform={`translate(${item.x} ${item.y}) rotate(${item.rotation} ${item.width / 2} ${item.height / 2})`}
          >
            <rect
              width={item.width}
              height={item.height}
              rx={6}
              fill={item.kind === "zone" ? "var(--cat-rings)" : "var(--cat-transport)"}
              stroke="var(--muted-foreground)"
              strokeWidth={2}
            />
            {item.kind !== "wall" && (
              <text
                x={item.width / 2}
                y={item.height / 2}
                direction="rtl"
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={Math.min(
                  25,
                  item.height * 0.55,
                  (item.width * 1.5) / Math.max(item.label.length, 1),
                )}
                fill="var(--foreground)"
              >
                {item.label}
              </text>
            )}
          </g>
        ))}
        {plan.tables.map(
          (table) => table.id !== tableId && <MapTable key={table.id} table={table} />,
        )}
        <MapTable table={selected} focusRadius={frame.radius} />
      </svg>
    </div>
  );
}

export type ReceptionMapSelection = {
  layoutId: string;
  guestId: string;
  tableId: string;
  tableNumber: number;
  places: string;
};

export type ReceptionMapCheck = {
  selection: ReceptionMapSelection;
  version: number | "checking" | "failed" | "changed";
};

// Keep the dialog mounted during refetch, without retaining an old floor plan.
export function ReceptionMapDialog({
  seating,
  check,
  onRetry,
  onClose,
  restoreFocus,
}: {
  seating: ReceptionSeating;
  check: ReceptionMapCheck;
  onRetry: () => void;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const [closeUp, setCloseUp] = useState(false);
  if (seating.kind === "hidden") return null;
  const { selection, version } = check;
  const currentPlaces =
    seating.kind === "ready"
      ? receptionMapPlaces(
          seating.plan,
          selection.guestId,
          selection.tableId,
          seating.memberVersions,
        )
      : undefined;
  const checking =
    version === "checking" ||
    seating.kind === "loading" ||
    (seating.kind === "ready" && currentPlaces === null && seating.checkingMembers);
  const unavailable =
    seating.kind === "unavailable" || version === "failed" || (currentPlaces === null && !checking);
  const table =
    seating.kind === "ready" &&
    seating.layoutId === selection.layoutId &&
    typeof version === "number" &&
    seating.version >= version &&
    currentPlaces !== null &&
    currentPlaces === selection.places
      ? seating.byGuestId[selection.guestId]?.find(
          (item) => item.id === selection.tableId && item.number === selection.tableNumber,
        )
      : null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        dir="rtl"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
        className="max-h-[92dvh] w-[calc(100%-1rem)] max-w-3xl overflow-y-auto rounded-2xl p-4 sm:p-6"
      >
        <DialogTitle className="break-words px-7 text-center font-display text-xl">
          {table ? seatingTableLabel(table) : "סקיצת האולם"}
        </DialogTitle>
        <DialogDescription aria-live="polite" className="break-words text-center">
          {unavailable
            ? "לא הצלחנו לאמת את השיבוץ. בדקו את החיבור ונסו שוב לפני ההכוונה."
            : checking
              ? "בודקים את השיבוץ המעודכן…"
              : table && seating.kind === "ready"
                ? `${seating.layoutName} · השולחן הנבחר מסומן בעיגול מקווקו`
                : "השיבוץ שנבחר אינו זמין כעת. חזרו לרשימה ובדקו את השיבוץ העדכני."}
        </DialogDescription>
        {unavailable && !checking && (
          <button
            type="button"
            className="min-h-11 justify-self-center rounded-xl border border-border px-4 text-sm font-medium"
            onClick={onRetry}
          >
            בדקו שוב את השיבוץ
          </button>
        )}
        {table && seating.kind === "ready" && (
          <>
            <ReceptionMap
              plan={seating.plan}
              tableId={table.id}
              closeUp={closeUp}
              onChangeView={setCloseUp}
            />
            <GroupSeats table={table} plan={seating.plan} guestId={selection.guestId} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function GroupSeats({
  table,
  plan,
  guestId,
}: {
  table: ReceptionTable;
  plan: SeatingPlan;
  guestId: string;
}) {
  const directions = new Map(
    receptionSeatDirections(plan, guestId, table.id).map((item) => [item.seat, item]),
  );
  return (
    <div className="flex flex-wrap justify-center gap-2 empty:hidden">
      {table.places.map(({ seatNumber }) => {
        if (seatNumber === null) return null;
        if (seatNumber > table.capacity)
          return (
            <span key={seatNumber} role="alert" className="text-sm text-destructive">
              מושב {seatNumber} חורג מקיבולת השולחן
            </span>
          );
        const side = directions.get(seatNumber);
        return (
          <span
            key={seatNumber}
            className="inline-flex items-center gap-2 rounded-lg bg-secondary px-3 py-2 text-sm"
          >
            {side && (
              <ArrowUp
                aria-hidden="true"
                size={16}
                style={{ transform: `rotate(${side.angle}deg)` }}
              />
            )}
            מושב {seatNumber}
            {side && ` · ${side.direction} במפה`}
          </span>
        );
      })}
    </div>
  );
}

export function ReceptionPlacements({
  seating,
  guestId,
  groupSize,
  showMap,
}: {
  seating: Extract<ReceptionSeating, { kind: "ready" }>;
  guestId: string;
  groupSize: number;
  showMap: (selection: ReceptionMapSelection, trigger: HTMLButtonElement) => void;
}) {
  const tables = seating.byGuestId[guestId];
  if (!tables?.length)
    return <p className="mt-2 text-sm text-muted-foreground">טרם שובצו לשולחן</p>;
  const total = tables.reduce((sum, table) => sum + table.count, 0);
  return (
    <section aria-label="שיבוץ הקבוצה" className="mt-3 space-y-2">
      {(tables.length > 1 || total < groupSize) && (
        <p className="text-xs font-medium text-muted-foreground">
          {total} מתוך {groupSize} שובצו
          {tables.length > 1 && ` · הקבוצה מפוצלת בין ${tables.length} שולחנות`}
        </p>
      )}
      {tables.map((table) => {
        const label = seatingTableLabel(table);
        const needsVerification = table.hasMembers && !seating.memberVersions;
        const details = table.places.filter(
          (place) => place.memberName || place.seatNumber !== null,
        );
        return (
          <div
            key={table.id}
            className="rounded-xl border border-border bg-secondary/30 p-3 text-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h4 className="break-words font-semibold">{label}</h4>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {table.count === 1 ? "מקום אחד לקבוצה" : `${table.count} מקומות לקבוצה`} · תפוסת
                  השולחן {table.occupied} מתוך {table.capacity}
                </p>
              </div>
              <button
                type="button"
                aria-haspopup="dialog"
                aria-label={`הצגת שולחן ${table.number} בסקיצה`}
                disabled={needsVerification}
                onClick={(event) => {
                  const places = receptionMapPlaces(
                    seating.plan,
                    guestId,
                    table.id,
                    seating.memberVersions,
                  );
                  if (places === null) return;
                  showMap(
                    {
                      layoutId: seating.layoutId,
                      guestId,
                      tableId: table.id,
                      tableNumber: table.number,
                      places,
                    },
                    event.currentTarget,
                  );
                }}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-xs font-semibold enabled:hover:bg-secondary disabled:text-muted-foreground"
              >
                <MapPin aria-hidden="true" size={16} />
                {needsVerification
                  ? seating.checkingMembers
                    ? "בודקים שמות…"
                    : "רעננו את הרשימה להצגת המפה"
                  : "הצגה בסקיצה"}
              </button>
            </div>
            {details.length > 0 && (
              <ul className="mt-2 flex flex-wrap gap-2">
                {details.map((place, i) => (
                  <li
                    key={i}
                    className="min-w-0 break-words rounded-lg bg-card px-2 py-1 text-sm ring-1 ring-border"
                  >
                    {place.memberName}
                    {place.memberName && place.seatNumber !== null && " · "}
                    {place.seatNumber !== null &&
                      (place.seatNumber > table.capacity
                        ? "מושב מחוץ לקיבולת"
                        : `מושב ${place.seatNumber}`)}
                  </li>
                ))}
              </ul>
            )}
            {(table.overCapacity || table.invalidSeats) && (
              <p className="mt-1 text-xs text-destructive">
                יש חריגה בקיבולת או במספור המושבים. בדקו את השיבוץ לפני ההכוונה.
              </p>
            )}
          </div>
        );
      })}
    </section>
  );
}
