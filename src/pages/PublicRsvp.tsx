import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { Check, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { RsvpReplyConflict, RsvpSaveUnverified } from "@/components/rsvp/RsvpReplyConflict";
import { supabase } from "@/integrations/supabase/client";
import { withRequestDeadline } from "@/lib/request-deadline";
import { nextCampaignLinkExpiryDelay } from "@/lib/rsvp-campaign";
import {
  RSVP_STATUS_LABELS,
  RSVP_UNCHANGED,
  expectedRsvpReply,
  formatWeddingDate,
  invitationTitle,
  getConfirmedCountForStatus,
  rsvpReplyDraft,
  validateConfirmedCount,
  verifyRsvpReply,
  type PublicRsvp,
  type RsvpReplyDraft,
} from "@/lib/rsvp";

export default function PublicRsvp() {
  const { token } = useParams();
  const [rsvp, setRsvp] = useState<PublicRsvp | null>(null);
  const [draft, setDraft] = useState<RsvpReplyDraft | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<RsvpReplyDraft | null>(null);
  const [conflict, setConflict] = useState(false);
  const [verifyOnly, setVerifyOnly] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const requestIdRef = useRef(0);
  const invitationRef = useRef<AbortController | null>(null);
  const submitInFlightRef = useRef(false);

  const clearInvitation = useCallback(() => {
    requestIdRef.current += 1;
    invitationRef.current?.abort();
    invitationRef.current = null;
    submitInFlightRef.current = false;
    setRsvp(null);
    setDraft(null);
    setSaved(null);
    setConflict(false);
    setVerifyOnly(false);
    setInterrupted(false);
    setError(null);
    setSaving(false);
    setLoading(false);
  }, []);

  const loadRsvp = useCallback(
    async ({ hydrateDraft }: { hydrateDraft: boolean }) => {
      const currentToken = token;
      const invitation = invitationRef.current?.signal;
      if (!invitation || invitation.aborted) return null;
      const requestId = ++requestIdRef.current;
      const active = () => !invitation.aborted && requestId === requestIdRef.current;
      if (!currentToken) {
        clearInvitation();
        return null;
      }

      setLoading(true);
      setError(null);
      try {
        const { data, error: rpcError } = await withRequestDeadline(
          (signal) => supabase.rpc("get_public_rsvp", { _token: currentToken }).abortSignal(signal),
          invitation,
        );
        if (rpcError) throw rpcError;
        const nextRsvp = data?.[0] ?? null;
        if (!active()) return null;
        if (!nextRsvp) {
          clearInvitation();
          return null;
        }

        setRsvp(nextRsvp);
        if (hydrateDraft) {
          setConflict(false);
          setInterrupted(false);
          setDraft(rsvpReplyDraft(nextRsvp));
        }
        return nextRsvp;
      } catch (caught) {
        if (active()) {
          setError(caught instanceof Error ? caught : new Error("RSVP_LOAD_FAILED"));
        }
        return null;
      } finally {
        if (active()) {
          setLoading(false);
        }
      }
    },
    [token, clearInvitation],
  );

  useEffect(() => {
    clearInvitation();
    const invitation = new AbortController();
    invitationRef.current = invitation;
    void loadRsvp({ hydrateDraft: true });
    return () => invitation.abort();
  }, [clearInvitation, loadRsvp]);

  const retry = useCallback(() => {
    void loadRsvp({ hydrateDraft: true });
  }, [loadRsvp]);

  // An interrupted submission keeps its original comparison until a read
  // resolves it, whether the guest requests a check or returns to the tab.
  const verify = useCallback(
    async (invitation: AbortSignal) => {
      if (!rsvp || !draft) return;
      const before = expectedRsvpReply(rsvp, rsvp.rsvp_collect_dietary);
      const latest = await loadRsvp({ hydrateDraft: false });
      if (invitation.aborted) return;
      setVerifyOnly(!latest);
      if (!latest) return;
      const check = verifyRsvpReply(
        before,
        draft,
        expectedRsvpReply(latest, latest.rsvp_collect_dietary),
      );
      if (check === "conflict") return setConflict(true);
      if (check === "unchanged") {
        if (!latest.can_submit) setInterrupted(true);
        toast.warning(RSVP_UNCHANGED);
        return;
      }
      const verified = rsvpReplyDraft(latest);
      setDraft(verified);
      setSaved(verified);
      toast.success("אישור ההגעה נשמר");
    },
    [rsvp, draft, loadRsvp],
  );

  const checkAccess = useCallback(async () => {
    if (!rsvp || !draft || loading || submitInFlightRef.current) return;
    const initial = rsvpReplyDraft(rsvp);
    const keepDraft =
      conflict ||
      interrupted ||
      initial.status !== draft.status ||
      initial.confirmedCount !== draft.confirmedCount ||
      initial.note !== draft.note ||
      initial.dietaryNotes !== draft.dietaryNotes;
    const invitation = invitationRef.current?.signal;
    if (!invitation || invitation.aborted) return;
    submitInFlightRef.current = true;
    try {
      if (verifyOnly) {
        await verify(invitation);
        return;
      }
      const latest = await loadRsvp({ hydrateDraft: !keepDraft });
      if (invitation.aborted || !latest) return;
      // An access check never wrote the draft. Even an identical answer from
      // another writer needs review before we can adopt a changed baseline.
      const before = expectedRsvpReply(rsvp, rsvp.rsvp_collect_dietary);
      const current = expectedRsvpReply(latest, latest.rsvp_collect_dietary);
      if (verifyRsvpReply(before, draft, current) !== "unchanged") {
        setSaved(null);
        if (keepDraft) setConflict(true);
      }
      if (latest.can_submit) setInterrupted(false);
    } finally {
      if (!invitation.aborted) submitInFlightRef.current = false;
    }
  }, [rsvp, draft, conflict, verifyOnly, loading, interrupted, loadRsvp, verify]);

  const expiresAt = rsvp?.expires_at;
  useEffect(() => {
    if (!expiresAt) return;
    const link = { expiresAt };
    let timer: number;
    function checkExpiry() {
      window.clearTimeout(timer);
      const delay = nextCampaignLinkExpiryDelay([link]);
      if (delay === null) {
        clearInvitation();
        return false;
      }
      timer = window.setTimeout(checkExpiry, delay);
      return true;
    }
    function resume(event: Event) {
      if (event.type === "pageshow" && !(event as PageTransitionEvent).persisted) return;
      if (checkExpiry() && document.visibilityState === "visible") void checkAccess();
    }
    if (!checkExpiry()) return;
    // Background tabs and the back/forward cache can suspend timers.
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
    };
  }, [expiresAt, clearInvitation, checkAccess]);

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
    const invitation = invitationRef.current?.signal;
    if (
      !invitation ||
      invitation.aborted ||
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
    const before = expectedRsvpReply(rsvp, rsvp.rsvp_collect_dietary);
    submitInFlightRef.current = true;
    setSaved(null);
    setSaving(true);
    try {
      if (verifyOnly) {
        await verify(invitation);
        return;
      }
      // Navigation cancels obsolete reads. An explicit save can still finish for
      // its original invitation, but must never update the next invitation.
      const response = await withRequestDeadline((signal) =>
        supabase
          .rpc("submit_public_rsvp_if_current", {
            _expected: before,
            _confirmed_count: confirmedCount,
            _dietary_notes: rsvp.rsvp_collect_dietary ? draft.dietaryNotes : undefined,
            _note: draft.note,
            _token: currentToken,
          })
          .abortSignal(signal),
      ).catch(() => null);
      if (invitation.aborted) return;
      if (!response || response.status === 0 || response.status >= 500) {
        await verify(invitation);
        return;
      }
      const { data, error } = response;
      const savedRow = data?.[0];
      if (error?.message === "RSVP_LINK_INVALID") {
        clearInvitation();
        return;
      }
      if (error?.message === "RSVP_SUBSCRIPTION_EXPIRED") {
        setInterrupted(true);
        setRsvp({ ...rsvp, can_submit: false, link_status: "subscription_expired" });
        return;
      }
      if (error?.message === "RSVP_REPLY_CHANGED") {
        // A change may disable dietary input. Refresh visibility without
        // replacing the guest's draft or authorizing a second submission.
        await loadRsvp({ hydrateDraft: false });
        if (!invitation.aborted) setConflict(true);
        return;
      }
      if (error || !savedRow || data.length !== 1 || savedRow.confirmed_count !== confirmedCount) {
        toast.error("לא הצלחנו לשמור את אישור ההגעה");
        return;
      }
      const savedDraft = rsvpReplyDraft(savedRow);
      const confirmed = { ...rsvp, ...savedRow };
      setRsvp(confirmed);
      setDraft(savedDraft);
      const latest = await loadRsvp({ hydrateDraft: false });
      if (invitation.aborted) return;
      if (
        latest &&
        verifyRsvpReply(
          expectedRsvpReply(confirmed, confirmed.rsvp_collect_dietary),
          savedDraft,
          expectedRsvpReply(latest, latest.rsvp_collect_dietary),
        ) === "conflict"
      ) {
        setConflict(true);
        return;
      }
      // The write itself confirmed the answer even if the optional read failed.
      setSaved(savedDraft);
      if (latest) toast.success("אישור ההגעה נשמר");
    } catch {
      if (!invitation.aborted) {
        toast.error("לא הצלחנו לשמור את אישור ההגעה");
      }
    } finally {
      if (!invitation.aborted) {
        submitInFlightRef.current = false;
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

  const formDisabled = !rsvp.can_submit || loading || saving || conflict;
  const fieldsDisabled = formDisabled || verifyOnly;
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
            <div className="mt-5 space-y-2 rounded-xl border border-gold/30 bg-gold/10 p-3 text-sm">
              <p role="status">
                {interrupted
                  ? "השינויים לא נשמרו. הטיוטה נשארה בטופס, וכרגע אפשר רק לצפות בה."
                  : "כרגע אפשר לצפות בהזמנה בלבד."}
              </p>
              {!conflict && !verifyOnly && (
                <>
                  {error && <p role="alert">לא הצלחנו לבדוק אם אפשר לעדכן. נסו שוב.</p>}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={loading}
                    onClick={() => void checkAccess()}
                  >
                    <RefreshCw aria-hidden="true" className={loading ? "animate-spin" : ""} />
                    בדיקת אפשרות העדכון
                  </Button>
                </>
              )}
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
                disabled={fieldsDisabled}
                onClick={() =>
                  setDraft((prev) =>
                    prev ? { ...prev, status: "confirmed", confirmedCount: rsvp.group_size } : prev,
                  )
                }
              />
              <Choice
                label="לא מגיעים"
                active={draft.status === "declined"}
                disabled={fieldsDisabled}
                onClick={() =>
                  setDraft((prev) =>
                    prev ? { ...prev, status: "declined", confirmedCount: 0 } : prev,
                  )
                }
              />
              <Choice
                label="חלקית"
                active={draft.status === "partially_confirmed"}
                disabled={fieldsDisabled || rsvp.group_size <= 1}
                onClick={() =>
                  setDraft((prev) =>
                    prev && prev.status !== "partially_confirmed"
                      ? { ...prev, status: "partially_confirmed", confirmedCount: 1 }
                      : prev,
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
                  disabled={fieldsDisabled}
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
                disabled={fieldsDisabled}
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
                  disabled={fieldsDisabled}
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

            {verifyOnly && <RsvpSaveUnverified />}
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
              {saving ? (
                <Loader2 className="animate-spin" />
              ) : verifyOnly ? (
                <RefreshCw />
              ) : (
                <Check />
              )}
              {verifyOnly ? "בדיקת השמירה" : "שמירת אישור הגעה"}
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
