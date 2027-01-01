import { useLayoutEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { Guest, GuestAddResult, GuestSide, NewGuest } from "@/hooks/useGuests";
import type { GuestCategory } from "@/hooks/useGuestCategories";
import { normalizePhone } from "@/lib/contact-import";
import { SIDES } from "@/lib/guest-domain";

export function AddGuestModal({
  onClose,
  onAdd,
  onRefresh,
  readOnly,
  listUnavailable,
  guests,
  categories,
  categoriesAvailable,
}: {
  onClose: () => void;
  onAdd: (g: NewGuest) => Promise<GuestAddResult>;
  onRefresh: () => Promise<boolean>;
  readOnly: boolean;
  listUnavailable: boolean;
  guests: readonly Guest[];
  categories: readonly GuestCategory[];
  categoriesAvailable: boolean;
}) {
  const [fullName, setFullName] = useState("");
  const [groupSize, setGroupSize] = useState("1");
  const [side, setSide] = useState<GuestSide>("משותף");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [notes, setNotes] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [relationship, setRelationship] = useState("");
  const [needsTransport, setNeedsTransport] = useState(false);
  const [pickupLocation, setPickupLocation] = useState("");
  const [state, setState] = useState<
    "editing" | "saving" | "rejected" | "checking" | "unavailable" | "review"
  >("editing");
  const pending = useRef(false);
  const mounted = useRef(false);
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const busy = state === "saving" || state === "checking";
  const reviewing = state === "review" || state === "unavailable" || state === "checking";
  const validSize =
    /^\d+$/.test(groupSize) && Number(groupSize) >= 1 && Number(groupSize) <= 2_147_483_647;
  const category = categories.find((c) => c.id === categoryId);
  const missingCategory = !!categoryId && categoriesAvailable && !category;
  const locked = busy || reviewing || readOnly || listUnavailable;
  const canSubmit =
    !locked &&
    !!fullName.trim() &&
    validSize &&
    (!categoryId || (categoriesAvailable && !!category));
  const close = () => {
    if (!pending.current) onClose();
  };

  // A matching name or phone helps the operator check the list. It is never a receipt.
  const normalizedPhone = normalizePhone(phone);
  const matches =
    state === "review" && !listUnavailable
      ? guests.filter(
          (g) =>
            g.full_name.trim() === fullName.trim() ||
            (normalizedPhone && g.phone && normalizePhone(g.phone) === normalizedPhone),
        )
      : [];

  const checkList = async () => {
    if (pending.current) return;
    pending.current = true;
    setState("checking");
    try {
      const loaded = await onRefresh();
      if (mounted.current) setState(loaded ? "review" : "unavailable");
    } finally {
      pending.current = false;
    }
  };

  const submit = async () => {
    if (pending.current || !canSubmit) return;
    pending.current = true;
    setState("saving");
    try {
      const result = await onAdd({
        full_name: fullName.trim(),
        group_size: Number(groupSize),
        side,
        phone: phone.trim() || null,
        email: email.trim() || null,
        notes: notes.trim() || null,
        group_category: category?.name ?? null,
        relationship: relationship.trim() || null,
        needs_transport: needsTransport,
        pickup_location: needsTransport ? pickupLocation.trim() || null : null,
      });
      if (!mounted.current || result === "stale") return;
      if (result === "saved") return onClose();
      if (result === "rejected") return setState("rejected");
    } finally {
      pending.current = false;
    }
    await checkList();
  };

  const field = "min-h-11 w-full rounded-xl border border-border bg-background px-3 text-sm";
  return (
    <Dialog.Root open>
      <Dialog.Portal>
        <Dialog.Content
          aria-describedby={undefined}
          onOpenAutoFocus={() => {
            trigger.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            close();
          }}
          dir="rtl"
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4"
        >
          <div className="max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border border-border bg-card p-5 shadow-xl sm:rounded-2xl">
            <div className="mb-4 flex items-center justify-between">
              <Dialog.Title className="font-display text-lg text-foreground">
                הוסף אורח
              </Dialog.Title>
              <button
                type="button"
                onClick={close}
                disabled={busy}
                aria-label="סגור"
                className="rounded-full p-2 hover:bg-secondary disabled:opacity-50"
              >
                <X size={18} />
              </button>
            </div>
            <fieldset disabled={locked} className="min-w-0 space-y-3">
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">שם מלא *</span>
                <input
                  className={field}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-sm">
                  <span className="mb-1 block text-muted-foreground">מספר אנשים</span>
                  <input
                    type="number"
                    min={1}
                    className={field}
                    value={groupSize}
                    aria-invalid={!validSize}
                    aria-describedby={validSize ? undefined : "guest-size-error"}
                    onChange={(e) => setGroupSize(e.target.value)}
                  />
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block text-muted-foreground">צד</span>
                  <select
                    className={field}
                    value={side}
                    onChange={(e) => setSide(e.target.value as GuestSide)}
                  >
                    {SIDES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {!validSize && (
                <p role="alert" id="guest-size-error" className="text-sm text-destructive">
                  הזינו מספר שלם של מוזמנים, לפחות אחד.
                </p>
              )}
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">טלפון</span>
                <input className={field} value={phone} onChange={(e) => setPhone(e.target.value)} />
              </label>
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">מייל</span>
                <input className={field} value={email} onChange={(e) => setEmail(e.target.value)} />
              </label>
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">הערות (ילדים, דיאטה וכו׳)</span>
                <input className={field} value={notes} onChange={(e) => setNotes(e.target.value)} />
              </label>
              <details className="rounded-xl border border-border bg-background/50 p-3">
                <summary className="cursor-pointer text-sm font-medium text-foreground">
                  פרטים נוספים
                </summary>
                <div className="mt-3 space-y-3">
                  <label className="block text-sm">
                    <span className="mb-1 block text-muted-foreground">קטגוריית קבוצה</span>
                    <select
                      className={field}
                      value={categoryId}
                      aria-invalid={missingCategory}
                      onChange={(e) => setCategoryId(e.target.value)}
                    >
                      <option value="">ללא קטגוריה</option>
                      {categoryId && !category && (
                        <option value={categoryId} disabled>
                          הקטגוריה אינה זמינה
                        </option>
                      )}
                      {categories.map((category) => (
                        <option key={category.id} value={category.id}>
                          {category.name}
                        </option>
                      ))}
                    </select>
                    {!categoryId && !categoriesAvailable && (
                      <span className="text-xs text-destructive">ממתינים לטעינת קטגוריות</span>
                    )}
                  </label>
                  <label className="block text-sm">
                    <span className="mb-1 block text-muted-foreground">קרבה</span>
                    <input
                      className={field}
                      value={relationship}
                      onChange={(e) => setRelationship(e.target.value)}
                    />
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={needsTransport}
                      onChange={(e) => setNeedsTransport(e.target.checked)}
                    />
                    צריכים הסעה
                  </label>
                  {needsTransport && (
                    <label className="block text-sm">
                      <span className="mb-1 block text-muted-foreground">נקודת איסוף</span>
                      <input
                        className={field}
                        value={pickupLocation}
                        onChange={(e) => setPickupLocation(e.target.value)}
                      />
                    </label>
                  )}
                </div>
              </details>
            </fieldset>
            {categoryId && (!category || !categoriesAvailable) && (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {missingCategory
                  ? "הקטגוריה שנבחרה הוסרה. פתחו את הפרטים הנוספים ובחרו קטגוריה אחרת או ״ללא קטגוריה״."
                  : "לא ניתן לאמת את הקטגוריה כרגע. המתינו לטעינה או בחרו ״ללא קטגוריה״."}
              </p>
            )}
            {readOnly && (
              <p role="alert" className="mt-3 text-sm text-destructive">
                הוספת מוזמנים אינה זמינה כרגע. הפרטים נשארו בטופס.
              </p>
            )}
            {state === "rejected" && (
              <p role="alert" className="mt-3 text-sm text-destructive">
                הבקשה להוספת האורח נדחתה. בדקו את הפרטים ונסו שוב.
              </p>
            )}
            {state === "checking" && (
              <p role="status" className="mt-3 text-sm">
                בודקים את הרשימה בלי לשלוח את הפרטים שוב…
              </p>
            )}
            {reviewing && !busy && (
              <div className="mt-3 space-y-2 rounded-xl border border-border bg-secondary/60 p-3 text-sm">
                <p role="alert" className="font-semibold">
                  לא התקבל אישור שמירה. ייתכן שהקבוצה כבר נוספה.
                </p>
                {state === "unavailable" || listUnavailable ? (
                  <p>טעינת הרשימה נכשלה. רעננו אותה לפני ניסיון נוסף.</p>
                ) : (
                  <>
                    {matches.length ? (
                      <>
                        <p>קבוצות עם אותו שם או טלפון ברשימה ({matches.length})</p>
                        <ul className="max-h-28 space-y-1 overflow-y-auto">
                          {matches.map((g) => (
                            <li key={g.id} className="[overflow-wrap:anywhere]">
                              <bdi>{g.full_name}</bdi> ·{" "}
                              {g.group_size === 1 ? "מוזמן אחד" : `${g.group_size} מוזמנים`}
                              {g.phone && (
                                <>
                                  {" "}
                                  · <bdi dir="ltr">{g.phone}</bdi>
                                </>
                              )}
                            </li>
                          ))}
                        </ul>
                        <p>אם הקבוצה כבר מופיעה, סגרו את החלון כדי למנוע כפילות.</p>
                      </>
                    ) : (
                      <p>לא נמצאה קבוצה עם אותם פרטים. מומלץ לרענן שוב לפני שמנסים להוסיף אותה.</p>
                    )}
                    <button
                      type="button"
                      disabled={readOnly}
                      className="min-h-11 font-semibold underline disabled:opacity-50"
                      onClick={() => setState("editing")}
                    >
                      בדקתי, חזרה לעריכת הטיוטה
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="block min-h-11 rounded-xl border border-border bg-card px-3"
                  onClick={() => void checkList()}
                >
                  רענון הרשימה בלבד
                </button>
              </div>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={close}
                disabled={busy}
                className="min-h-11 rounded-xl border border-border px-4 text-sm hover:bg-secondary disabled:opacity-50"
              >
                {reviewing ? "חזרה לרשימה" : "ביטול"}
              </button>
              <button
                type="button"
                onClick={submit}
                disabled={!canSubmit}
                className="min-h-11 rounded-xl bg-rose px-4 text-sm font-medium text-white disabled:opacity-50"
              >
                {state === "saving" ? "מוסיפים…" : "הוסף לרשימה"}
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
