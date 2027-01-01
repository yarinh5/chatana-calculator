import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";
import { withRequestDeadline } from "@/lib/request-deadline";
import {
  deliveryCounts,
  deliveryLabels,
  matchesDeliverySummary,
  validDeliveryDetails,
  type CampaignHistoryEntry,
  type DeliveryDetail,
  type DeliveryState,
} from "@/lib/campaign-review";
import { contactSearch } from "@/lib/contact-import";
import { formatRsvpResponseRate, RSVP_STATUS_LABELS } from "@/lib/rsvp";
import { campaignReplies, type CampaignReplyRow } from "@/lib/campaign-replies";

export type CampaignReplySource = {
  rows: readonly CampaignReplyRow[];
  ready: boolean;
  failed: boolean;
  refresh: () => Promise<boolean>;
  prepareReminder?: (ids: string[]) => void;
};

type Props = {
  eventId: string;
  entry: CampaignHistoryEntry;
  replies: CampaignReplySource;
};

type DetailState = "closed" | "loading" | "error" | "stale" | DeliveryDetail[];
const pageSize = 25;

export function CampaignDeliveryDetails({ eventId, entry, replies }: Props) {
  const [details, setDetails] = useState<DetailState>("closed");
  const request = useRef(0);
  useLayoutEffect(
    () => () => {
      request.current++;
    },
    [],
  );

  async function toggle() {
    const current = ++request.current;
    if (details !== "closed") {
      setDetails("closed");
      return;
    }
    setDetails("loading");
    void replies.refresh();
    try {
      const { data, error } = await withRequestDeadline((signal) =>
        supabase.functions.invoke("rsvp-campaign-review", {
          signal,
          body: {
            action: "deliveryDetails",
            eventId,
            draftVersion: entry.draftVersion,
            quoteId: entry.quoteId,
          },
        }),
      );
      if (current !== request.current) return;
      const result: unknown = data?.details;
      if (error || !validDeliveryDetails(result)) throw Error("Details unavailable");
      setDetails(matchesDeliverySummary(result, entry.status, entry.blockedBy) ? result : "stale");
    } catch {
      if (current === request.current) setDetails("error");
    }
  }

  return (
    <div className="space-y-2">
      <Button
        variant="outline"
        size="sm"
        aria-expanded={details !== "closed"}
        onClick={() => void toggle()}
      >
        {details === "closed" ? "פירוט לפי קבוצה" : "סגירת הפירוט"}
      </Button>
      {details === "loading" && <p role="status">טוענים את פרטי המסירה…</p>}
      {details === "error" && (
        <p role="alert">לא הצלחנו לטעון את הפירוט. בדקו את החיבור וההרשאות ולחצו על ״רענון מצב״.</p>
      )}
      {details === "stale" && (
        <p role="alert">
          מצב המסירה השתנה או שרשימת הנמענים כבר אינה תואמת לסיכום. לחצו על ״רענון מצב״ ופתחו שוב את
          הפירוט.
        </p>
      )}
      {Array.isArray(details) && <DeliveryList details={details} replies={replies} entry={entry} />}
    </div>
  );
}

function DeliveryList({
  details,
  replies,
  entry,
}: Pick<Props, "replies" | "entry"> & { details: DeliveryDetail[] }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [replyFilter, setReplyFilter] = useState("all");
  const [page, setPage] = useState(0);
  const { groups, stats, unknown } = useMemo(
    () => campaignReplies(details, replies.rows),
    [details, replies.rows],
  );
  const matches = contactSearch(query);
  const reviewCount = groups.filter((row) => row.needsReview).length;
  const filtered = groups.filter(
    (row) =>
      (filter === "needsReview" ? row.needsReview : filter === "all" || row.state === filter) &&
      (replyFilter === "all" ||
        (replyFilter === "answered" && row.status !== null && !row.awaiting) ||
        (replyFilter === "awaiting" && row.awaiting) ||
        (replyFilter === "unknown" && row.status === null)) &&
      matches(row.name, []),
  );
  const reminderIds = filtered.flatMap((row) =>
    row.canRemind && row.guestId ? [row.guestId] : [],
  );
  const totals = deliveryCounts(entry.status);
  const pages = Math.ceil(filtered.length / pageSize);
  const current = Math.min(page, Math.max(0, pages - 1));
  const start = current * pageSize;
  return (
    <section aria-label="מסירה לפי קבוצה" className="space-y-3 rounded-xl bg-background/70 p-3">
      <p className="font-medium">מסירה לפי קבוצה</p>
      {replies.ready ? (
        <div
          className="space-y-1 rounded-lg bg-card p-3"
          aria-label="מענה בקבוצות הקמפיין"
          role="group"
        >
          <p className="font-semibold tabular-nums">
            {stats.groups
              ? `השיבו ${stats.respondedGroups} מתוך ${stats.groups} קבוצות (${formatRsvpResponseRate(stats)})`
              : "אין מידע עדכני על מענה"}
          </p>
          <p className="text-xs text-muted-foreground">
            הסיכום כולל את כל קבוצות הקמפיין עם מידע זמין, גם אם השיבו בערוץ אחר או לפני ההודעה.
            {unknown > 0 && ` קבוצות ללא מידע שלא נכללו בחישוב · ${unknown}`}
          </p>
        </div>
      ) : replies.failed ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2">
          <span>לא ניתן לאמת את המענה. נתוני המסירה זמינים בנפרד.</span>
          <Button variant="outline" size="sm" onClick={() => void replies.refresh()}>
            רענון תשובות
          </Button>
        </div>
      ) : (
        <p role="status">בודקים את התשובות העדכניות…</p>
      )}
      {reviewCount > 0 && (
        <p className="text-sm">
          הקמפיין כולו ממתין. בחרו ״דורשות בדיקה״ כדי לראות אילו קבוצות כבר אינן תואמות לאישור.
          לשינוי הנמענים בטלו את התזמון ובדקו את הטיוטה מחדש.
        </p>
      )}
      <div className="grid gap-2 md:grid-cols-3">
        <Input
          type="search"
          placeholder="חיפוש לפי שם קבוצה"
          aria-label="חיפוש קבוצת הזמנה"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(0);
          }}
        />
        <select
          aria-label="סינון לפי מצב מסירה"
          value={filter}
          className="h-10 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm"
          onChange={(event) => {
            setFilter(event.target.value);
            setPage(0);
          }}
        >
          <option value="all">כל מצבי המסירה ({details.length})</option>
          {reviewCount > 0 && <option value="needsReview">דורשות בדיקה ({reviewCount})</option>}
          {(Object.keys(deliveryLabels) as DeliveryState[]).map(
            (state) =>
              totals[state] > 0 && (
                <option key={state} value={state}>
                  {deliveryLabels[state]} ({totals[state]})
                </option>
              ),
          )}
        </select>
        <select
          aria-label="סינון לפי מענה"
          value={replyFilter}
          disabled={!replies.ready}
          className="h-10 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm"
          onChange={(event) => {
            setReplyFilter(event.target.value);
            setPage(0);
          }}
        >
          <option value="all">כל מצבי המענה</option>
          <option value="answered">השיבו</option>
          <option value="awaiting">טרם השיבו</option>
          <option value="unknown">ללא מידע</option>
        </select>
      </div>
      {replies.ready && replies.prepareReminder && reminderIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="max-w-md text-xs text-muted-foreground">
            התזכורת תכלול מכל עמודי התוצאות רק קבוצות עם אישור מסירה שטרם השיבו. אפשר לבדוק את
            הרשימה לפני שמירת הטיוטה.
          </p>
          <Button variant="outline" onClick={() => replies.prepareReminder?.(reminderIds)}>
            הכנת תזכורת ({reminderIds.length})
          </Button>
        </div>
      )}
      {!replies.ready && replyFilter !== "all" ? (
        <p>הסינון לפי מענה ממתין לאימות התשובות.</p>
      ) : (
        <>
          <p aria-live="polite" className="text-xs text-muted-foreground">
            {filtered.length
              ? `מוצגות ${start + 1}–${Math.min(start + pageSize, filtered.length)} מתוך ${filtered.length}`
              : "לא נמצאו קבוצות שמתאימות לחיפוש ולסינון."}
          </p>
          <ul className="divide-y divide-border">
            {filtered.slice(start, start + pageSize).map((row) => (
              <li
                key={row.guestId ?? row.index}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <bdi className="min-w-0 break-words font-medium [overflow-wrap:anywhere]">
                  {row.name}
                </bdi>
                <div className="flex flex-wrap items-center gap-2">
                  {row.needsReview && (
                    <span className="rounded-full bg-secondary px-2 py-1 text-xs font-medium">
                      נדרשת בדיקה
                    </span>
                  )}
                  {row.attempt > 1 && (
                    <span className="text-xs text-muted-foreground">ניסיון {row.attempt}</span>
                  )}
                  <span
                    className={
                      row.state === "failed" ? "text-destructive" : "text-muted-foreground"
                    }
                  >
                    {deliveryLabels[row.state]}
                  </span>
                  {replies.ready && (
                    <span className="rounded-lg bg-secondary px-2 py-1 text-xs text-foreground">
                      {row.status === null
                        ? "ללא מידע"
                        : row.awaiting
                          ? "טרם השיבו"
                          : RSVP_STATUS_LABELS[row.status]}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {pages > 1 && (
            <nav
              aria-label="עמודי פירוט המסירה"
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <Button
                variant="outline"
                size="sm"
                disabled={!current}
                onClick={() => setPage(current - 1)}
              >
                הקודם
              </Button>
              <span>
                {current + 1} מתוך {pages}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={current + 1 === pages}
                onClick={() => setPage(current + 1)}
              >
                הבא
              </Button>
            </nav>
          )}
        </>
      )}
    </section>
  );
}
