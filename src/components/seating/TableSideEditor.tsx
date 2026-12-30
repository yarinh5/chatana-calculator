import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  isSeatDistribution,
  seatSideRanges,
  SIDE_LABELS,
  TABLE_SIDES,
  type SeatingTable,
  type SeatsBySide,
} from "@/lib/seating-domain";

type Props = {
  table: SeatingTable;
  disabled: boolean;
  occupied: number;
  highestSeat: number;
  onApply: (capacity: number, sides: SeatsBySide | null) => void;
};

function asCount(value: string) {
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

function initialFields(table: SeatingTable) {
  const { capacity, seatsBySide } = table;
  return {
    capacity: String(capacity),
    top: String(seatsBySide?.top ?? Math.ceil(capacity / 2)),
    right: String(seatsBySide?.right ?? 0),
    bottom: String(seatsBySide?.bottom ?? Math.floor(capacity / 2)),
    left: String(seatsBySide?.left ?? 0),
  };
}

export function TableSideEditor({ table, disabled, occupied, highestSeat, onApply }: Props) {
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState(() => initialFields(table));
  const capacity = asCount(fields.capacity);
  const sides = {
    top: asCount(fields.top),
    right: asCount(fields.right),
    bottom: asCount(fields.bottom),
    left: asCount(fields.left),
  };
  const sum = TABLE_SIDES.reduce((total, side) => total + sides[side], 0);
  const complete = Number.isSafeInteger(sum) && capacity >= 1 && capacity <= 2147483647;
  const valid = complete && isSeatDistribution(sides, capacity);
  const current = table.seatsBySide;
  function input(side: keyof typeof fields) {
    const label = side === "capacity" ? "קיבולת השולחן" : SIDE_LABELS[side];
    return (
      <label className="flex min-w-0 flex-col gap-1 text-center text-sm font-medium" dir="rtl">
        {label}
        <input
          inputMode="numeric"
          type="text"
          dir="ltr"
          value={fields[side]}
          className="h-11 w-full min-w-0 rounded-lg border border-border bg-background px-1 text-center text-base tabular-nums focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
          onChange={(event) => setFields({ ...fields, [side]: event.target.value })}
        />
      </label>
    );
  }
  function apply(next: SeatsBySide | null) {
    if (disabled || (next && !valid)) return;
    onApply(next ? capacity : table.capacity, next);
    setOpen(false);
  }

  return (
    <div className="space-y-2">
      {current && (
        <p className="text-sm" aria-label="טווחי מושבים לפי צלע">
          חלוקה לפני סיבוב
          {seatSideRanges(current).map(({ side, label, first, last }) => (
            <span key={side} className="inline-block">
              {" · "}
              {label} <bdi dir="ltr">{first === last ? first : `${first}–${last}`}</bdi>
            </span>
          ))}
        </p>
      )}
      <Dialog
        open={open && !disabled}
        onOpenChange={(next) => {
          if (next) setFields(initialFields(table));
          setOpen(next);
        }}
      >
        <DialogTrigger
          disabled={disabled}
          className="min-h-11 w-full rounded-lg border border-border px-3 text-sm font-semibold hover:bg-secondary disabled:opacity-50"
        >
          {current ? "עריכת חלוקה וקיבולת" : "חלוקת מושבים לפי צלע"}
        </DialogTrigger>
        <DialogContent
          dir="rtl"
          onKeyDown={(event) => event.stopPropagation()}
          className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-2xl p-5"
        >
          <DialogTitle className="pr-7 text-right">חלוקת מושבים · שולחן {table.number}</DialogTitle>
          <DialogDescription>
            המספור מתחיל למעלה משמאל וממשיך בכיוון השעון, לפני סיבוב השולחן. לצלע ריקה הזינו 0.
          </DialogDescription>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              apply(sides);
            }}
          >
            <div
              dir="ltr"
              className="grid grid-cols-[1fr_1.75fr_1fr] items-center gap-2 rounded-xl bg-secondary/40 p-3"
            >
              <div className="col-start-2">{input("top")}</div>
              <div className="col-start-1">{input("left")}</div>
              <div className="rounded-xl border border-primary/30 bg-card p-2">
                {input("capacity")}
              </div>
              {input("right")}
              <div className="col-start-2">{input("bottom")}</div>
            </div>
            <p
              role="status"
              className={valid ? "text-sm font-medium" : "text-sm font-medium text-destructive"}
            >
              {!complete
                ? "הזינו מספרים שלמים מ־0 ומעלה וקיבולת חיובית."
                : valid
                  ? `כל ${capacity} המקומות חולקו`
                  : sum < capacity
                    ? `נותרו לחלוקה עוד ${capacity - sum} מקומות`
                    : `יש להסיר ${sum - capacity} מקומות כדי להתאים לקיבולת`}
            </p>
            {occupied > 0 && (
              <p className="text-sm text-muted-foreground">
                מספרי המושבים של האורחים נשמרים. המיקום שלהם סביב השולחן עשוי להשתנות.
                {valid && Math.max(occupied, highestSeat) > capacity && (
                  <strong className="block text-destructive">
                    יש שיבוצים מחוץ לקיבולת החדשה שידרשו תיקון.
                  </strong>
                )}
              </p>
            )}
            <button
              type="submit"
              disabled={!valid || disabled}
              className="min-h-11 w-full rounded-xl bg-primary px-3 font-semibold text-primary-foreground disabled:opacity-50"
            >
              החלת החלוקה בסקיצה
            </button>
            {current && (
              <button
                type="button"
                onClick={() => apply(null)}
                className="min-h-11 w-full text-sm font-medium underline"
              >
                חזרה לחלוקה אוטומטית עם {table.capacity} מקומות
              </button>
            )}
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
