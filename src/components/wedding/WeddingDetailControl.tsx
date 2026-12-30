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
import { containsPersonalRsvpLink } from "@/lib/rsvp-campaign";

type EventField = "event_name" | "wedding_date";

export function WeddingDetailControl({
  field,
  editable,
}: {
  field: EventField;
  editable: boolean;
}) {
  const { user } = useAuth();
  const { activeWorkspace } = useWorkspace();
  if (!activeWorkspace) return null;
  const value = activeWorkspace[field];
  if (!editable || !user) {
    if (field === "event_name")
      return <bdi className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{value}</bdi>;
    return value ? (
      <time dateTime={value} dir="ltr" className="text-sm tabular-nums">
        {formatDate(value)}
      </time>
    ) : null;
  }
  return (
    <DetailEditor
      key={`${user.id}:${activeWorkspace.event_id}:${field}`}
      field={field}
      value={value}
    />
  );
}

function DetailEditor({ field, value }: { field: EventField; value: string | null }) {
  const { saveEventDetail } = useWorkspace();
  const pending = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState<{ original: string | null; value: string } | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const isDate = field === "wedding_date";
  const title = isDate ? (value ? "עריכת תאריך החתונה" : "הגדרת תאריך החתונה") : "עריכת שם האירוע";
  const changedElsewhere = draft && draft.original !== value;
  const hasPrivateLink = !isDate && !!draft && containsPersonalRsvpLink(draft.value);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  async function save(next: string | null) {
    if (!draft || pending.current || changedElsewhere || hasPrivateLink || draft.original === next)
      return;
    if (!isDate && !next?.trim()) {
      setError("הזינו את שם האירוע שיוצג לאורחים.");
      return;
    }
    if (isDate && next !== null && !parseDateISO(next)) {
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
      const saved = await saveEventDetail(field, draft.original, next, request.signal);
      if (request.signal.aborted) return;
      if (!saved) {
        setError("פרטי האירוע או ההרשאות השתנו. סגרו את החלון ובדקו את הפרטים לפני עריכה נוספת.");
        return;
      }
      setDraft(null);
      toast.success(!isDate ? "שם האירוע נשמר" : next ? "תאריך החתונה נשמר" : "תאריך החתונה הוסר");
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
        setDraft(open ? { original: value, value: value ?? "" } : null);
      }}
    >
      <DialogTrigger asChild>
        {isDate ? (
          <Button variant="outline" className="min-h-10 rounded-xl bg-card px-3" aria-label={title}>
            <CalendarDays aria-hidden="true" className="text-rose" />
            {value ? (
              <>
                <time dateTime={value} dir="ltr" className="tabular-nums">
                  {formatDate(value)}
                </time>
                <Pencil aria-hidden="true" className="text-muted-foreground" />
              </>
            ) : (
              title
            )}
          </Button>
        ) : (
          <Button
            variant="ghost"
            className="h-auto min-h-10 max-w-full whitespace-normal px-1 text-right text-muted-foreground"
            aria-label={title}
          >
            <bdi className="min-w-0 [overflow-wrap:anywhere]">{value?.trim() || "שם האירוע"}</bdi>
            <Pencil aria-hidden="true" className="text-rose" />
          </Button>
        )}
      </DialogTrigger>
      {draft && (
        <DialogContent
          dir="rtl"
          className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-2xl text-right sm:rounded-2xl [&>button]:hidden"
        >
          <div className="space-y-2">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {isDate
                ? "המועד יופיע גם בקישורים שכבר שיתפתם לאישור הגעה. תאריכי המשימות והתשלומים הקיימים יישארו כפי שקבעתם."
                : "השם יופיע בכותרת ההזמנה, גם בקישורים שכבר שיתפתם, ובמפת ההושבה להדפסה. בחרו שם שתשמחו להציג לאורחים."}
            </DialogDescription>
          </div>
          <form
            className="min-w-0 space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save(draft.value.trim());
            }}
          >
            <label className="block text-sm font-semibold">
              {isDate ? "תאריך החתונה" : "שם האירוע"}
              <Input
                type={isDate ? "date" : "text"}
                dir={isDate ? "ltr" : "auto"}
                placeholder={isDate ? undefined : "החתונה של נועה ועמית"}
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
            {hasPrivateLink && (
              <p role="alert" className="text-sm text-destructive">
                שם האירוע גלוי לכל האורחים. הסירו ממנו את הקישור האישי או את קוד ההזמנה.
              </p>
            )}
            {!hasPrivateLink && (changedElsewhere || error) && (
              <p role="alert" className="text-sm text-destructive">
                {changedElsewhere
                  ? "פרטי האירוע השתנו בזמן העריכה. סגרו את החלון ובדקו את הפרטים המעודכנים."
                  : error}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                className="min-h-10"
                disabled={
                  saving ||
                  hasPrivateLink ||
                  !!changedElsewhere ||
                  !draft.value.trim() ||
                  draft.value.trim() === draft.original
                }
              >
                {saving ? "שומרים…" : isDate ? "שמירת תאריך" : "שמירת שם"}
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
              {isDate && draft.original && (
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
