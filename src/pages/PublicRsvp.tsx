import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { Check, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { RsvpReplyConflict } from "@/components/rsvp/RsvpReplyConflict";
import { supabase } from "@/integrations/supabase/client";
import {
  RSVP_STATUS_LABELS,
  expectedRsvpReply,
  formatWeddingDate,
  invitationTitle,
  getConfirmedCountForStatus,
  validateConfirmedCount,
  type PublicRsvp,
  type RsvpStatus,
} from "@/lib/rsvp";

type PublicDraft = {
  status: RsvpStatus;
  confirmedCount: number | null;
  note: string;
  dietaryNotes: string;
};

export default function PublicRsvp() {
  const { token } = useParams();
  const [rsvp, setRsvp] = useState<PublicRsvp | null>(null);
  const [draft, setDraft] = useState<PublicDraft | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<PublicDraft | null>(null);
  const [conflict, setConflict] = useState(false);
  const requestIdRef = useRef(0);
  const tokenVersionRef = useRef(0);
  const submitInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  const loadRsvp = useCallback(
    async ({ hydrateDraft }: { hydrateDraft: boolean }) => {
      const currentToken = token;
      const requestId = ++requestIdRef.current;
      if (!currentToken) {
        setRsvp(null);
        setDraft(null);
        setError(null);
        setLoading(false);
        return null;
      }

      setLoading(true);
      setError(null);
      try {
        const { data, error: rpcError } = await supabase.rpc("get_public_rsvp", {
          _token: currentToken,
        });
        if (rpcError) throw rpcError;
        const nextRsvp = data?.[0] ?? null;
        if (!mountedRef.current || requestId !== requestIdRef.current) return null;

        setRsvp(nextRsvp);
        if (hydrateDraft) {
          setConflict(false);
          setDraft(
            nextRsvp
              ? {
                  status: nextRsvp.status,
                  confirmedCount: nextRsvp.confirmed_count,
                  note: nextRsvp.note ?? "",
                  dietaryNotes: nextRsvp.dietary_notes ?? "",
                }
              : null,
          );
        }
        return nextRsvp;
      } catch (caught) {
        if (mountedRef.current && requestId === requestIdRef.current) {
          setError(caught instanceof Error ? caught : new Error("RSVP_LOAD_FAILED"));
        }
        return null;
      } finally {
        if (mountedRef.current && requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [token],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      tokenVersionRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestIdRef.current += 1;
    tokenVersionRef.current += 1;
    submitInFlightRef.current = false;
    setRsvp(null);
    setDraft(null);
    setSaved(null);
    setConflict(false);
    setError(null);
    setSaving(false);
    void loadRsvp({ hydrateDraft: true });
  }, [loadRsvp]);

  const retry = useCallback(() => {
    void loadRsvp({ hydrateDraft: true });
  }, [loadRsvp]);

  const refreshAfterSubmit = useCallback(async () => {
    const latest = await loadRsvp({ hydrateDraft: false });
    if (!latest) return;
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            status: latest.status,
            confirmedCount: latest.confirmed_count,
            note: latest.note ?? "",
            dietaryNotes: latest.dietary_notes ?? "",
          }
        : prev,
    );
  }, [loadRsvp]);

  useEffect(() => {
    if (!rsvp) {
      setDraft(null);
    }
  }, [rsvp]);

  const validation = useMemo(() => {
    if (!draft || !rsvp) return null;
    return validateConfirmedCount(draft.status, rsvp.group_size, draft.confirmedCount);
  }, [draft, rsvp]);
  const isResponseStatus =
    draft?.status === "confirmed" ||
    draft?.status === "declined" ||
    draft?.status === "partially_confirmed";

  const submit = async () => {
    const currentToken = token;
    if (
      !currentToken ||
      !rsvp ||
      !draft ||
      !rsvp.can_submit ||
      conflict ||
      validation ||
      saving ||
      submitInFlightRef.current
    ) {
      return;
    }
    const confirmedCount = getConfirmedCountForStatus(
      draft.status,
      rsvp.group_size,
      draft.confirmedCount,
    );
    if (confirmedCount === null) {
      toast.error("בחרו האם אתם מגיעים");
      return;
    }
    const submitTokenVersion = tokenVersionRef.current;
    submitInFlightRef.current = true;
    setSaving(true);
    try {
      const { data, error } = await supabase.rpc("submit_public_rsvp_if_current", {
        _expected: expectedRsvpReply(rsvp, rsvp.rsvp_collect_dietary),
        _confirmed_count: confirmedCount,
        _dietary_notes: rsvp.rsvp_collect_dietary ? draft.dietaryNotes : undefined,
        _note: draft.note,
        _token: currentToken,
      });
      const savedRow = data?.[0];
      if (!mountedRef.current || submitTokenVersion !== tokenVersionRef.current) return;
      if (error?.message === "RSVP_REPLY_CHANGED") {
        setConflict(true);
        setSaved(null);
        return;
      }
      if (error || !savedRow || data.length !== 1 || savedRow.confirmed_count !== confirmedCount) {
        toast.error("לא הצלחנו לשמור את אישור ההגעה");
        return;
      }
      const savedDraft = {
        status: savedRow.status,
        confirmedCount: savedRow.confirmed_count,
        note: savedRow.note ?? "",
        dietaryNotes: savedRow.dietary_notes ?? "",
      };
      setRsvp({ ...rsvp, ...savedRow });
      setDraft(savedDraft);
      setSaved(savedDraft);
      toast.success("אישור ההגעה נשמר");
      await refreshAfterSubmit();
    } catch {
      if (mountedRef.current && submitTokenVersion === tokenVersionRef.current) {
        toast.error("לא הצלחנו לשמור את אישור ההגעה");
      }
    } finally {
      if (submitTokenVersion === tokenVersionRef.current) {
        submitInFlightRef.current = false;
      }
      if (mountedRef.current && submitTokenVersion === tokenVersionRef.current) {
        setSaving(false);
      }
    }
  };

  if (loading && !rsvp) {
    return <PublicState title="טוען את ההזמנה" loading />;
  }

  if (error && !rsvp) {
    return (
      <PublicState
        title="לא הצלחנו לטעון את הקישור"
        text="אפשר לנסות שוב בעוד רגע."
        action={retry}
      />
    );
  }

  if (!rsvp || !draft) {
    return (
      <PublicState
        title="הקישור אינו זמין או שפג תוקפו"
        text="אם נראה שזו טעות, בקשו קישור חדש מהמארחים."
      />
    );
  }

  const formDisabled = !rsvp.can_submit || saving || conflict;
  return (
    <div className="min-h-screen bg-background px-4 py-6" dir="rtl">
      <main className="mx-auto max-w-xl">
        <section className="rounded-2xl bg-card p-5 shadow-sm ring-1 ring-border sm:p-7">
          <div className="text-center">
            <p className="text-sm text-muted-foreground">{formatWeddingDate(rsvp.wedding_date)}</p>
            <h1 className="mt-1 font-display text-3xl text-foreground [overflow-wrap:anywhere]">
              <bdi>{invitationTitle(rsvp.event_name)}</bdi>
            </h1>
            <p className="mt-3 text-sm text-muted-foreground">
              הזמנה עבור <span className="font-semibold text-foreground">{rsvp.guest_name}</span> ·{" "}
              {rsvp.group_size} מוזמנים
            </p>
          </div>

          {!rsvp.can_submit && (
            <div className="mt-5 rounded-xl border border-gold/30 bg-gold/10 p-3 text-sm">
              לא ניתן לעדכן את האישור כרגע. המידע הקיים נשמר.
            </div>
          )}

          {saved && (
            <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
              נשמר: {RSVP_STATUS_LABELS[saved.status]}
              {saved.confirmedCount !== null ? ` · ${saved.confirmedCount} מגיעים` : ""}
            </div>
          )}

          <div className="mt-6 space-y-4">
            <div className="grid gap-2 sm:grid-cols-3">
              <Choice
                label="מגיעים"
                active={draft.status === "confirmed"}
                disabled={formDisabled}
                onClick={() =>
                  setDraft((prev) =>
                    prev ? { ...prev, status: "confirmed", confirmedCount: rsvp.group_size } : prev,
                  )
                }
              />
              <Choice
                label="לא מגיעים"
                active={draft.status === "declined"}
                disabled={formDisabled}
                onClick={() =>
                  setDraft((prev) =>
                    prev ? { ...prev, status: "declined", confirmedCount: 0 } : prev,
                  )
                }
              />
              <Choice
                label="חלקית"
                active={draft.status === "partially_confirmed"}
                disabled={formDisabled || rsvp.group_size <= 1}
                onClick={() =>
                  setDraft((prev) =>
                    prev ? { ...prev, status: "partially_confirmed", confirmedCount: 1 } : prev,
                  )
                }
              />
            </div>

            {draft.status === "partially_confirmed" && (
              <label className="block text-sm font-medium">
                כמה מגיעים?
                <input
                  type="number"
                  min={1}
                  aria-invalid={!!validation}
                  aria-describedby={validation ? "partial-count-error" : undefined}
                  max={Math.max(rsvp.group_size - 1, 1)}
                  value={draft.confirmedCount ?? ""}
                  disabled={formDisabled}
                  onChange={(event) =>
                    setDraft((prev) =>
                      prev ? { ...prev, confirmedCount: Number(event.target.value) || null } : prev,
                    )
                  }
                  className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
                />
              </label>
            )}
            {validation && (
              <p id="partial-count-error" role="alert" className="text-sm text-destructive">
                {validation}
              </p>
            )}

            <label className="block text-sm font-medium">
              הערה למארחים
              <textarea
                value={draft.note}
                disabled={formDisabled}
                onChange={(event) =>
                  setDraft((prev) => (prev ? { ...prev, note: event.target.value } : prev))
                }
                maxLength={1000}
                className="mt-1 min-h-24 w-full rounded-xl border border-input bg-background p-3"
              />
            </label>

            {rsvp.rsvp_collect_dietary && (
              <label className="block text-sm font-medium">
                הערות תזונתיות
                <textarea
                  value={draft.dietaryNotes}
                  disabled={formDisabled}
                  onChange={(event) =>
                    setDraft((prev) =>
                      prev ? { ...prev, dietaryNotes: event.target.value } : prev,
                    )
                  }
                  maxLength={1000}
                  className="mt-1 min-h-24 w-full rounded-xl border border-input bg-background p-3"
                />
              </label>
            )}

            {conflict && (
              <RsvpReplyConflict
                onReload={async () => !!(await loadRsvp({ hydrateDraft: true }))}
              />
            )}
            <Button
              className="min-h-12 w-full"
              onClick={() => void submit()}
              disabled={formDisabled || !!validation || !isResponseStatus}
            >
              {saving ? <Loader2 className="animate-spin" /> : <Check />}
              שמירת אישור הגעה
            </Button>
          </div>
        </section>
      </main>
    </div>
  );
}

function Choice({
  label,
  active,
  disabled,
  onClick,
}: {
  label: string;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={active}
      onClick={onClick}
      className={`min-h-12 rounded-xl border px-3 text-sm font-semibold transition ${
        active
          ? "border-rose bg-rose text-white"
          : "border-border bg-background text-foreground hover:bg-secondary"
      } disabled:cursor-not-allowed disabled:opacity-60`}
    >
      {label}
    </button>
  );
}

function PublicState({
  title,
  text,
  loading,
  action,
}: {
  title: string;
  text?: string;
  loading?: boolean;
  action?: () => void;
}) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4" dir="rtl">
      <div className="max-w-md rounded-2xl bg-card p-8 text-center ring-1 ring-border">
        {loading && <Loader2 className="mx-auto mb-3 size-7 animate-spin text-rose" />}
        <h1 className="font-display text-2xl text-foreground">{title}</h1>
        {text && <p className="mt-2 text-sm text-muted-foreground">{text}</p>}
        {action && (
          <Button className="mt-5" onClick={action}>
            <RefreshCw size={15} /> נסה שוב
          </Button>
        )}
      </div>
    </div>
  );
}
