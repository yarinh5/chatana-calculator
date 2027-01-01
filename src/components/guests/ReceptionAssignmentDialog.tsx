import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { Guest } from "@/hooks/useGuests";
import type { AssignReceptionPlaces } from "@/hooks/useActiveSeatingLayout";
import { receptionTableChoices, type ReceptionTarget } from "@/lib/reception-assignment";
import { seatingTableLabel } from "@/lib/seating-domain";
import { receptionSeatWarning } from "@/lib/wedding-day";
import type { ReceptionSeating } from "./ReceptionSeating";

export function ReceptionAssignmentDialog({
  target,
  guest,
  confirmed,
  seating,
  onAssign,
  onRetryAccess,
  onClose,
  restoreFocus,
}: {
  target: ReceptionTarget & { remaining: number };
  guest: Guest;
  confirmed: number | undefined;
  seating: ReceptionSeating;
  onAssign?: AssignReceptionPlaces;
  onRetryAccess?: () => Promise<void>;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const [tableId, setTableId] = useState("");
  const [amount, setAmount] = useState(String(target.remaining));
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<"unverified" | "conflict" | "forbidden" | null>(null);
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Never switch to a newer draft under an operator's open selection.
  const current =
    seating.kind === "ready" &&
    target.layoutId === seating.layoutId &&
    target.version === seating.version &&
    target.groupSize === guest.group_size
      ? seating
      : null;
  const plan = current?.plan;
  const choices = useMemo(() => (plan ? receptionTableChoices(plan) : []), [plan]);
  const table = choices.find((row) => row.id === tableId);
  const available = choices.some((row) => !row.locked && row.free > 0);
  const maximum = Math.min(target.remaining, table?.free ?? target.remaining);
  const count = Number(amount);
  const valid = Number.isSafeInteger(count) && count > 0 && count <= maximum;
  const seatWarning =
    valid && receptionSeatWarning(target.groupSize - target.remaining + count, confirmed);
  const split = current?.byGuestId[guest.id]?.some((row) => row.id !== tableId);
  const conflict =
    failure === "conflict" ||
    (!current && (seating.kind === "ready" || seating.kind === "no_layout"));
  const blocked =
    !onAssign ||
    !!onRetryAccess ||
    saving ||
    !current ||
    !table ||
    !valid ||
    table.locked ||
    conflict ||
    failure === "forbidden";

  async function submit() {
    if (blocked || pending.current || !onAssign) return;
    pending.current = true;
    setSaving(true);
    setFailure(null);
    try {
      const result = await onAssign({ ...target, tableId, count });
      if (!mounted.current) return;
      if (result === "saved" || result === "saved_stale") {
        if (result === "saved") toast.success("השיבוץ נשמר בסקיצה הפעילה");
        else toast.warning("השיבוץ נשמר. רעננו את הרשימה ובדקו את הסקיצה העדכנית לפני ההכוונה.");
        onClose();
      } else setFailure(result);
    } catch {
      if (mounted.current) setFailure("unverified");
    } finally {
      pending.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending.current) onClose();
      }}
    >
      <DialogContent
        dir="rtl"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
        className="max-h-[92dvh] w-[calc(100%-1.5rem)] gap-4 overflow-y-auto rounded-2xl p-5"
      >
        <DialogTitle className="break-words px-7 text-center font-display text-xl">
          שיבוץ לשולחן · {guest.full_name}
        </DialogTitle>
        <DialogDescription className="text-center">
          הקצאת מקומות לקבוצה בסקיצה הפעילה. השיבוץ אינו מסמן הגעה.
        </DialogDescription>
        {onRetryAccess ? (
          <div className="space-y-3">
            <p role="alert">
              לא הצלחנו לטעון את מצב המנוי. השיבוץ מושהה עד לאימות חוזר. הבחירה נשארת בחלון הזה.
            </p>
            <Button
              className="min-h-11"
              variant="outline"
              disabled={saving}
              onClick={() => void onRetryAccess()}
            >
              בדיקה חוזרת של המנוי
            </Button>
          </div>
        ) : saving && !current ? (
          <p role="status">בודקים את השיבוץ שנשמר…</p>
        ) : failure === "forbidden" ? (
          <p role="alert">אין הרשאה לערוך את ההושבה. רעננו את הקבלה.</p>
        ) : conflict ? (
          <p role="alert">
            הסקיצה השתנתה בעמדה אחרת או שפרטי הקבוצה השתנו. סגרו ובדקו את השיבוץ העדכני לפני בחירה
            חוזרת.
          </p>
        ) : !current ? (
          <p role="status">
            {seating.kind === "loading"
              ? "בודקים את הסקיצה…"
              : "לא ניתן לאמת את השיבוץ כעת. סגרו ורעננו את הקבלה."}
          </p>
        ) : (
          <>
            <p className="break-words rounded-xl bg-secondary/50 px-3 py-2 text-sm">
              {current.layoutName} · נותרו לשיבוץ {target.remaining} מתוך {target.groupSize}
            </p>
            <label className="grid min-w-0 gap-1 text-sm font-medium">
              שולחן
              <select
                value={tableId}
                disabled={saving || !available}
                onChange={(e) => {
                  setTableId(e.target.value);
                  setFailure(null);
                }}
                className="min-h-11 w-full min-w-0 rounded-xl border border-input bg-background px-2"
              >
                <option value="" disabled>
                  בחרו שולחן
                </option>
                {choices.map((row) => (
                  <option key={row.id} value={row.id} disabled={row.locked || row.free === 0}>
                    {seatingTableLabel(row)} ·{" "}
                    {row.locked
                      ? "נעול"
                      : row.free === 0
                        ? "מלא"
                        : row.free === 1
                          ? "מקום פנוי אחד"
                          : `${row.free} מתוך ${row.capacity} פנויים`}
                  </option>
                ))}
              </select>
            </label>
            {!available ? (
              <p role="status" className="text-sm">
                אין שולחן פנוי לעריכה. בדקו את הקיבולת והנעילות בסקיצת האולם.
              </p>
            ) : (
              <label className="grid min-w-0 gap-1 text-sm font-medium">
                כמה מקומות להוסיף?
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={maximum}
                  value={amount}
                  disabled={saving}
                  aria-invalid={!valid}
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setFailure(null);
                  }}
                  className="min-h-11 w-full rounded-xl border border-input bg-background px-3"
                />
              </label>
            )}
            {available && !valid && (
              <p role="alert" className="text-sm text-destructive">
                בחרו מספר שלם בין 1 ל־{maximum} לפי המקומות הפנויים והיתרה בקבוצה.
              </p>
            )}
            {table && valid && (
              <div
                role="status"
                className="break-words rounded-xl border border-border p-3 text-sm"
              >
                תפוסה אחרי השיבוץ · {table.capacity - table.free + count} מתוך {table.capacity}{" "}
                מקומות
                {seatWarning && (
                  <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 font-medium text-amber-950">
                    {seatWarning}
                  </p>
                )}
                {split && (
                  <p className="mt-1 font-medium">
                    הקבוצה תשב בכמה שולחנות. השיבוצים הקיימים יישמרו.
                  </p>
                )}
                {count < target.remaining && (
                  <p className="mt-1">מקומות שיישארו לשיבוץ בקבוצה · {target.remaining - count}</p>
                )}
              </div>
            )}
            {failure === "unverified" && (
              <p role="alert" className="text-sm text-destructive">
                לא הצלחנו לאמת את השיבוץ. בדקו את הקבוצה לפני ניסיון נוסף.
              </p>
            )}
          </>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-11 flex-1"
            disabled={blocked}
            aria-busy={saving}
            onClick={() => void submit()}
          >
            {saving && (
              <Loader2
                aria-hidden="true"
                className="size-4 animate-spin motion-reduce:animate-none"
              />
            )}
            שמירת שיבוץ
          </Button>
          <Button className="min-h-11" variant="outline" disabled={saving} onClick={onClose}>
            סגירה
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
