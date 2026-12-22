import { useEffect, useMemo, useRef, useState } from "react";
import { FileJson, Info, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  MAX_CATALOG_BYTES,
  catalogItemCount,
  parsePriceCatalogJson,
  previewCatalogRange,
  reviewCatalogDates,
  type PriceCatalog,
} from "@/lib/market-catalog";
import { CATEGORIES, type CategoryKey } from "@/lib/wedding-data";
import { useIsraelToday } from "@/hooks/useIsraelToday";
import { useMarketCatalog } from "@/hooks/useMarketCatalog";
import { MARKET_UNIT_LABELS } from "@/lib/market-import";

const formatPrice = (value: number) =>
  `${value.toLocaleString("he-IL", { maximumFractionDigits: 2 })} ₪`;

type Selection = { selected: boolean; quantity: number };

export function MarketCatalogPreview({
  eventName,
  eventId,
}: {
  eventName: string;
  eventId: string | null;
}) {
  const today = useIsraelToday();
  const published = useMarketCatalog(eventId);
  const [snapshot, setSnapshot] = useState<{ catalog: PriceCatalog; local: boolean } | null>(null);
  const catalog = snapshot?.catalog ?? published.catalog;
  const local = !!snapshot?.local;
  const newerVersion =
    snapshot && published.catalog && published.catalog.version !== snapshot.catalog.version;
  const [selections, setSelections] = useState<Record<string, Selection>>({});
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<CategoryKey | "all">("all");
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const mountedRef = useRef(true);
  const requestRef = useRef(0);

  function changeSelection(id: string, selection: Selection) {
    // Freeze the price list used by this calculation even if a new edition arrives.
    if (!snapshot && catalog) setSnapshot({ catalog, local: false });
    setSelections((current) => ({ ...current, [id]: selection }));
  }

  function resetCatalog() {
    requestRef.current += 1;
    setReading(false);
    setError(null);
    setSnapshot(null);
    setSelections({});
    setSearch("");
    setCategory("all");
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  const loadFile = async (file: File | null) => {
    if (!file) return;
    const request = ++requestRef.current;
    setError(null);
    setReading(true);
    try {
      if (file.size > MAX_CATALOG_BYTES)
        throw new Error("קובץ המחירון גדול מדי. הגודל המרבי הוא 1MB.");
      if (!file.name.toLowerCase().endsWith(".json")) throw new Error("יש לבחור קובץ JSON בלבד.");
      const nextCatalog = parsePriceCatalogJson(await file.text());
      if (!mountedRef.current || request !== requestRef.current) return;
      setSnapshot({ catalog: nextCatalog, local: true });
      setSelections({});
      setSearch("");
      setCategory("all");
    } catch (cause) {
      if (mountedRef.current && request === requestRef.current)
        setError(cause instanceof Error ? cause.message : "לא הצלחנו לקרוא את הקובץ.");
    } finally {
      if (mountedRef.current && request === requestRef.current) setReading(false);
    }
  };

  const visibleItems = useMemo(() => {
    const query = search.trim().toLocaleLowerCase("he-IL");
    return (catalog?.items ?? []).filter(
      (item) =>
        (category === "all" || item.category === category) &&
        (!query || item.name.toLocaleLowerCase("he-IL").includes(query)),
    );
  }, [catalog, category, search]);

  const selectedCount = Object.values(selections).filter((selection) => selection.selected).length;
  const dateReview = catalog ? reviewCatalogDates(catalog, today) : null;
  let total = { min: 0, typical: 0, max: 0 } as ReturnType<typeof previewCatalogRange>;
  let totalError: string | null = null;
  if (catalog) {
    try {
      total = previewCatalogRange(catalog, selections);
    } catch (cause) {
      totalError = cause instanceof Error ? cause.message : "הכמויות אינן תקינות.";
    }
  }

  return (
    <div className="space-y-5" dir="rtl">
      <header>
        <h1 className="font-display text-2xl text-foreground sm:text-3xl">מחירון לתכנון</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {eventName} · {local ? "קובץ מקומי" : catalog ? "מחירון שפורסם במערכת" : "השוואת מחירים"}
        </p>
      </header>
      <div
        role="status"
        className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"
      >
        <strong>המחירים מיועדים לתכנון.</strong> בדקו את המקור והתאריך מול הספקים. הבחירות והחישוב
        נשארים בדפדפן עד לרענון ואינם מוסיפים הוצאות לתקציב.
      </div>
      {published.loading ? (
        <p role="status" className="text-sm">
          טוענים מחירון מהמערכת…
        </p>
      ) : published.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
          {snapshot && !local
            ? "עדכון המחירון נכשל. החישוב הנוכחי נשמר במסך."
            : "לא הצלחנו לטעון את המחירון מהמערכת."}
          <Button variant="outline" onClick={() => void published.refresh()}>
            נסו שוב
          </Button>
        </div>
      ) : published.catalog && (local || newerVersion) ? (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-xl bg-secondary p-3 text-sm"
        >
          <span className="min-w-0 break-words">
            במערכת זמינה גרסה {published.catalog.version}. מעבר אליה יאפס את החישוב הנוכחי.
          </span>
          <Button variant="outline" disabled={reading} onClick={resetCatalog}>
            הצג את גרסת המערכת
          </Button>
        </div>
      ) : !published.catalog && !local ? (
        <p role="status" className="text-sm">
          טרם פורסם מחירון במערכת. בחרו קובץ משלכם כדי להציג מחירים.
        </p>
      ) : null}
      <section className="space-y-3 rounded-2xl border border-border bg-card p-4 sm:p-5">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <FileJson size={19} /> טעינת מחירון מקומי
        </h2>
        <p className="text-sm text-muted-foreground">
          קובץ JSON עד 1MB, עם גרסה, מקור, תאריך תוקף, מטבע ILS ופריטים. כל פריט בפורמט החדש כולל
          טווח מחירים, אזור, מודל תמחור, מקור ותאריך עדכון. קובץ תקין יחליף את התצוגה ויאפס את
          הבחירות בדפדפן בלבד.
        </p>
        <input
          type="file"
          accept=".json,application/json"
          onChange={(event) => {
            const file = event.target.files?.[0] ?? null;
            event.target.value = "";
            void loadFile(file);
          }}
          className="block w-full rounded-lg border border-input bg-background p-2 text-sm"
          aria-label="בחרו קובץ מחירון JSON"
        />
        <details className="text-sm text-muted-foreground">
          <summary className="cursor-pointer">מבנה קובץ לדוגמה</summary>
          <pre
            dir="ltr"
            className="mt-2 max-w-full overflow-auto rounded-lg bg-secondary p-3 text-xs"
          >{`{
  "version": "2026-01",
  "source": "מחירון שהזוג בדק",
  "effectiveDate": "2026-01-01",
  "currency": "ILS",
  "format": "range-v2",
  "items": [{
    "id": "dj-1",
    "name": "DJ",
    "category": "music",
    "pricingModel": "event",
    "region": "מרכז",
    "source": "הצעות מחיר שנבדקו ידנית",
    "updatedAt": "2026-01-01",
    "min": 6000,
    "typical": 7000,
    "max": 9000
  }]
}`}</pre>
          <p className="mt-1">הערכים בדוגמה ממחישים פורמט בלבד ואינם הצעת מחיר.</p>
        </details>
        {reading && (
          <p role="status" className="text-sm">
            קורא ומאמת את הקובץ...
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </section>

      {catalog ? (
        <section className="space-y-4">
          <div className="break-words rounded-xl border border-border bg-card p-4 text-sm">
            <h2 className="font-semibold">
              {local ? "קובץ מקומי" : "מחירון המערכת"} · {catalog.source}
            </h2>
            <p>
              גרסה {catalog.version} · תאריך תוקף {catalog.effectiveDate} ·{" "}
              {catalogItemCount(catalog.items.length)} · ILS
            </p>
            <p className="mt-1 text-muted-foreground">
              המקור והתאריך מופיעים כפי שנמסרו במחירון. הצעות מספקים עשויות להיות שונות.
            </p>
            {catalog.format === "legacy-point-v1" && (
              <p className="mt-2 font-medium text-amber-700">
                פורמט ישן: לכל פריט מחיר נקודתי בלבד. אין טווח, אזור, מקור ותאריך עדכון ברמת הפריט.
              </p>
            )}
            {dateReview &&
              (dateReview.catalogOlderThanYear ||
                dateReview.catalogDateInFuture ||
                dateReview.itemsOlderThanYear > 0 ||
                dateReview.itemsDatedInFuture > 0) && (
                <div
                  role="alert"
                  className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-950"
                >
                  <strong>תאריכים שדורשים בדיקה לפני שימוש במחירון</strong>
                  <ul className="mt-1 list-inside list-disc space-y-1">
                    {dateReview.catalogOlderThanYear && (
                      <li>תאריך המחירון המוצהר הוא מלפני יותר משנה.</li>
                    )}
                    {dateReview.catalogDateInFuture && <li>תאריך המחירון המוצהר נמצא בעתיד.</li>}
                    {dateReview.itemsOlderThanYear > 0 && (
                      <li>{dateReview.itemsOlderThanYear} פריטים עודכנו לפני יותר משנה.</li>
                    )}
                    {dateReview.itemsDatedInFuture > 0 && (
                      <li>{dateReview.itemsDatedInFuture} פריטים נושאים תאריך עדכון עתידי.</li>
                    )}
                  </ul>
                </div>
              )}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-center gap-2 rounded-lg border border-input bg-background px-3">
              <Search size={16} />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="חיפוש פריט"
                aria-label="חיפוש פריט"
                className="min-h-10 w-full rounded-md bg-transparent focus-visible:ring-2 focus-visible:ring-ring"
              />
            </label>
            <select
              value={category}
              onChange={(event) => setCategory(event.target.value as CategoryKey | "all")}
              aria-label="סינון קטגוריה"
              className="min-h-10 rounded-lg border border-input bg-background px-3"
            >
              <option value="all">כל הקטגוריות</option>
              {Object.entries(CATEGORIES).map(([key, value]) => (
                <option key={key} value={key}>
                  {value.label}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-2">
            {visibleItems.length === 0 && (
              <p className="rounded-xl border border-dashed border-border p-5 text-center text-sm text-muted-foreground">
                לא נמצאו פריטים.
              </p>
            )}
            {visibleItems.map((item) => {
              const selection = Object.hasOwn(selections, item.id)
                ? selections[item.id]
                : { selected: false, quantity: 1 };
              return (
                <article
                  key={item.id}
                  className="grid min-w-0 grid-cols-1 gap-3 rounded-xl border border-border bg-card p-3 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto] sm:items-center"
                >
                  <input
                    type="checkbox"
                    checked={selection.selected}
                    onChange={(event) =>
                      changeSelection(item.id, { ...selection, selected: event.target.checked })
                    }
                    aria-label={`בחרו ${item.name} לחישוב מקומי`}
                    className="h-4 w-4"
                  />
                  <div className="min-w-0 text-sm">
                    <h3 className="break-words font-medium">{item.name}</h3>
                    <p className="text-muted-foreground">
                      {CATEGORIES[item.category].label} · מחיר ל
                      {
                        MARKET_UNIT_LABELS[
                          item.pricingModel ??
                            (item.legacyUnit === "tables" ? "table" : item.legacyUnit!)
                        ]
                      }
                    </p>
                    {item.region && (
                      <p className="break-words text-xs text-muted-foreground">
                        {item.region} · {item.source} · עודכן {item.updatedAt}
                      </p>
                    )}
                  </div>
                  <span className="text-sm font-semibold">
                    {item.min !== null && item.max !== null ? (
                      <>
                        {formatPrice(item.min)}–{formatPrice(item.max)}
                        <small className="block font-normal text-muted-foreground">
                          טיפוסי {formatPrice(item.typical)}
                        </small>
                      </>
                    ) : (
                      <>מחיר נקודתי {formatPrice(item.typical)}</>
                    )}
                  </span>
                  <label className="flex items-center gap-2 text-sm">
                    <span>כמות</span>
                    <input
                      type="number"
                      min={1}
                      max={1000000}
                      step={1}
                      value={selection.quantity}
                      onChange={(event) =>
                        changeSelection(item.id, {
                          ...selection,
                          quantity: Number(event.target.value),
                        })
                      }
                      className="w-24 rounded-lg border border-input bg-background p-2"
                      aria-label={`כמות ${item.name}`}
                    />
                  </label>
                </article>
              );
            })}
          </div>
          <div
            className="sticky bottom-3 rounded-xl border border-border bg-card p-4 shadow-lg"
            role="status"
          >
            {(reading || error) && (
              <p
                role={error ? "alert" : "status"}
                className="mb-2 break-words rounded-lg border border-amber-300 bg-amber-50 p-2 text-sm text-amber-950"
              >
                {error ? "הקובץ החדש לא נקלט." : "הקובץ החדש עדיין נטען."} בינתיים מוצג המחירון של{" "}
                {catalog.source}, גרסה {catalog.version}.
              </p>
            )}
            {totalError ? (
              <p className="text-sm text-destructive">{totalError}</p>
            ) : (
              <p className="font-semibold">
                {selectedCount === 1 ? "נבחר פריט אחד" : `נבחרו ${selectedCount} פריטים`} · מחיר
                טיפוסי לתכנון {formatPrice(total.typical)}
              </p>
            )}
            {!totalError && total.min !== null && total.max !== null && selectedCount > 0 && (
              <p className="text-sm">
                טווח: {formatPrice(total.min)}–{formatPrice(total.max)}
              </p>
            )}
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <Info size={14} /> החישוב נועד לתכנון בלבד ואינו נשמר בהוצאות.
            </p>
          </div>
          {snapshot && (
            <Button variant="outline" onClick={resetCatalog}>
              {local ? "נקה מחירון מקומי" : "אפס חישוב"}
            </Button>
          )}
        </section>
      ) : null}
    </div>
  );
}
