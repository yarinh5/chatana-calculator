import { useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type { GuestCategory, useGuestCategories } from "@/hooks/useGuestCategories";
import { normalizeDraftCategoryName } from "@/lib/contact-import";

type CategoryState = ReturnType<typeof useGuestCategories>;

type Props = {
  state: CategoryState;
  canManage: boolean;
  assignedCounts: ReadonlyMap<string, number>;
  onGuestLabelsChanged: () => Promise<boolean>;
};

function CategoryRow({
  category,
  index,
  categories,
  state,
  busy,
  setBusy,
  assignedCount,
  onGuestLabelsChanged,
}: {
  category: GuestCategory;
  index: number;
  categories: readonly GuestCategory[];
  state: CategoryState;
  busy: string | null;
  setBusy: (value: string | null) => void;
  assignedCount: number;
  onGuestLabelsChanged: () => Promise<boolean>;
}) {
  const [name, setName] = useState(category.name);
  const [color, setColor] = useState(category.color);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => setName(category.name), [category.name]);
  useEffect(() => setColor(category.color), [category.color]);
  const locked = busy !== null || state.saving;

  const run = async (work: () => Promise<boolean>, success: string) => {
    if (locked) return;
    setBusy(category.id);
    try {
      const ok = await work();
      if (!mounted.current) return;
      if (ok) toast.success(success);
      else toast.error("הפעולה לא נשמרה. רעננו את הקטגוריות ונסו שוב.");
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const saveName = () => {
    const next = normalizeDraftCategoryName(
      name,
      categories.map((item) => item.name),
      category.name,
    );
    if (!next) {
      toast.error("שם קטגוריה חייב להיות ייחודי ובאורך עד 60 תווים.");
      return;
    }
    if (next === category.name) return;
    void run(async () => {
      const result = await state.rename(category.id, next);
      if (!result) return false;
      if (!(await onGuestLabelsChanged()) && mounted.current)
        toast.warning("שם הקטגוריה נשמר, אך רשימת המוזמנים לא התרעננה. רעננו את הרשימה.");
      return true;
    }, "שם הקטגוריה נשמר");
  };

  const saveColor = () => {
    if (color === category.color) return;
    void run(
      async () => !!(await state.setAppearance(category.id, { color })),
      "צבע הקטגוריה נשמר",
    );
  };

  const move = (offset: -1 | 1) => {
    const next = [...categories];
    const other = index + offset;
    if (other < 0 || other >= next.length) return;
    [next[index], next[other]] = [next[other], next[index]];
    void run(() => state.reorder(next.map((item) => item.id)), "סדר הקטגוריות נשמר");
  };

  const remove = () => {
    const message = assignedCount
      ? `למחוק את הקטגוריה ״${category.name}״? ${assignedCount} קבוצות יישארו ברשימה ללא קטגוריה.`
      : `למחוק את הקטגוריה ״${category.name}״?`;
    if (!window.confirm(message)) return;
    void run(async () => {
      const result = await state.remove(category.id);
      if (result === null) return false;
      if (!(await onGuestLabelsChanged()) && mounted.current)
        toast.warning("הקטגוריה נמחקה, אך רשימת המוזמנים לא התרעננה. רעננו את הרשימה.");
      return true;
    }, "הקטגוריה נמחקה; המוזמנים נשארו ברשימה");
  };

  return (
    <li className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-background/60 p-2">
      <span
        aria-hidden="true"
        className="size-4 shrink-0 rounded-full"
        style={{ backgroundColor: category.color }}
      />
      <input
        value={name}
        onChange={(event) => setName(event.target.value)}
        maxLength={60}
        disabled={locked}
        aria-label={`שם קטגוריה ${category.name}`}
        className="min-h-10 min-w-32 flex-1 rounded-lg border border-border bg-card px-2 text-sm"
      />
      <button
        type="button"
        onClick={saveName}
        disabled={locked || name === category.name}
        className="min-h-10 rounded-lg border border-border px-2 text-xs disabled:opacity-50"
      >
        שמור שם
      </button>
      <input
        type="color"
        value={color}
        onChange={(event) => setColor(event.target.value)}
        disabled={locked}
        aria-label={`צבע קטגוריה ${category.name}`}
        className="h-10 w-10 rounded-lg border border-border bg-card p-1"
      />
      <button
        type="button"
        onClick={saveColor}
        disabled={locked || color === category.color}
        className="min-h-10 rounded-lg border border-border px-2 text-xs disabled:opacity-50"
      >
        שמור צבע
      </button>
      <button
        type="button"
        onClick={() => move(-1)}
        disabled={locked || index === 0}
        aria-label={`העבר את ${category.name} למעלה`}
        className="min-h-10 rounded-lg border border-border px-2 disabled:opacity-50"
      >
        ↑
      </button>
      <button
        type="button"
        onClick={() => move(1)}
        disabled={locked || index === categories.length - 1}
        aria-label={`העבר את ${category.name} למטה`}
        className="min-h-10 rounded-lg border border-border px-2 disabled:opacity-50"
      >
        ↓
      </button>
      <button
        type="button"
        onClick={remove}
        disabled={locked}
        className="min-h-10 rounded-lg border border-destructive/30 px-2 text-xs text-destructive disabled:opacity-50"
      >
        מחק
      </button>
      {busy === category.id && (
        <Loader2 size={15} className="animate-spin" aria-label="שומרים קטגוריה" />
      )}
      <span className="w-full text-xs text-muted-foreground">{assignedCount} קבוצות משויכות</span>
    </li>
  );
}

export function GuestCategoryManager({
  state,
  canManage,
  assignedCounts,
  onGuestLabelsChanged,
}: Props) {
  const [name, setName] = useState("");
  const [color, setColor] = useState("#e11d48");
  const [busy, setBusy] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const add = async () => {
    if (busy || state.saving) return;
    const next = normalizeDraftCategoryName(
      name,
      state.categories.map((item) => item.name),
    );
    if (!next) {
      toast.error("שם קטגוריה חייב להיות ייחודי ובאורך עד 60 תווים.");
      return;
    }
    setBusy("new");
    try {
      const result = await state.create(next, color);
      if (!mounted.current) return;
      if (!result) {
        toast.error("הקטגוריה לא נשמרה. רעננו ונסו שוב.");
        return;
      }
      setName("");
      toast.success("הקטגוריה נשמרה");
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  return (
    <details className="rounded-2xl border border-border bg-card p-4" dir="rtl">
      <summary className="cursor-pointer font-semibold">
        קטגוריות מוזמנים ({state.categories.length})
      </summary>
      <p className="mt-2 text-xs text-muted-foreground">
        קטגוריה נפרדת מצד חתן, כלה או משותף. שינוי שם מעדכן את הקבוצות המשויכות; מחיקה משאירה אותן
        ללא קטגוריה.
      </p>
      {state.loading && (
        <p role="status" className="mt-3 text-sm">
          טוענים קטגוריות…
        </p>
      )}
      {state.error && (
        <div role="alert" className="mt-3 text-sm text-destructive">
          לא הצלחנו לטעון קטגוריות.{" "}
          <button type="button" onClick={() => void state.refresh()} className="underline">
            נסו שוב
          </button>
        </div>
      )}
      {!state.loading && !state.error && (
        <>
          {state.refreshing && (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              מרעננים קטגוריות…
            </p>
          )}
          {state.categories.length === 0 && (
            <p className="mt-3 text-sm text-muted-foreground">
              אין קטגוריות מוגדרות. אפשר להשאיר קבוצת מוזמנים ללא קטגוריה.
            </p>
          )}
          {canManage ? (
            <>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={60}
                  disabled={busy !== null || state.saving}
                  placeholder="שם קטגוריה חדשה"
                  aria-label="שם קטגוריה חדשה"
                  className="min-h-10 min-w-36 flex-1 rounded-lg border border-border bg-background px-3 text-sm"
                />
                <input
                  type="color"
                  value={color}
                  onChange={(event) => setColor(event.target.value)}
                  disabled={busy !== null || state.saving}
                  aria-label="צבע קטגוריה חדשה"
                  className="h-10 w-11 rounded-lg border border-border p-1"
                />
                <button
                  type="button"
                  onClick={() => void add()}
                  disabled={busy !== null || state.saving || !name.trim()}
                  className="min-h-10 rounded-lg bg-rose px-3 text-sm font-medium text-white disabled:opacity-50"
                >
                  צור קטגוריה
                </button>
              </div>
              <ul className="mt-3 space-y-2">
                {state.categories.map((category, index) => (
                  <CategoryRow
                    key={category.id}
                    category={category}
                    index={index}
                    categories={state.categories}
                    state={state}
                    busy={busy}
                    setBusy={setBusy}
                    assignedCount={assignedCounts.get(category.name) ?? 0}
                    onGuestLabelsChanged={onGuestLabelsChanged}
                  />
                ))}
              </ul>
            </>
          ) : state.categories.length > 0 ? (
            <ul className="mt-3 flex flex-wrap gap-2">
              {state.categories.map((category) => (
                <li
                  key={category.id}
                  className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-1.5 text-sm"
                >
                  <span
                    aria-hidden="true"
                    className="size-3 rounded-full"
                    style={{ backgroundColor: category.color }}
                  />
                  {category.name}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </details>
  );
}
