import { useLayoutEffect, useRef, useState } from "react";
import { History, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import {
  campaignTime,
  validCampaignHistory,
  validCampaignStatus,
  type CampaignHistoryEntry,
} from "@/lib/campaign-review";

type Props = { eventId: string; canEdit: boolean };

const stages = {
  queued: "בתור",
  sent: "נשלחו",
  delivered: "נמסרו",
  read: "נקראו",
  failed: "נכשלו",
  cancelled: "בוטלו",
} as const;

const blockingReasons = {
  draft: "הטיוטה השתנתה. התזמון הקודם לא יבוצע.",
  expired: "חלון הביצוע הסתיים.",
  access: "נדרשים מנוי פעיל והרשאות מתאימות לביצוע.",
  recipients: "פרטי נמען, קישור או תשובה להזמנה השתנו. הקמפיין לא יישלח כל עוד יש אי־התאמה.",
} as const;

export function CampaignHistory(props: Props) {
  const { user } = useAuth();
  return (
    user && <CampaignList key={[user.id, props.eventId, props.canEdit].join(":")} {...props} />
  );
}

function CampaignList({ eventId, canEdit }: Props) {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<CampaignHistoryEntry[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function request(entry?: CampaignHistoryEntry) {
    if (inFlight.current || !mounted.current) return;
    if (
      entry &&
      (!canEdit || confirming !== entry.quoteId || entry.status.claimed || entry.status.cancelled)
    )
      return;
    inFlight.current = true;
    setOpen(true);
    setBusy(true);
    setError("");
    setConfirming(null);
    try {
      const body = entry
        ? { action: "cancel", eventId, draftVersion: entry.draftVersion, quoteId: entry.quoteId }
        : { action: "history", eventId };
      const response = await supabase.functions.invoke("rsvp-campaign-review", { body });
      if (!mounted.current) return;
      if (response.error) throw response.error;
      if (entry) {
        const status: unknown = response.data?.status;
        if (
          !validCampaignStatus(status) ||
          !status.cancelled ||
          status.claimed ||
          status.recipients !== entry.status.recipients ||
          status.scheduledAtMs !== entry.status.scheduledAtMs ||
          status.counts.cancelled !== status.recipients
        )
          throw Error("Cancellation not verified");
        setEntries((current) =>
          current.map((item) =>
            item.quoteId === entry.quoteId ? { ...item, status, blockedBy: null } : item,
          ),
        );
      } else {
        const history: unknown = response.data?.history;
        if (!validCampaignHistory(history)) throw Error("History unavailable");
        setEntries(history);
      }
    } catch {
      if (!mounted.current) return;
      // An interrupted cancellation may already have committed. Require a fresh read.
      setEntries([]);
      setError(
        entry
          ? "לא ניתן לאמת את הביטול. רעננו את המצב כדי לבדוק אם הביצוע כבר התחיל או שהתזמון בוטל."
          : "לא הצלחנו לטעון את הקמפיינים. בדקו את החיבור וההרשאות ונסו לרענן.",
      );
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  if (!open)
    return (
      <Button variant="outline" onClick={() => void request()}>
        <History aria-hidden size={16} />
        מעקב קמפיינים
      </Button>
    );

  return (
    <section
      dir="rtl"
      aria-label="מעקב קמפיינים"
      aria-busy={busy}
      className="space-y-3 rounded-2xl bg-card p-4 text-sm ring-1 ring-border"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold">מעקב קמפיינים</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void request()}>
            <RefreshCw size={15} aria-hidden />
            רענון מצב
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              setEntries([]);
              setConfirming(null);
            }}
          >
            סגירה
          </Button>
        </div>
      </div>
      <p className="text-muted-foreground">
        סביבת בדיקה בלבד · כאן מופיעים הקמפיינים שאישרתם בחשבון הזה. מצב ההודעה מוצג בנפרד מתשובת
        האורח.
      </p>
      {busy && <p role="status">בודקים את מצב הקמפיינים…</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {!busy && !error && !entries.length && <p>עדיין לא אישרתם קמפיינים לאירוע הזה.</p>}
      {entries.map((entry) => {
        const { status, quoteId } = entry;
        const label = status.claimed
          ? status.cancelled
            ? "המשך הביצוע נעצר"
            : "הביצוע התחיל"
          : status.cancelled
            ? "בוטל"
            : entry.blockedBy
              ? "הביצוע חסום"
              : "ממתין לביצוע";
        return (
          <article key={quoteId} className="space-y-3 rounded-xl border border-border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">
                <bdi>{campaignTime(status.scheduledAtMs)}</bdi> · שעון ישראל
              </h3>
              <span
                role="status"
                className="rounded-full bg-secondary px-3 py-1 text-xs font-medium"
              >
                {label}
              </span>
            </div>
            <p>
              {entry.senderSource === "central" ? "המספר העסקי של המערכת" : "המספר העסקי של הזוג"} ·{" "}
              {status.recipients} קבוצות · גרסת טיוטה {entry.draftVersion}
            </p>
            {entry.blockedBy && (
              <p className="rounded-lg bg-secondary p-3">
                {blockingReasons[entry.blockedBy]}
                {canEdit && " אפשר לבטל את התזמון כדי לשחרר את המכסה."}
              </p>
            )}
            <dl className="grid grid-cols-3 gap-2 sm:grid-cols-6">
              {Object.entries(stages).map(([key, title]) => (
                <div key={key} className="rounded-lg bg-muted/60 p-2 text-center">
                  <dt className="text-xs text-muted-foreground">{title}</dt>
                  <dd className="font-semibold tabular-nums">
                    {status.counts[key as keyof typeof stages]}
                  </dd>
                </div>
              ))}
            </dl>
            {status.attempts > status.recipients && (
              <p className="text-xs text-muted-foreground">
                סה״כ {status.attempts} ניסיונות. הסיכום כולל את הניסיון האחרון לכל קבוצה.
              </p>
            )}
            {canEdit &&
              !status.claimed &&
              !status.cancelled &&
              (confirming === quoteId ? (
                <div className="space-y-2 rounded-lg bg-secondary p-3">
                  <p>לבטל את התזמון לכל הקבוצות בקמפיין הזה? הטיוטה תישמר.</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={busy}
                      onClick={() => void request(entry)}
                    >
                      אישור ביטול
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => setConfirming(null)}
                    >
                      שמירת התזמון
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setConfirming(quoteId)}
                >
                  ביטול תזמון
                </Button>
              ))}
          </article>
        );
      })}
    </section>
  );
}
