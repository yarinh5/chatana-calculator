import { useLayoutEffect, useRef, useState } from "react";
import { CalendarDays, Pencil } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/use-auth";
import { useWorkspace } from "@/hooks/useWorkspace";
import { formatDate } from "@/lib/payments";
import { parseDateISO } from "@/lib/task-domain";

export function WeddingDateControl({ editable }: { editable: boolean }) {
  const { user } = useAuth();
  const { activeWorkspace } = useWorkspace();
  if (!activeWorkspace) return null;
  const date = activeWorkspace.wedding_date;
  if (!editable || !user) {
    return date ? (
      <time dateTime={date} dir="ltr" className="text-sm tabular-nums">
        {formatDate(date)}
      </time>
    ) : null;
  }
  return <DateEditor key={`${user.id}:${activeWorkspace.event_id}`} date={date} />;
}

function DateEditor({ date }: { date: string | null }) {
  const { saveWeddingDate } = useWorkspace();
  const pending = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState<{ original: string | null; value: string } | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const title = date ? "עריכת תאריך החתונה" : "הגדרת תאריך החתונה";
  const changedElsewhere = draft && draft.original !== date;
  useLayoutEffect(() => () => pending.current?.abort(), []);

  async function save(next: string | null) {
    if (!draft || pending.current || changedElsewhere || draft.original === next) return;
    if (next !== null && !parseDateISO(next)) {
      setError("בחרו תאריך תקין בלוח השנה.");
      return;
    }
    if (
      next === null &&
      !window.confirm("להסיר את התאריך גם מההזמנות הקיימות? מועדי המשימות יישמרו.")
    )
      return;
    const request = new AbortController();
    pending.current = request;
    setSaving(true);
    setError("");
    try {
      const saved = await saveWeddingDate(draft.original, next, request.signal);
      if (request.signal.aborted) return;
      if (!saved) {
        setError("התאריך או ההרשאות השתנו. סגרו את החלון ובדקו את המועד העדכני לפני עריכה נוספת.");
        return;
      }
      setDraft(null);
      toast.success(next ? "תאריך החתונה נשמר" : "תאריך החתונה הוסר");
    } catch {
      if (!request.signal.aborted) setError("לא הצלחנו לאמת את השמירה. בדקו את החיבור ונסו שוב.");
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setSaving(false);
    }
  }

  return (
    <Dialog
      open={!!draft}
      onOpenChange={(open) => {
        if (pending.current) return;
        setError("");
        setDraft(open ? { original: date, value: date ?? "" } : null);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" className="min-h-10 rounded-xl bg-card px-3" aria-label={title}>
          <CalendarDays aria-hidden="true" className="text-rose" />
          {date ? (
            <>
              <time dateTime={date} dir="ltr" className="tabular-nums">
                {formatDate(date)}
              </time>
              <Pencil aria-hidden="true" className="text-muted-foreground" />
            </>
          ) : (
            title
          )}
        </Button>
      </DialogTrigger>
      {draft && (
        <DialogContent
          dir="rtl"
          className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-2xl text-right sm:rounded-2xl [&>button]:hidden"
        >
          <div className="space-y-2">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              המועד יופיע גם בקישורים שכבר שיתפתם לאישור הגעה. תאריכי המשימות והתשלומים הקיימים
              יישארו כפי שקבעתם.
            </DialogDescription>
          </div>
          <form
            className="min-w-0 space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save(draft.value);
            }}
          >
            <label className="block text-sm font-semibold">
              תאריך החתונה
              <Input
                type="date"
                dir="ltr"
                className="mt-2 h-11 min-w-0"
                required
                disabled={saving}
                value={draft.value}
                onChange={(event) => {
                  setDraft({ ...draft, value: event.target.value });
                  setError("");
                }}
              />
            </label>
            {(changedElsewhere || error) && (
              <p role="alert" className="text-sm text-destructive">
                {changedElsewhere
                  ? "התאריך השתנה בזמן העריכה. סגרו את החלון ובדקו את המועד העדכני."
                  : error}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                className="min-h-10"
                disabled={
                  saving || !!changedElsewhere || !draft.value || draft.value === draft.original
                }
              >
                {saving ? "שומרים…" : "שמירת תאריך"}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-10"
                disabled={saving}
                onClick={() => setDraft(null)}
              >
                ביטול
              </Button>
              {draft.original && (
                <Button
                  type="button"
                  variant="link"
                  className="min-h-10 px-1 text-destructive"
                  disabled={saving || !!changedElsewhere}
                  onClick={() => void save(null)}
                >
                  הסרת תאריך
                </Button>
              )}
            </div>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}
