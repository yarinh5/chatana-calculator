import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CalendarDays, CheckCircle2, Clock3, MessageCircle, Users } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import {
  campaignBlockingReasons,
  campaignPrice,
  campaignTime,
  consentForOffer,
  previewDigest,
  reviewedSelection,
  validCampaignBlock,
  validCampaignOffer,
  validCampaignStatus,
  type CampaignOffer,
  type CampaignHistoryEntry,
} from "@/lib/campaign-review";
import type { RecipientPreview } from "@/lib/rsvp-campaign";
import type { RsvpRow } from "@/lib/rsvp";
import { campaignReviewQA } from "@/lib/campaign-review-qa";
import { withRequestDeadline } from "@/lib/request-deadline";
import { CampaignDeliverySummary } from "./CampaignDeliverySummary";

type Props = {
  eventId: string;
  eventWeddingDate?: string | null;
  draftVersion: number | null;
  senderSource: CampaignOffer["senderSource"];
  plannedInstant: number | null;
  invalidSchedule: boolean;
  recipients: readonly RecipientPreview[];
  rows: ReadonlyMap<string, RsvpRow>;
  onRefreshRows: () => Promise<boolean>;
  countAvailable: boolean;
  refreshing: boolean;
  blocked: string | null;
};

const senderLabels = {
  central: "המספר העסקי של המערכת",
  couple: "המספר העסקי של הזוג",
};

export function CampaignReview(props: Props) {
  const { senderSource, plannedInstant, recipients, blocked } = props;
  return (
    <section
      aria-label="עלות ואישור הקמפיין"
      className="space-y-4 rounded-xl border border-gold/40 bg-card p-4 text-sm"
      dir="rtl"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-display text-lg font-semibold">עלות ואישור הקמפיין</h3>
        <span className="rounded-full bg-secondary px-3 py-1 text-xs font-medium">
          {campaignReviewQA ? "סביבת בדיקה בלבד" : "טיוטה בלבד"}
        </span>
      </div>
      <dl aria-label="הטיוטה הנוכחית" className="grid gap-3 sm:grid-cols-3">
        <div>
          <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Users aria-hidden size={15} />
            קבוצות שנבחרו בטיוטה
          </dt>
          <dd className="mt-1 font-semibold tabular-nums">
            {props.countAvailable ? recipients.length : "טרם אומת"}
          </dd>
        </div>
        <div>
          <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <MessageCircle aria-hidden size={15} />
            מקור השליחה
          </dt>
          <dd className="mt-1 font-semibold">{senderLabels[senderSource]}</dd>
        </div>
        <div>
          <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CalendarDays aria-hidden size={15} />
            מועד מתוכנן
          </dt>
          <dd className="mt-1 font-semibold">
            {props.invalidSchedule ? (
              "מועד לא תקין"
            ) : plannedInstant === null ? (
              "לא נקבע מועד"
            ) : (
              <>
                <bdi>{campaignTime(plannedInstant)}</bdi> · שעון ישראל
              </>
            )}
          </dd>
        </div>
      </dl>
      {!campaignReviewQA ? (
        <div className="space-y-1 border-t border-border pt-3">
          <p className="font-semibold">הצעת מחיר עדיין אינה זמינה</p>
          <p className="text-muted-foreground">
            שירות השליחה המרוכזת ב־WhatsApp טרם חובר. אפשר לשמור את הטיוטה ולבדוק את ההודעות האישיות
            ללא שליחה או חיוב.
          </p>
        </div>
      ) : (
        <ReviewActions {...props} />
      )}
      {blocked && (
        <p role="status" className="text-sm text-muted-foreground">
          {blocked}
        </p>
      )}
    </section>
  );
}

type Action = "quote" | "confirm" | "status";
function ReviewActions({
  eventId,
  eventWeddingDate,
  draftVersion,
  senderSource,
  plannedInstant,
  recipients,
  rows,
  onRefreshRows,
  blocked,
  refreshing,
}: Props) {
  const snapshot = reviewedSelection(
    recipients.map((r) => ({ ...r, groupSize: rows.get(r.guestId)?.group_size ?? 0 })),
    eventWeddingDate,
  );
  const [offer, setOffer] = useState<CampaignOffer | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [pending, setPending] = useState<Action | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // Keep the submitted terms through draft edits, even when the response was lost.
  const [submitted, setSubmitted] = useState<{
    offer: CampaignOffer;
    plannedInstant: number | null;
    canRequote?: boolean;
  } | null>(null);
  const [result, setResult] = useState<Pick<CampaignHistoryEntry, "status" | "blockedBy"> | null>(
    null,
  );
  const status = result?.status;
  const [now, setNow] = useState(Date.now);
  const busy = useRef(false);
  const pricing = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const revision = useRef(0);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    if (submitted) return;
    revision.current++;
    setOffer(null);
    setAgreed(false);
    setMessage(null);
    // Only a price lookup becomes obsolete with its draft. A confirmation
    // can already have committed and must remain available for status checks.
    return () => pricing.current?.abort();
  }, [snapshot, blocked, senderSource, plannedInstant, submitted]);
  const deadline = offer ? Math.min(offer.expiresAtMs, plannedInstant ?? Infinity) : plannedInstant;
  useEffect(() => {
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      const instant = Date.now();
      setNow(instant);
      if (deadline !== null && deadline > instant) {
        timer = window.setTimeout(tick, Math.min(2_147_483_647, deadline - instant + 10));
      }
    };
    tick();
    window.addEventListener("focus", tick);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", tick);
    };
  }, [deadline]);
  const missed = plannedInstant !== null && plannedInstant <= now;
  const expired = offer !== null && offer.expiresAtMs <= now;

  async function run(action: Action) {
    if (busy.current || draftVersion === null) return;
    if (
      action !== "status" &&
      (submitted ||
        blocked ||
        refreshing ||
        (plannedInstant !== null && plannedInstant <= Date.now()))
    )
      return;
    if (action === "confirm" && (!offer || !agreed || offer.expiresAtMs <= Date.now())) return;
    if (action === "status" && !submitted) return;
    const requesting = revision.current;
    const priceRequest = action === "quote" ? new AbortController() : null;
    pricing.current = priceRequest;
    busy.current = true;
    setPending(action);
    setMessage(null);
    if (action === "quote") {
      setOffer(null);
      setAgreed(false);
    }
    if (action === "confirm" && offer) {
      setSubmitted({ offer, plannedInstant });
      setOffer(null);
      setAgreed(false);
    }
    try {
      const scope = { eventId, draftVersion, action };
      const body =
        action === "quote"
          ? { ...scope, previewDigest: await previewDigest(snapshot) }
          : action === "confirm" && offer
            ? { ...scope, approval: consentForOffer(offer) }
            : { ...scope, quoteId: submitted?.offer.quoteId };
      if (!mounted.current || (action === "quote" && revision.current !== requesting)) return;
      const { data, error, reason } = await withRequestDeadline(async (signal) => {
        const result = await supabase.functions.invoke("rsvp-campaign-review", { body, signal });
        const response = result.error?.context;
        const reason: unknown =
          response instanceof Response && response.status === 409
            ? (await response.json().catch(() => null))?.error
            : undefined;
        return { ...result, reason };
      }, priceRequest?.signal);
      if (!mounted.current) return;
      if (
        (action === "quote" || action === "confirm") &&
        error?.context instanceof Response &&
        error.context.status === 409
      ) {
        if (revision.current !== requesting) return;
        if (reason === "campaign_sender_unavailable") {
          if (action === "confirm")
            setSubmitted((request) => request && { ...request, canRequote: true });
          setMessage(
            "מספר ה־WhatsApp שבחרתם אינו זמין כרגע. בדקו את החיבור למספר או בחרו מספר אחר ובדקו שוב את העלות.",
          );
          return;
        }
        if (action === "confirm") {
          if (reason !== "campaign_template_unavailable" && reason !== "campaign_offer_changed")
            throw error;
          setSubmitted((request) => request && { ...request, canRequote: true });
          setMessage(
            reason === "campaign_offer_changed"
              ? "הצעת המחיר כבר אינה תקפה. בדקו את רשימת הנמענים המעודכנת ואת העלות לפני אישור חדש."
              : "התבנית כבר אינה זמינה למספר שבחרתם. חזרו לבדיקת העלות כדי לקבל הצעה חדשה.",
          );
          return;
        }
        if (reason === "campaign_template_unavailable") {
          setMessage(
            "אין תבנית WhatsApp מאושרת שתואמת לנוסח ולמספר שבחרתם. אפשר לשנות את הנוסח או את מספר השליחה, לשמור את הטיוטה ולבדוק שוב.",
          );
          return;
        }
        if (reason === "campaign_links_unavailable") {
          setMessage(
            "אין גישה לכל הקישורים האישיים המקוריים. נסו שוב מאוחר יותר או הסירו מהבחירה קבוצות עם קישור פעיל. הקישורים הקיימים לא שונו.",
          );
          return;
        }
        if (reason === "campaign_draft_reserved") {
          setMessage(
            "גרסה זו כבר אושרה. בדקו את המצב במעקב הקמפיינים. לקמפיין נוסף, ערכו את הטיוטה ושמרו גרסה חדשה.",
          );
          return;
        }
      }
      if (error) throw error;
      if (action === "quote") {
        if (revision.current !== requesting) return;
        const quote: unknown = data?.offer;
        if (
          !validCampaignOffer(quote) ||
          quote.senderSource !== senderSource ||
          quote.draftVersion !== draftVersion ||
          quote.recipientCount !== recipients.length ||
          quote.expiresAtMs <= Date.now() ||
          (plannedInstant !== null && quote.scheduledAtMs !== plannedInstant)
        )
          throw Error("Invalid offer");
        setOffer(quote);
      } else {
        const current: unknown = data?.status;
        const terms = action === "confirm" ? offer : submitted?.offer;
        if (
          !validCampaignStatus(current) ||
          !terms ||
          current.recipients !== terms.recipientCount ||
          current.scheduledAtMs !== terms.scheduledAtMs
        )
          throw Error("No verified approval");
        // Pending reservations require an explicit current scheduling decision.
        const blockedBy: unknown =
          data.blockedBy === undefined && (current.claimed || current.cancelled)
            ? null
            : data.blockedBy;
        if (!validCampaignBlock(current, blockedBy)) throw Error("Unverified schedule");
        setResult({ status: current, blockedBy });
      }
    } catch {
      if (mounted.current && (action !== "quote" || revision.current === requesting)) {
        if (action === "quote" && eventWeddingDate !== undefined) void onRefreshRows();
        if (action === "status") setResult(null);
        setMessage(
          action === "quote"
            ? "לא התקבלה הצעת מחיר תקפה. רעננו את הנמענים ובדקו את הטיוטה השמורה."
            : action === "status"
              ? "לא ניתן לרענן את מצב ההודעות. בדקו שוב את מצב האישור לפני כל פעולה נוספת."
              : "עדיין לא ניתן לאמת שהאישור נקלט. בדקו את מצב האישור לפני כל פעולה נוספת.",
        );
      }
    } finally {
      pricing.current = null;
      busy.current = false;
      if (mounted.current) {
        setPending(null);
        // Personal links may already exist even when the approval response was lost.
        if (action !== "quote") void onRefreshRows();
      }
    }
  }

  return (
    <div className="space-y-3 border-t border-border pt-3" aria-busy={pending !== null}>
      <p className="text-xs text-muted-foreground">
        הסכומים והאישורים מיועדים לבדיקה בלבד. אין חיוב או מסירה ל־WhatsApp.
      </p>
      {submitted ? (
        <>
          <div role="group" aria-label="פרטי הבקשה לאישור" className="space-y-1">
            <h4 className="font-semibold">פרטי הבקשה לאישור</h4>
            <p>
              {senderLabels[submitted.offer.senderSource]} ·{" "}
              {submitted.offer.recipientCount === 1
                ? "קבוצה אחת"
                : `${submitted.offer.recipientCount} קבוצות`}{" "}
              · <bdi>{campaignPrice(submitted.offer)}</bdi>
            </p>
            <p>
              {submitted.plannedInstant === null ? (
                "הכנה מיד עם האישור"
              ) : (
                <>
                  הכנה ב־<bdi>{campaignTime(submitted.plannedInstant)}</bdi> לפי שעון ישראל
                </>
              )}
            </p>
            <p className="text-xs text-muted-foreground">
              הפרטים כאן משקפים את הטיוטה במועד הבקשה, גם אם ערכתם אותה מאז.
            </p>
          </div>
          {status && (
            <div role="status" className="space-y-2 rounded-lg bg-secondary p-3">
              {result.blockedBy ? (
                <>
                  <p className="font-semibold">הביצוע חסום</p>
                  <p>{campaignBlockingReasons[result.blockedBy]}</p>
                </>
              ) : (
                <p className="flex items-center gap-2 font-semibold">
                  <CheckCircle2 aria-hidden size={16} />
                  {status.cancelled
                    ? status.claimed
                      ? "המשך הביצוע נעצר"
                      : "הקמפיין בוטל"
                    : status.claimed
                      ? "האישור נקלט וההודעות הוקצו לטיפול"
                      : "האישור נקלט והקמפיין מתוזמן"}
                </p>
              )}
              <p>קבוצות שאושרו {status.recipients}</p>
              <CampaignDeliverySummary status={status} />
            </div>
          )}
          {submitted.canRequote ? (
            <Button
              type="button"
              variant="outline"
              disabled={!!pending}
              onClick={() => setSubmitted(null)}
            >
              חזרה לבדיקת עלות
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={!!pending}
              onClick={() => void run("status")}
            >
              {pending === "confirm"
                ? "האישור בבדיקה…"
                : pending === "status"
                  ? "בודקים מצב…"
                  : "בדיקת מצב האישור"}
            </Button>
          )}
        </>
      ) : missed ? (
        <p role="alert">המועד המתוכנן עבר. בחרו מועד חדש ושמרו את הטיוטה.</p>
      ) : !offer || expired ? (
        <>
          {expired && <p role="alert">תוקף הצעת המחיר פג. יש לקבל הצעה חדשה.</p>}
          <Button
            type="button"
            disabled={!!pending || !!blocked || refreshing || !draftVersion}
            onClick={() => void run("quote")}
          >
            {pending === "quote" ? "בודקים עלות…" : "בדיקת עלות לכל הנמענים"}
          </Button>
        </>
      ) : (
        <>
          <div role="status" className="space-y-1 rounded-lg bg-secondary p-3">
            <p>עלות כוללת ל־{offer.recipientCount} קבוצות</p>
            <p className="break-words text-2xl font-semibold tabular-nums">
              <bdi>{campaignPrice(offer)}</bdi>
            </p>
            <p className="flex flex-wrap items-center gap-1.5 text-xs">
              <Clock3 aria-hidden size={14} />
              בתוקף עד <bdi>{campaignTime(offer.expiresAtMs)}</bdi> בשעון ישראל
            </p>
            <p>
              {plannedInstant === null ? "ההכנה תתחיל עם האישור." : "ההכנה תתחיל במועד המתוכנן."}
            </p>
          </div>
          <label className="flex cursor-pointer items-start gap-2 py-1">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-primary"
              checked={agreed}
              disabled={!!pending || refreshing}
              onChange={(e) => setAgreed(e.target.checked)}
            />
            בדקתי את הנמענים, הנוסח ומקור השליחה. אני מאשר/ת את העלות והמועד שמוצגים כאן.
          </label>
          <Button
            type="button"
            disabled={!agreed || !!pending || !!blocked || refreshing}
            onClick={() => void run("confirm")}
          >
            אישור הקמפיין
          </Button>
        </>
      )}
      {message && (
        <p role="alert" className="text-destructive">
          {message}
        </p>
      )}
    </div>
  );
}
