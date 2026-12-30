import { useMemo, useState, type ReactNode } from "react";
import type { GuestGift } from "@/hooks/useGuestGifts";
import { checkFilters, selectLedgerEntries } from "@/lib/gift-methods";
import { formatGiftAmount, type GiftLedgerEntry } from "@/lib/gifts";

const PAGE_SIZE = 50;

export function GiftLedger({
  entries,
  memberNames,
  today,
  renderEntry,
}: {
  entries: readonly (GiftLedgerEntry & { gift: GuestGift })[] | undefined;
  memberNames: ReadonlyMap<string, string>;
  today: string;
  renderEntry: (gift: GuestGift, side: string) => ReactNode;
}) {
  const [search, setSearch] = useState("");
  const [side, setSide] = useState("");
  const [method, setMethod] = useState("");
  const [check, setCheck] = useState<keyof typeof checkFilters>("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const sides = useMemo(
    () =>
      [...new Set(entries?.map((entry) => entry.side))].sort((a, b) => a.localeCompare(b, "he")),
    [entries],
  );
  const methods = useMemo(
    () =>
      [...new Set(entries?.map((entry) => entry.paymentMethod))].sort((a, b) =>
        a.localeCompare(b, "he"),
      ),
    [entries],
  );
  const result = useMemo(
    () => selectLedgerEntries(entries ?? [], memberNames, today, { search, side, method, check }),
    [entries, memberNames, today, search, side, method, check],
  );
  const filtered = result.entries;
  if (!entries) return null;

  return (
    <section className="mt-5 border-t border-border pt-4" aria-label="פירוט מתנות שנרשמו">
      <h3 className="font-display text-lg text-foreground">פירוט מתנות שנרשמו</h3>
      <p className="mt-1 text-xs text-muted-foreground">
        כל מתנה מופיעה בנפרד. בסינון צ׳קים הרשימה מסודרת לפי מועד הפירעון.
      </p>
      {entries.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">אין עדיין מתנות חיוביות להצגה.</p>
      ) : (
        <>
          <div className="mt-4 grid min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-[1fr_0.65fr_0.8fr_1.25fr]">
            <label className="text-xs text-muted-foreground">
              חיפוש קבוצה או משתתף
              <input
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setVisibleCount(PAGE_SIZE);
                }}
                placeholder="שם קבוצה או משתתף"
                className="mt-1 min-h-10 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground"
              />
            </label>
            <label className="text-xs text-muted-foreground">
              צד
              <select
                value={side}
                onChange={(event) => {
                  setSide(event.target.value);
                  setVisibleCount(PAGE_SIZE);
                }}
                className="mt-1 min-h-10 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground"
              >
                <option value="">כל הצדדים</option>
                {side && !sides.includes(side) && <option value={side}>{side}</option>}
                {sides.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-muted-foreground">
              אמצעי תשלום
              <select
                value={method}
                onChange={(event) => {
                  setMethod(event.target.value);
                  if (event.target.value && event.target.value !== "צ'ק") setCheck("");
                  setVisibleCount(PAGE_SIZE);
                }}
                className="mt-1 min-h-10 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground"
              >
                <option value="">כל האמצעים</option>
                {method && !methods.includes(method) && <option value={method}>{method}</option>}
                {methods.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="min-w-0 text-xs text-muted-foreground">
              סינון צ׳קים
              <select
                value={check}
                onChange={(event) => {
                  setCheck(event.target.value as keyof typeof checkFilters);
                  if (event.target.value && method !== "צ'ק") setMethod("");
                  setVisibleCount(PAGE_SIZE);
                }}
                className="mt-1 min-h-10 w-full rounded-lg border border-border bg-background px-2 text-sm text-foreground"
              >
                {Object.entries(checkFilters).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {check === "upcoming" && (
            <p className="mt-2 text-xs text-muted-foreground">
              כולל צ׳קים שכבר הופקדו ומועד הפירעון שלהם עדיין לא הגיע.
            </p>
          )}
          <div className="mt-3 flex min-h-10 flex-wrap items-center justify-between gap-2">
            <p className="text-sm tabular-nums text-muted-foreground" role="status">
              רשומות {filtered.length} מתוך {entries.length} · קבוצות {result.groups} · סכום{" "}
              <strong className="text-foreground">
                {result.total === null ? "לא זמין" : formatGiftAmount(result.total)}
              </strong>
            </p>
            {(search || side || method || check) && (
              <button
                type="button"
                className="min-h-10 text-sm underline underline-offset-4"
                onClick={() => {
                  setSearch("");
                  setSide("");
                  setMethod("");
                  setCheck("");
                  setVisibleCount(PAGE_SIZE);
                }}
              >
                ניקוי סינון
              </button>
            )}
          </div>
          {filtered.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">לא נמצאו מתנות לפי הסינון שנבחר.</p>
          ) : (
            <ul className="mt-2 divide-y divide-border">
              {filtered.slice(0, visibleCount).map((entry) => renderEntry(entry.gift, entry.side))}
            </ul>
          )}
          {filtered.length > visibleCount && (
            <button
              type="button"
              onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
              className="mt-3 min-h-10 rounded-lg border border-border px-3 text-sm"
            >
              הצג עוד מתנות
            </button>
          )}
        </>
      )}
    </section>
  );
}
