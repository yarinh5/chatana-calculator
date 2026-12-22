import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Plus, Upload } from "lucide-react";
import { AppTopBar } from "@/components/AppTopBar";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { useIsraelToday } from "@/hooks/useIsraelToday";
import { marketCatalogKey, readMarketCatalog } from "@/hooks/useMarketCatalog";
import { supabase } from "@/integrations/supabase/client";
import { CATEGORIES } from "@/lib/wedding-data";
import { MARKET_UNIT_LABELS } from "@/lib/market-import";
import {
  MAX_CATALOG_BYTES,
  catalogItemCount,
  MAX_CATALOG_ITEMS,
  PRICING_MODELS,
  parsePriceCatalogJson,
  prepareMarketPublication,
  reviewCatalogDates,
  type PriceCatalog,
  type CatalogPrice,
} from "@/lib/market-catalog";

const field =
  "mt-1 block w-full min-w-0 rounded-lg border border-input bg-background p-2 text-base";
const panel = "space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-5";
const makeDraft = (): PriceCatalog => ({
  format: "range-v2",
  currency: "ILS",
  version: "",
  source: "",
  effectiveDate: "",
  items: [],
});

const makeItem = (): CatalogPrice => ({
  id: "",
  name: "",
  category: "misc",
  pricingModel: "event",
  legacyUnit: null,
  region: "",
  source: "",
  updatedAt: "",
  min: null,
  typical: 0,
  max: null,
});

export default function AdminMarketCatalog() {
  const { user, isAdmin } = useAuth();
  return user && isAdmin ? <Editor key={user.id} userId={user.id} /> : null;
}

function Editor({ userId }: { userId: string }) {
  const today = useIsraelToday();
  const client = useQueryClient();
  const history = useQuery({
    queryKey: ["admin-market-history", userId],
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase
        .rpc("admin_market_catalog_history")
        .order("revision", { ascending: false });
      if (error || !data) throw new Error("טעינת הגרסאות נכשלה. ודאו שיש לכם הרשאת מנהל.");
      return data;
    },
  });
  const latest = history.data?.[0];
  const [draft, setDraft] = useState<PriceCatalog | null>(null);
  const [base, setBase] = useState(0);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const active = useRef(true);
  const pending = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const stale = base !== (latest?.revision ?? 0);
  const item = draft?.items[index];
  let ready: PriceCatalog | null = null;
  let reason = "";
  if (draft) {
    try {
      ready = prepareMarketPublication(draft, today);
      if (history.data?.some((row) => row.version === ready?.version))
        reason = "בחרו שם גרסה חדש. השם הזה כבר פורסם.";
    } catch (error) {
      reason = error instanceof Error ? error.message : "בדקו את פרטי המחירון.";
    }
  }
  const dates = ready ? reviewCatalogDates(ready, today) : null;

  function edit(next: PriceCatalog) {
    setDraft(next);
    setProblem("");
    setConfirmed(false);
    setMessage("");
  }
  function changeItem(patch: Partial<CatalogPrice>) {
    if (!draft || !item) return;
    const items = [...draft.items];
    items[index] = { ...item, ...patch };
    edit({ ...draft, items });
  }

  async function run(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setProblem("");
    setMessage("");
    setConfirmed(false);
    try {
      await operation();
    } catch (e) {
      if (active.current)
        setProblem(e instanceof Error ? e.message : "הפעולה נכשלה. בדקו את הגרסה שפורסמה.");
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  function replaceDraft(source: File | number | null) {
    if (
      !history.data ||
      (draft && !window.confirm("להחליף את הטיוטה הנוכחית? שינויים שלא פורסמו יאבדו."))
    )
      return;
    const revision = latest?.revision ?? 0;
    void run(async () => {
      let next = makeDraft();
      if (typeof source === "number") {
        const previous = await readMarketCatalog({ _revision: source });
        if (!previous) throw new Error("הגרסה המבוקשת לא נמצאה.");
        next = { ...previous, version: "" };
      } else if (source) {
        if (!source.name.toLowerCase().endsWith(".json") || source.size > MAX_CATALOG_BYTES)
          throw new Error("בחרו קובץ JSON עד 1MB.");
        next = parsePriceCatalogJson(await source.text());
        if (next.format !== "range-v2")
          throw new Error("לפרסום נדרש קובץ range-v2 עם טווח מחירים ומקור לכל פריט.");
      } else next.items.push(makeItem());
      if (!active.current) return;
      edit(next);
      setBase(revision);
      setIndex(0);
    });
  }

  const canPublish =
    !!ready &&
    confirmed &&
    !reason &&
    !stale &&
    !busy &&
    !history.error &&
    !!history.data &&
    !history.isFetching;
  function publish() {
    if (!ready || !canPublish) return;
    const publishing = ready;
    void run(async () => {
      const { data, error } = await supabase.rpc("admin_publish_market_catalog", {
        _expected_revision: base,
        _catalog: publishing,
      });
      if (!active.current) return;
      if (error || !Number.isSafeInteger(data) || data === null || data <= base) {
        if (error?.code === "PT409") {
          await history.refetch();
          throw new Error(
            error.message.includes("VERSION_EXISTS")
              ? "שם הגרסה כבר פורסם. בחרו שם חדש."
              : "מנהל אחר פרסם גרסה חדשה. הטיוטה שלכם נשמרה במסך.",
          );
        }
        throw new Error(
          error?.code === "42501"
            ? "אין לכם הרשאה לפרסם מחירון."
            : "הפרסום לא אומת. רעננו את רשימת הגרסאות לפני ניסיון נוסף.",
        );
      }
      setMessage(`גרסה ${publishing.version} פורסמה. הוצאות קיימות נשארו ללא שינוי.`);
      setDraft(null);
      void client.invalidateQueries({ queryKey: marketCatalogKey });
      await history.refetch();
    });
  }

  return (
    <div dir="rtl" className="min-h-screen bg-background">
      <AppTopBar />
      <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:px-5">
        <Link
          to="/admin"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline"
        >
          <ArrowRight size={16} /> חזרה לניהול
        </Link>
        <header>
          <h1 className="font-display text-2xl sm:text-3xl">ניהול מחירון לתכנון</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            הגרסה האחרונה מוצגת בכל האירועים לבעלי הרשאת צפייה בתקציב. כל פרסום יוצר גרסה חדשה ושומר
            את הקודמות.
          </p>
        </header>
        {history.isLoading && <p role="status">טוענים גרסאות…</p>}
        {history.error && (
          <p role="alert" className="text-destructive">
            {history.error.message}
          </p>
        )}
        <section className={panel}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="min-w-0 break-words font-semibold">
              {latest
                ? `הגרסה שפורסמה · ${latest.version}`
                : history.data
                  ? "עדיין לא פורסם מחירון"
                  : "גרסאות מחירון"}
            </h2>
            <Button
              type="button"
              variant="outline"
              disabled={busy || history.isFetching}
              onClick={() => void history.refetch()}
            >
              רענון גרסאות
            </Button>
          </div>
          {latest && (
            <p className="break-words text-sm">
              {latest.source} · בתוקף מ־{latest.effective_date} ·{" "}
              {catalogItemCount(latest.item_count)}
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            {latest && (
              <Button disabled={busy} onClick={() => replaceDraft(latest.revision)}>
                עריכת עותק של הגרסה האחרונה
              </Button>
            )}
            <Button
              disabled={busy || !history.data}
              variant={latest ? "outline" : "default"}
              onClick={() => replaceDraft(null)}
            >
              <Plus size={16} />
              מחירון חדש
            </Button>
            <label className="inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border border-border px-4 text-sm font-medium focus-within:ring-2">
              <Upload size={16} />
              טעינת קובץ JSON
              <input
                className="sr-only"
                type="file"
                accept=".json,application/json"
                disabled={busy || !history.data}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) replaceDraft(file);
                }}
              />
            </label>
          </div>
          {latest && (
            <details>
              <summary className="cursor-pointer text-sm font-medium">
                היסטוריית פרסומים · עד 20 גרסאות אחרונות
              </summary>
              <ul className="mt-2 divide-y">
                {history.data?.map((row) => (
                  <li
                    key={row.revision}
                    className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm"
                  >
                    <span className="break-words">
                      {row.version} · {row.source} · {catalogItemCount(row.item_count)} · פורסם ב־
                      {new Date(row.published_at).toLocaleDateString("he-IL", {
                        timeZone: "Asia/Jerusalem",
                      })}
                    </span>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => replaceDraft(row.revision)}
                    >
                      טעינת עותק לעריכה
                    </Button>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p className="text-xs text-muted-foreground">
            קובצי range-v2 בלבד, עד 1MB. הטיוטה זמנית ותימחק ביציאה או ברענון הדף.
          </p>
        </section>
        {busy && <p role="status">מעדכנים את המחירון…</p>}
        {message && (
          <p role="status" className="rounded-xl bg-success/10 p-3 text-success">
            {message}
          </p>
        )}
        {problem && (
          <p role="alert" className="rounded-xl bg-destructive/10 p-3 text-destructive">
            {problem}
          </p>
        )}
        {draft && (
          <fieldset disabled={busy} className={panel + " min-w-0"}>
            <legend className="px-1 text-lg font-semibold">
              טיוטת מחירון · {catalogItemCount(draft.items.length)}
            </legend>
            <div className="grid gap-3 text-sm sm:grid-cols-3">
              <label>
                שם גרסה חדש
                <input
                  className={field}
                  value={draft.version}
                  onChange={(e) => edit({ ...draft, version: e.target.value })}
                />
              </label>
              <label>
                מקור המחירון
                <input
                  className={field}
                  value={draft.source}
                  onChange={(e) => edit({ ...draft, source: e.target.value })}
                />
              </label>
              <label>
                תאריך תוקף
                <input
                  className={field}
                  type="date"
                  max={today}
                  value={draft.effectiveDate}
                  onChange={(e) => edit({ ...draft, effectiveDate: e.target.value })}
                />
              </label>
            </div>
            <div className="flex flex-wrap items-end gap-2 border-t pt-4">
              <label className="min-w-0 flex-1 text-sm">
                פריט לעריכה
                <select
                  className={field}
                  value={index}
                  onChange={(e) => setIndex(Number(e.target.value))}
                >
                  {draft.items.map((row, i) => (
                    <option key={i} value={i}>
                      {i + 1}. {row.name || "פריט חדש"}
                    </option>
                  ))}
                </select>
              </label>
              <Button
                variant="outline"
                disabled={draft.items.length >= MAX_CATALOG_ITEMS}
                onClick={() => {
                  setIndex(draft.items.length);
                  edit({ ...draft, items: [...draft.items, makeItem()] });
                }}
              >
                הוספת פריט
              </Button>
              <Button
                variant="outline"
                disabled={draft.items.length < 2}
                onClick={() => {
                  if (!window.confirm("להסיר את הפריט מהטיוטה?")) return;
                  setIndex(Math.max(0, index - 1));
                  edit({ ...draft, items: draft.items.filter((_, i) => i !== index) });
                }}
              >
                הסרת פריט
              </Button>
            </div>
            {item && (
              <div className="grid min-w-0 gap-3 text-sm sm:grid-cols-2 md:grid-cols-3">
                <label>
                  מזהה פריט באנגלית
                  <input
                    dir="ltr"
                    className={field}
                    maxLength={64}
                    value={item.id}
                    onChange={(e) => changeItem({ id: e.target.value })}
                  />
                </label>
                <label>
                  תיאור פריט
                  <input
                    className={field}
                    value={item.name}
                    onChange={(e) => changeItem({ name: e.target.value })}
                  />
                </label>
                <label>
                  קטגוריה
                  <select
                    className={field}
                    value={item.category}
                    onChange={(e) =>
                      changeItem({ category: e.target.value as CatalogPrice["category"] })
                    }
                  >
                    {Object.entries(CATEGORIES).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  יחידת תמחור
                  <select
                    className={field}
                    value={item.pricingModel ?? ""}
                    onChange={(e) =>
                      changeItem({ pricingModel: e.target.value as CatalogPrice["pricingModel"] })
                    }
                  >
                    {PRICING_MODELS.map((model) => (
                      <option key={model} value={model}>
                        {MARKET_UNIT_LABELS[model]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  אזור
                  <input
                    className={field}
                    value={item.region ?? ""}
                    onChange={(e) => changeItem({ region: e.target.value })}
                  />
                </label>
                <label>
                  מקור הפריט
                  <input
                    className={field}
                    value={item.source ?? ""}
                    onChange={(e) => changeItem({ source: e.target.value })}
                  />
                </label>
                <label>
                  תאריך עדכון הפריט
                  <input
                    className={field}
                    type="date"
                    max={today}
                    value={item.updatedAt ?? ""}
                    onChange={(e) => changeItem({ updatedAt: e.target.value })}
                  />
                </label>
                <div className="grid grid-cols-3 gap-2 sm:col-span-2">
                  {(["min", "typical", "max"] as const).map((key, i) => (
                    <label key={key}>
                      {["מינימום", "טיפוסי", "מקסימום"][i]} ₪
                      <input
                        className={field}
                        dir="ltr"
                        type="number"
                        step="0.01"
                        min="0.01"
                        inputMode="decimal"
                        value={item[key] || ""}
                        onChange={(e) => changeItem({ [key]: Number(e.target.value) })}
                      />
                    </label>
                  ))}
                </div>
              </div>
            )}
            {reason && (
              <p role="status" className="text-sm text-amber-800">
                {reason}
              </p>
            )}
            {dates && (dates.catalogOlderThanYear || dates.itemsOlderThanYear > 0) && (
              <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-950">
                תאריך המחירון או מקור של פריט ישן משנה. בדקו את התוקף לפני הפרסום.
              </p>
            )}
            {stale && latest && (
              <div role="alert" className="space-y-2 rounded-xl border border-amber-300 p-3">
                <p>
                  פורסמה בינתיים גרסה חדשה. בדקו את השינויים לפני החלפתה. אפשר גם לטעון עותק חדש
                  מההיסטוריה.
                </p>
                <Button
                  variant="outline"
                  onClick={() => {
                    setBase(latest.revision);
                    setProblem("");
                    setConfirmed(false);
                  }}
                >
                  בדקתי את גרסה {latest.version}, המשך עם הטיוטה שלי
                </Button>
              </div>
            )}
            <label className="flex items-start gap-2 border-t pt-4 text-sm">
              <input
                className="mt-1 h-4 w-4 shrink-0"
                type="checkbox"
                checked={confirmed}
                disabled={!ready || !!reason || stale}
                onChange={(e) => setConfirmed(e.target.checked)}
              />
              בדקתי את המקורות והמחירים ואני מאשר פרסום לכל האירועים.
            </label>
            <Button disabled={!canPublish} onClick={publish}>
              פרסום גרסה
            </Button>
          </fieldset>
        )}
      </main>
    </div>
  );
}
