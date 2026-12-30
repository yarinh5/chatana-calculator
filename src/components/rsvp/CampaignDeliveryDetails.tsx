import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { supabase } from "@/integrations/supabase/client";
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
import type { RsvpRow } from "@/lib/rsvp";

type Props = {
  eventId: string;
  entry: CampaignHistoryEntry;
  rows: readonly Pick<RsvpRow, "guest_id" | "guest_name">[];
};

type DetailState = "closed" | "loading" | "error" | "stale" | DeliveryDetail[];
const pageSize = 25;

export function CampaignDeliveryDetails({ eventId, entry, rows }: Props) {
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
    try {
      const { data, error } = await supabase.functions.invoke("rsvp-campaign-review", {
        body: {
          action: "deliveryDetails",
          eventId,
          draftVersion: entry.draftVersion,
          quoteId: entry.quoteId,
        },
      });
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
      {Array.isArray(details) && <DeliveryList details={details} rows={rows} entry={entry} />}
    </div>
  );
}

function DeliveryList({
  details,
  rows,
  entry,
}: Pick<Props, "rows" | "entry"> & { details: DeliveryDetail[] }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [page, setPage] = useState(0);
  const groups = useMemo(() => {
    const names = new Map(rows.map((row) => [row.guest_id, row.guest_name]));
    const order = new Intl.Collator("he", { numeric: true });
    return details
      .map((detail, index) => ({
        ...detail,
        index,
        name:
          detail.guestId === null
            ? "קבוצה שנמחקה"
            : names.get(detail.guestId) || "שם הקבוצה אינו זמין",
      }))
      .sort((a, b) => order.compare(a.name, b.name));
  }, [details, rows]);
  const matches = contactSearch(query);
  const reviewCount = groups.filter((row) => row.needsReview).length;
  const filtered = groups.filter(
    (row) =>
      (filter === "needsReview" ? row.needsReview : filter === "all" || row.state === filter) &&
      matches(row.name, []),
  );
  const totals = deliveryCounts(entry.status);
  const pages = Math.ceil(filtered.length / pageSize);
  const current = Math.min(page, Math.max(0, pages - 1));
  const start = current * pageSize;
  return (
    <section aria-label="מסירה לפי קבוצה" className="space-y-3 rounded-xl bg-background/70 p-3">
      <p className="font-medium">מסירה לפי קבוצה</p>
      <p className="text-xs text-muted-foreground">
        השמות נלקחים מרשימת המוזמנים הנוכחית. לכל קבוצה מוצג מצב ההודעה בניסיון האחרון.
      </p>
      {reviewCount > 0 && (
        <p className="text-sm">
          הקמפיין כולו ממתין. בחרו ״דורשות בדיקה״ כדי לראות אילו קבוצות כבר אינן תואמות לאישור.
          לשינוי הנמענים בטלו את התזמון ובדקו את הטיוטה מחדש.
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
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
      </div>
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
                className={row.state === "failed" ? "text-destructive" : "text-muted-foreground"}
              >
                {deliveryLabels[row.state]}
              </span>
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
    </section>
  );
}
