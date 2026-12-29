import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { validateAdvisorResponse, type AdvisorResponse } from "@/lib/ai-advisor";
import { validAdvisorOffer, type AdvisorOffer, type AdvisorQuestion } from "@/lib/advisor-review";
import { campaignPrice } from "@/lib/campaign-review";

type Props = { question: AdvisorQuestion };

export function AdvisorReview({ question }: Props) {
  const { user } = useAuth();
  return user ? <ReviewSession key={user.id} question={question} /> : null;
}

const expired = "הצעת המחיר פגה. אפשר לבקש הצעה חדשה.";

function ReviewSession({ question }: Props) {
  const [offer, setOffer] = useState<AdvisorOffer | null>(null);
  const [reply, setReply] = useState<AdvisorResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<"quote" | "confirm" | null>(null);
  const busy = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!offer) return;
    let timer: ReturnType<typeof setTimeout>;
    function checkExpiry(deadline: number) {
      const left = deadline - Date.now();
      if (left > 0) {
        timer = setTimeout(() => checkExpiry(deadline), Math.min(left, 2_147_483_647));
      } else if (!busy.current) {
        setOffer(null);
        setError(expired);
      }
    }
    checkExpiry(offer.expiresAtMs);
    return () => clearTimeout(timer);
  }, [offer]);

  async function request(approval: AdvisorOffer | null) {
    if (busy.current || !mounted.current) return;
    if (approval && approval.expiresAtMs <= Date.now()) {
      setOffer(null);
      setError(expired);
      return;
    }
    busy.current = true;
    setError(null);
    setPending(approval ? "confirm" : "quote");
    // An ambiguous response must never leave the old confirmation on screen.
    setOffer(null);
    try {
      const body = approval
        ? { ...question, action: "confirm", confirmed: true, offer: approval }
        : { ...question, action: "quote" };
      const { data, error } = await supabase.functions.invoke("advisor", { body });
      if (!mounted.current) return;
      if (error) throw error;
      if (approval) {
        if (!validateAdvisorResponse(data)) throw Error("Invalid response");
        setReply(data);
      } else {
        if (!validAdvisorOffer(data) || data.expiresAtMs <= Date.now())
          throw Error("Invalid offer");
        setOffer(data);
      }
    } catch {
      if (mounted.current)
        setError(
          approval
            ? "לא התקבלה תשובה מאומתת. לא נשלחה בקשה חוזרת. בדקו את מצב הבקשה לפני אישור חדש."
            : "לא התקבלה הצעת מחיר בתוקף. אפשר לנסות שוב.",
        );
    } finally {
      busy.current = false;
      if (mounted.current) setPending(null);
    }
  }

  return (
    <section
      aria-label="הסבר לתוצאות"
      className="space-y-3 rounded-xl border border-border p-4 text-sm"
    >
      <div>
        <h3 className="font-semibold">הסבר לתוצאות</h3>
        <p className="text-muted-foreground">
          סביבת בדיקה מקומית. המחיר וההסבר לדוגמה בלבד, ללא חיוב.
        </p>
      </div>
      {error && <p role="alert">{error}</p>}
      {reply ? (
        <div role="status" className="space-y-2 break-words">
          <p>{reply.summary}</p>
          {reply.recommendations.length > 0 && (
            <ul className="list-disc space-y-1 ps-5">
              {reply.recommendations.map(({ code, reason }, index) => (
                <li key={code + index}>{reason}</li>
              ))}
            </ul>
          )}
        </div>
      ) : offer ? (
        <>
          <div role="status" className="rounded-lg bg-secondary p-3">
            <p className="font-medium">
              עלות מרבית להסבר אחד{" "}
              <bdi className="font-bold tabular-nums">
                {campaignPrice({ totalMinor: offer.maxMinor, currency: offer.currency })}{" "}
                {offer.currency}
              </bdi>
            </p>
            <p>
              בתוקף עד{" "}
              <bdi>
                {new Date(offer.expiresAtMs).toLocaleString("he-IL", {
                  timeZone: "Asia/Jerusalem",
                  hour12: false,
                })}
              </bdi>{" "}
              לפי שעון ישראל
            </p>
          </div>
          <p>
            באישורכם, ההסבר יתבסס על נתוני האירוע השמורים במועד האישור. לספק יועברו רק נושא השאלה
            ונתונים מסכמים, ללא שמות או פרטי קשר.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="lg" onClick={() => void request(offer)}>
              אישור וקבלת הסבר
            </Button>
            <Button type="button" size="lg" variant="outline" onClick={() => setOffer(null)}>
              ביטול
            </Button>
          </div>
        </>
      ) : pending ? (
        <p role="status">{pending === "quote" ? "בודקים עלות…" : "מכינים הסבר…"}</p>
      ) : (
        <Button type="button" variant="outline" size="lg" onClick={() => void request(null)}>
          בדיקת עלות להסבר
        </Button>
      )}
    </section>
  );
}
