import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { UserRoundPen } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  contactGreetingSuggestion,
  contactSearch,
  getContactReviewWindow,
  normalizeRecipientFirstName,
  type ContactPreview,
} from "@/lib/contact-import";

type Props = {
  rows: readonly ContactPreview[];
  indexes: readonly number[];
  phones: Readonly<Record<number, string>>;
  disabled: boolean;
  onApply: (names: ReadonlyMap<number, string>) => void;
  onEditingChange: (editing: boolean) => void;
};

const PAGE_SIZE = 50;

export function ContactGreetingReview({
  rows,
  indexes,
  phones,
  disabled,
  onApply,
  onEditingChange,
}: Props) {
  const title = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState("");
  const [missingOnly, setMissingOnly] = useState(false);
  const [names, setNames] = useState<Record<number, string>>({});
  // Keep the original contact indexes and suggestions stable while someone types.
  // Editing a missing name must not remove its own input from the filtered list.
  const suggestions = useMemo(
    () =>
      Object.fromEntries(indexes.map((index) => [index, contactGreetingSuggestion(rows[index])])),
    [indexes, rows],
  );
  const missingCount = indexes.filter((index) => !suggestions[index]).length;
  const filtered = useMemo(() => {
    if (!missingOnly && !query.trim()) return indexes;
    const matches = contactSearch(query);
    return indexes.filter((index) => {
      if (missingOnly && suggestions[index]) return false;
      const row = rows[index];
      const phone = phones[index] ?? row.selectedPhone;
      return matches(row.fullName, phone ? [phone] : [], suggestions[index]);
    });
  }, [indexes, missingOnly, phones, query, rows, suggestions]);
  const changed = open && indexes.some((index) => names[index] !== suggestions[index]);
  useLayoutEffect(() => {
    onEditingChange(changed);
  }, [changed, onEditingChange]);
  if (!indexes.length) return null;
  const savedCount = indexes.filter((index) =>
    normalizeRecipientFirstName(rows[index].givenName ?? null),
  ).length;
  const review = getContactReviewWindow(filtered.length, page, PAGE_SIZE);
  const invalid = indexes.findIndex(
    (index) => names[index]?.trim() && !normalizeRecipientFirstName(names[index]),
  );
  const includedCount = indexes.filter((index) => !!names[index]?.trim()).length;

  function resetFilters(nextPage = 0) {
    setPage(nextPage);
    setQuery("");
    setMissingOnly(false);
  }

  function toggle(show: boolean) {
    resetFilters();
    setNames(show ? suggestions : {});
    setOpen(show);
  }

  function showInvalidName() {
    resetFilters(Math.floor(invalid / PAGE_SIZE));
    requestAnimationFrame(() => {
      const input = list.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]');
      input?.focus();
      input?.scrollIntoView({ block: "center" });
    });
  }

  function apply() {
    if (disabled || invalid >= 0) return;
    const approved = new Map(
      indexes.map((index) => [index, normalizeRecipientFirstName(names[index]) ?? ""] as const),
    );
    onApply(approved);
    toggle(false);
  }

  return (
    <section
      aria-label="שמות לאישורי הגעה"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background p-3 text-sm"
    >
      <div className="min-w-0 flex-1 basis-48">
        <h3 className="font-medium">פנייה אישית בהזמנה</h3>
        <p role="status" className="mt-1 text-xs text-muted-foreground">
          {savedCount} מתוך {indexes.length} עם שם לפנייה בטיוטה. אפשר להשלים שמות יחד או להמשיך בלי
          שם.
        </p>
      </div>
      <Dialog
        open={open}
        onOpenChange={(show) => {
          if (
            !show &&
            changed &&
            !window.confirm("השינויים בשמות לפנייה לא הוחלו על הטיוטה. לסגור בכל זאת?")
          )
            return;
          toggle(show);
        }}
      >
        <DialogTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-border bg-card px-3 font-medium hover:bg-secondary disabled:opacity-50"
          >
            <UserRoundPen size={16} aria-hidden="true" />
            בדיקת שמות לפנייה
          </button>
        </DialogTrigger>
        <DialogContent
          dir="rtl"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            title.current?.focus();
          }}
          className="max-h-[92dvh] w-[calc(100%-1rem)] max-w-xl grid-rows-[auto_minmax(8rem,1fr)_auto] gap-3 overflow-y-auto rounded-2xl p-4 sm:p-6"
        >
          <header className="space-y-2">
            <DialogTitle
              ref={title}
              tabIndex={-1}
              className="rounded-lg px-6 text-center font-display text-xl focus-visible:ring-2 focus-visible:ring-rose"
            >
              שמות לפנייה אישית
            </DialogTitle>
            <DialogDescription className="leading-relaxed">
              השם יופיע במקום <bdi className="font-medium text-foreground">$שם_פרטי</bdi> בהזמנה.{" "}
              בדקו את ההצעות לפי אנשי הקשר. אפשר לתקן שם או להשאיר ריק.
            </DialogDescription>
            <input
              type="search"
              aria-label="חיפוש שם או טלפון לפנייה"
              placeholder="חיפוש לפי שם או טלפון"
              autoComplete="off"
              className="min-h-11 w-full min-w-0 rounded-lg border border-border bg-card px-3 text-base"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setPage(0);
              }}
            />
            <div className="flex flex-wrap items-center justify-between gap-x-3 text-sm">
              {missingCount > 0 && (
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={missingOnly}
                    onChange={(event) => {
                      setMissingOnly(event.target.checked);
                      setPage(0);
                    }}
                  />
                  ללא הצעת שם ({missingCount})
                </label>
              )}
              {(missingOnly || query) && (
                <>
                  <span role="status" className="text-xs text-muted-foreground">
                    {filtered.length} מתוך {indexes.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => resetFilters()}
                    className="min-h-11 underline"
                  >
                    ניקוי חיפוש וסינון
                  </button>
                </>
              )}
            </div>
          </header>
          <ul
            ref={list}
            key={`${review.page}:${missingOnly}:${query}`}
            className="min-w-0 divide-y divide-border overflow-y-auto overscroll-contain rounded-xl border border-border bg-card"
          >
            {!filtered.length && (
              <li className="p-4 text-center text-sm text-muted-foreground">
                אין אנשי קשר שמתאימים לחיפוש ולסינון.
              </li>
            )}
            {filtered.slice(review.start, review.end).map((index) => {
              const row = rows[index];
              const value = names[index] ?? "";
              const greeting = normalizeRecipientFirstName(value);
              const error = !!value.trim() && !greeting;
              return (
                <li
                  key={index}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 p-3"
                >
                  <div className="min-w-0">
                    <p className="break-words text-sm font-medium" dir="auto">
                      {row.fullName}
                    </p>
                    <bdi dir="ltr" className="break-all text-xs tabular-nums text-muted-foreground">
                      {phones[index] ?? row.selectedPhone}
                    </bdi>
                  </div>
                  <div className="min-w-0">
                    <input
                      aria-label={`שם לפנייה עבור ${row.fullName}`}
                      aria-invalid={error}
                      autoComplete="off"
                      disabled={disabled}
                      placeholder="שם לפנייה"
                      maxLength={40}
                      value={value}
                      onChange={(event) => setNames({ ...names, [index]: event.target.value })}
                      className="min-h-11 w-full rounded-lg border border-border bg-background px-2 text-base aria-invalid:border-destructive"
                    />
                    {error ? (
                      <p className="mt-1 text-xs text-destructive">
                        הזינו שם באותיות או השאירו ריק.
                      </p>
                    ) : (
                      <p className="mt-1 break-words text-xs text-muted-foreground">
                        {greeting ? `היי ${greeting}` : "ללא שם לפנייה"}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <footer className="space-y-2 text-sm">
            {review.pages > 1 && (
              <nav aria-label="דפדוף בשמות לפנייה" className="flex items-center justify-between">
                <button
                  type="button"
                  disabled={!review.page}
                  onClick={() => setPage(review.page - 1)}
                  className="min-h-10 px-2 disabled:opacity-40"
                >
                  הקודם
                </button>
                <span>
                  עמוד {review.page + 1} מתוך {review.pages}
                </span>
                <button
                  type="button"
                  disabled={review.page + 1 >= review.pages}
                  onClick={() => setPage(review.page + 1)}
                  className="min-h-10 px-2 disabled:opacity-40"
                >
                  הבא
                </button>
              </nav>
            )}
            {invalid >= 0 ? (
              <button
                type="button"
                className="min-h-11 max-w-full break-words text-destructive underline"
                onClick={showInvalidName}
              >
                בדקו את השם עבור {rows[indexes[invalid]].fullName} בעמוד{" "}
                {Math.floor(invalid / PAGE_SIZE) + 1}
              </button>
            ) : (
              <p className="text-xs text-muted-foreground">
                {includedCount} מתוך {indexes.length} עם שם לפנייה
                {filtered.length !== indexes.length
                  ? " ברשימה המלאה"
                  : review.pages > 1 && " בכל העמודים"}
                . השמות יישמרו באירוע רק בשמירת המוזמנים. לא תישלח הודעה.
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                className="min-h-11 flex-1 rounded-xl bg-rose px-3 font-medium text-white disabled:opacity-50"
                disabled={disabled || invalid >= 0}
                onClick={apply}
              >
                החילו על הטיוטה
              </button>
              <button
                type="button"
                className="min-h-11 rounded-xl border border-border px-4"
                onClick={() => toggle(false)}
              >
                ביטול
              </button>
            </div>
          </footer>
        </DialogContent>
      </Dialog>
    </section>
  );
}
