import { useRef, useState } from "react";
import { seatingTableLabel, type SeatingTable } from "@/lib/seating-domain";

type Props = {
  count: number;
  sourceId: string;
  tables: readonly SeatingTable[];
  occupied: ReadonlyMap<string, number>;
  disabled: boolean;
  onApply: (count: number, destination: string | null) => void;
};

/** Adjust only this unnamed block. Moving seats keeps the group's total unchanged. */
export function GroupPlacesEditor({ count, sourceId, tables, occupied, disabled, onApply }: Props) {
  const [open, setOpen] = useState(false);
  const [quantity, setQuantity] = useState("1");
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  function cancel() {
    setOpen(false);
    setQuantity("1");
    setTarget("");
    setError("");
    trigger.current?.focus();
  }
  const toggle = (
    <button
      ref={trigger}
      type="button"
      aria-expanded={open}
      disabled={disabled}
      onClick={open ? cancel : () => setOpen(true)}
      className="mt-2 min-h-11 rounded-lg border border-border bg-background px-3 text-sm font-medium disabled:opacity-50"
    >
      פיצול או פינוי מקומות
    </button>
  );
  if (!open) return <>{toggle}</>;
  const places = Number(quantity);
  const valid = Number.isSafeInteger(places) && places >= 1 && places < count;
  const otherTables = tables.filter((table) => table.id !== sourceId);
  const available = (table: SeatingTable) =>
    Math.max(0, table.capacity - (occupied.get(table.id) ?? 0));
  const selected = otherTables.find((table) => table.id === target);
  const unavailable = !!target && (!selected || selected.locked || available(selected) < places);
  return (
    <>
      {toggle}
      <form
        className="mt-2 grid min-w-0 gap-2 rounded-lg border border-border bg-background p-3 text-sm"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid || disabled || unavailable) return;
          try {
            onApply(places, target || null);
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : "לא ניתן לשנות את השיבוץ.");
          }
        }}
      >
        <label>
          מספר מקומות לשינוי
          <input
            type="number"
            inputMode="numeric"
            required
            min={1}
            max={count - 1}
            step={1}
            value={quantity}
            disabled={disabled}
            onChange={(event) => {
              setQuantity(event.target.value);
              setError("");
            }}
            className="mt-1 block min-h-11 w-full rounded-lg border border-border bg-card px-3 text-base"
          />
        </label>
        <label className="min-w-0">
          פעולה על המקומות
          <select
            className="mt-1 block min-h-11 w-full rounded-lg border border-border bg-card px-2"
            value={target}
            disabled={disabled}
            onChange={(event) => {
              setTarget(event.target.value);
              setError("");
            }}
          >
            <option value="">פינוי מקומות מהשיבוץ</option>
            {target && !selected && (
              <option value={target} disabled>
                שולחן היעד אינו זמין
              </option>
            )}
            {otherTables.map((table) => (
              <option
                key={table.id}
                value={table.id}
                disabled={table.locked || !available(table) || (valid && available(table) < places)}
              >
                {seatingTableLabel(table)} · {table.locked ? "נעול" : `פנויים ${available(table)}`}
              </option>
            ))}
          </select>
        </label>
        <p className="text-xs text-muted-foreground" role="status">
          {!valid
            ? `הזינו כמות שלמה בין 1 ל־${count - 1}. לפינוי השיבוץ כולו השתמשו בפעולת ההסרה.`
            : unavailable
              ? "בחרו שולחן זמין עם מספיק מקומות פנויים."
              : `אחרי השינוי יישארו בשיבוץ ${count - places} מתוך ${count} מקומות. ${
                  target
                    ? "סך המקומות של הקבוצה יישמר."
                    : "המקומות שיפונו יחזרו להיות זמינים לשיבוץ."
                } אישורי ההגעה לא ישתנו.`}
        </p>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            disabled={disabled || !valid || unavailable}
            className="min-h-11 rounded-lg bg-primary-deep px-3 font-medium text-white disabled:opacity-50"
          >
            {target ? "העברת מקומות" : "פינוי מקומות"}
          </button>
          <button
            type="button"
            className="min-h-11 rounded-lg border border-border px-3"
            onClick={cancel}
          >
            ביטול
          </button>
        </div>
      </form>
    </>
  );
}
