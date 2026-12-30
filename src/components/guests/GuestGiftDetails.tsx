import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Guest } from "@/hooks/useGuests";
import type { GuestMember } from "@/hooks/useGuestMembers";
import {
  type GiftDraft,
  type GuestGift,
  type GiftMutationResult,
  type useGuestGifts,
} from "@/hooks/useGuestGifts";
import { formatGiftAmount, parseGiftDraft } from "@/lib/gifts";
import { contactSearch } from "@/lib/contact-import";
import { formatDate, invalidOptionalDate } from "@/lib/payments";
import { GiftLedger } from "./GiftLedger";
import { useIsraelToday } from "@/hooks/useIsraelToday";
import { wholeAgorot } from "@/lib/agorot";
import type { groupGiftLedger } from "@/lib/gift-methods";

const METHODS = ["מזומן", "העברה", "צ'ק", "אפליקציה", "Bit", "PayBox", "לא ידוע"];

type FormState = {
  id: string;
  version: number | null;
  guestId: string;
  memberId: string;
  amount: string;
  method: string;
  receivedOn: string;
  checkDueOn: string;
  depositStatus: "pending" | "deposited";
  depositedOn: string;
  notes: string;
};

function newGiftId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function newForm(guestId: string): FormState {
  return {
    id: newGiftId(),
    version: null,
    guestId,
    memberId: "",
    amount: "",
    method: "מזומן",
    receivedOn: "",
    checkDueOn: "",
    depositStatus: "pending",
    depositedOn: "",
    notes: "",
  };
}

function editForm(gift: GuestGift): FormState {
  return {
    id: gift.id,
    version: gift.version,
    guestId: gift.guest_id,
    memberId: gift.member_id ?? "",
    amount: String(gift.amount),
    method: gift.payment_method ?? "",
    receivedOn: gift.received_on ?? "",
    checkDueOn: gift.check_due_on ?? "",
    depositStatus: gift.deposit_status === "deposited" ? "deposited" : "pending",
    depositedOn: gift.deposited_on ?? "",
    notes: gift.notes ?? "",
  };
}

function parseForm(form: FormState): GiftDraft {
  const { amount, paymentMethod } = parseGiftDraft(form.amount, form.method, METHODS);
  if (amount <= 0) throw new Error("הזינו סכום מתנה גדול מאפס.");
  if (!form.guestId) throw new Error("בחרו קבוצת מוזמנים.");
  if (form.notes.length > 2000) throw new Error("ההערה ארוכה מדי (עד 2,000 תווים).");
  const isCheck = paymentMethod === "צ'ק";
  if (isCheck && form.depositStatus === "deposited" && !form.depositedOn) {
    throw new Error("כדי לסמן צ'ק כהופקד, הזינו תאריך הפקדה.");
  }
  return {
    id: form.id,
    expectedVersion: form.version,
    guestId: form.guestId,
    memberId: form.memberId || null,
    amount,
    paymentMethod,
    receivedOn: form.receivedOn || null,
    checkDueOn: isCheck ? form.checkDueOn || null : null,
    depositStatus: isCheck ? form.depositStatus : "not_applicable",
    depositedOn: isCheck && form.depositStatus === "deposited" ? form.depositedOn : null,
    notes: form.notes.trim() || null,
  };
}

function giftGroupLabels(guests: readonly Guest[]) {
  const counts = new Map<string, number>();
  const key = (guest: Guest) => guest.full_name.trim().normalize().toLowerCase();
  for (const guest of guests) counts.set(key(guest), (counts.get(key(guest)) ?? 0) + 1);
  return new Map(
    guests.map((guest) => {
      if (counts.get(key(guest)) === 1) return [guest.id, guest.full_name] as const;
      const digits = guest.phone?.replace(/\D/g, "");
      const label = [
        guest.full_name,
        guest.side,
        digits && digits.length > 4 ? "טלפון מסתיים ב־" + digits.slice(-4) : null,
        guest.group_category,
        guest.group_size === 1 ? "מוזמן אחד" : guest.group_size + " מוזמנים",
      ]
        .filter(Boolean)
        .join(" · ");
      return [guest.id, label] as const;
    }),
  );
}

const GROUP_PAGE_SIZE = 50;

function GiftGroupPicker({
  guests,
  labels,
  membersByGuest,
  value,
  locked,
  saving,
  onChange,
}: {
  guests: readonly Guest[];
  labels: ReadonlyMap<string, string>;
  membersByGuest: Record<string, GuestMember[]>;
  value: string;
  locked: boolean;
  saving: boolean;
  onChange: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(GROUP_PAGE_SIZE);
  const matches = useMemo(() => {
    if (locked) return [];
    if (!search.trim()) return guests;
    const match = contactSearch(search);
    return guests.filter(
      (guest) =>
        match(guest.full_name, guest.phone ? [guest.phone] : []) ||
        membersByGuest[guest.id]?.some((person) => match(person.full_name ?? "", [])),
    );
  }, [locked, search, guests, membersByGuest]);
  const visible = matches.slice(0, limit);
  const selected = labels.get(value);
  const keepSelected = selected && !visible.some((guest) => guest.id === value);
  return (
    <div className="min-w-0 space-y-2 sm:col-span-2">
      {!locked && (guests.length > 1 || search) && (
        <label className="block text-xs">
          חיפוש קבוצה למתנה
          <input
            type="search"
            value={search}
            disabled={saving}
            autoComplete="off"
            placeholder="שם הקבוצה, שם משתתף או טלפון"
            className="mt-1 min-h-11 w-full rounded-lg border border-border bg-card px-3 text-sm"
            onChange={(event) => {
              setSearch(event.target.value);
              setLimit(GROUP_PAGE_SIZE);
              onChange("");
            }}
          />
        </label>
      )}
      <label className="block min-w-0 text-xs">
        קבוצת הזמנה
        <select
          value={selected ? value : ""}
          disabled={locked || saving}
          required
          onChange={(event) => onChange(event.target.value)}
          className="mt-1 min-h-11 w-full min-w-0 rounded-lg border border-border bg-card px-2 text-sm"
        >
          <option value="">בחרו קבוצה</option>
          {keepSelected && <option value={value}>{selected}</option>}
          {visible.map((guest) => (
            <option key={guest.id} value={guest.id}>
              {labels.get(guest.id)}
            </option>
          ))}
        </select>
      </label>
      {value && !selected ? (
        <p role="alert" className="text-xs text-destructive">
          הקבוצה שנבחרה כבר אינה ברשימה. בדקו את השיוך לפני השמירה.
        </p>
      ) : selected ? (
        <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          המתנה תשויך לקבוצה <bdi>{selected}</bdi>
        </p>
      ) : (
        <p role="status" className="text-xs text-muted-foreground">
          {matches.length
            ? `מוצגות ${visible.length} מתוך ${matches.length} קבוצות`
            : "לא נמצאו קבוצות. נסו שם או מספר טלפון אחר."}
        </p>
      )}
      {matches.length > limit && (
        <button
          type="button"
          disabled={saving}
          onClick={() => setLimit((count) => count + GROUP_PAGE_SIZE)}
          className="min-h-11 text-sm underline"
        >
          הצג עוד קבוצות
        </button>
      )}
    </div>
  );
}

export function GuestGiftDetails({
  eventId,
  guests,
  membersByGuest,
  readOnly,
  onChanged,
  gifts,
  ledger,
}: {
  eventId: string;
  guests: readonly Guest[];
  membersByGuest: Record<string, GuestMember[]>;
  readOnly: boolean;
  onChanged: () => Promise<unknown>;
  gifts: ReturnType<typeof useGuestGifts>;
  ledger: ReturnType<typeof groupGiftLedger<GuestGift>> | null;
}) {
  const [form, setForm] = useState<FormState | null>(null);
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (form?.id) {
      editor.current?.focus({ preventScroll: true });
      editor.current?.scrollIntoView({ block: "nearest" });
    }
  }, [form?.id]);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const guestNames = useMemo(() => giftGroupLabels(guests), [guests]);
  const selectedGroup = form && guestNames.has(form.guestId);
  const missingMember =
    form?.memberId && !membersByGuest[form.guestId]?.some((member) => member.id === form.memberId);
  const memberNames = useMemo(
    () =>
      new Map(
        Object.values(membersByGuest)
          .flat()
          .map((member) => [member.id, member.full_name?.trim() || "משתתף ללא שם"]),
      ),
    [membersByGuest],
  );
  const ready = gifts.loadedEventId === eventId && !gifts.error;
  const today = useIsraelToday();
  const methodSummary = ledger?.summary;
  const report = useMemo(() => {
    if (!ready || !methodSummary) return null;
    const guestSides = new Map(guests.map((g) => [g.id, g.side]));
    const sides = new Map<string, { cents: number; count: number }>();
    let pendingCheckCents = 0;
    let futureCheckCents = 0;
    for (const gift of gifts.entries) {
      const cents = wholeAgorot(gift.amount);
      if (cents === null) return null;
      if (cents === 0) continue;
      const side = guestSides.get(gift.guest_id) ?? "לא שויך";
      const bySide = sides.get(side) ?? { cents: 0, count: 0 };
      bySide.cents += cents;
      bySide.count++;
      sides.set(side, bySide);
      if (gift.payment_method === "צ'ק" && gift.deposit_status === "pending") {
        pendingCheckCents += cents;
        if (gift.check_due_on && gift.check_due_on > today) futureCheckCents += cents;
      }
    }
    return { sides, pendingCheckCents, futureCheckCents, ...methodSummary };
  }, [gifts.entries, guests, ready, methodSummary, today]);

  const update = (patch: Partial<FormState>) => {
    setForm((current) => (current ? { ...current, ...patch } : null));
    setMessage(null);
  };

  const finish = async (result: GiftMutationResult, successMessage: string) => {
    if (!mountedRef.current) return;
    if (result.ok) setForm(null);
    const message = result.ok ? (result.warning ?? successMessage) : result.message;
    // A lost response or a conflict can change the group's projected total.
    // Reconcile it even on failure, preserving the user's unconfirmed form.
    const refreshed = await onChanged().catch(() => false);
    if (mountedRef.current) {
      setMessage(
        refreshed === false ? message + " הסיכום לא התעדכן. רעננו את רשימת המוזמנים." : message,
      );
    }
  };

  const save = async () => {
    if (!form || readOnly || !ready || pendingRef.current) return;
    const date = Array.from(
      editor.current?.querySelectorAll<HTMLInputElement>('input[type="date"]') ?? [],
    ).find(invalidOptionalDate);
    if (date) {
      setMessage("השלימו תאריך תקין עם שנה בת ארבע ספרות או נקו את השדה האופציונלי כולו.");
      date.focus();
      return;
    }
    let draft: GiftDraft;
    try {
      draft = parseForm(form);
      if (!guestNames.has(draft.guestId)) throw new Error("הקבוצה שנבחרה כבר אינה ברשימה.");
      if (
        draft.memberId &&
        !membersByGuest[draft.guestId]?.some((member) => member.id === draft.memberId)
      ) {
        throw new Error("המשתתף אינו שייך לקבוצת ההזמנה שנבחרה.");
      }
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : "פרטי המתנה אינם תקינים.");
      return;
    }
    pendingRef.current = true;
    setSaving(true);
    setMessage(null);
    try {
      await finish(await gifts.save(draft), "המתנה נשמרה.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const remove = async (gift: GuestGift) => {
    if (readOnly || !ready || pendingRef.current || !window.confirm("למחוק את רישום המתנה הזה?"))
      return;
    pendingRef.current = true;
    setSaving(true);
    setMessage(null);
    try {
      await finish(await gifts.remove(gift), "רישום המתנה נמחק.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const renderGift = (gift: GuestGift, side?: string) => (
    <li key={gift.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="font-medium">
          {guestNames.get(gift.guest_id) ?? "קבוצת מוזמנים"}
          {gift.member_id ? ` · ${memberNames.get(gift.member_id) ?? "שם המשתתף לא זמין"}` : ""}
        </p>
        <p className="text-xs text-muted-foreground">
          {side && side + " · "}
          {gift.payment_method ?? "אמצעי לא צוין"}
          {gift.received_on ? ` · קבלה ${formatDate(gift.received_on)}` : ""}
          {gift.payment_method === "צ'ק"
            ? ` · ${gift.deposit_status === "deposited" ? "הופקד" : "טרם הופקד"}`
            : ""}
        </p>
        {gift.payment_method === "צ'ק" && (
          <p className="text-xs text-muted-foreground">
            {gift.check_due_on ? "פירעון " + formatDate(gift.check_due_on) : "ללא מועד פירעון"}
            {gift.deposited_on && " · הפקדה " + formatDate(gift.deposited_on)}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <strong className="tabular-nums">{formatGiftAmount(gift.amount)}</strong>
        {!readOnly && (
          <>
            <button
              type="button"
              disabled={saving || !!form}
              onClick={() => {
                setForm(editForm(gift));
                setMessage(null);
              }}
              className="min-h-10 rounded-lg border border-border px-2 text-xs disabled:opacity-50"
            >
              ערוך
            </button>
            <button
              type="button"
              disabled={saving || !!form}
              onClick={() => void remove(gift)}
              className="min-h-10 rounded-lg border border-destructive/30 px-2 text-xs text-destructive disabled:opacity-50"
            >
              מחק
            </button>
          </>
        )}
      </div>
    </li>
  );
  // Legacy zero-amount records can contain notes. Keep them accessible outside the positive ledger.
  const zeroGifts = ready && ledger ? gifts.entries.filter((gift) => gift.amount === 0) : [];

  return (
    <section
      id="guest-gift-details"
      className="rounded-2xl border border-border bg-card p-4 shadow-sm sm:p-5"
      aria-label="מתנות מפורטות"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-lg text-foreground">מתנות מפורטות</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            אפשר לרשום כמה מתנות לקבוצת הזמנה, ולשייך מתנה למשתתף מסוים אם הוספתם פירוט אישי. הסיכום
            למעלה מתעדכן מהרישומים האלה.
          </p>
        </div>
        {!readOnly && ready && (
          <button
            type="button"
            onClick={() => {
              setForm(newForm(guests.length === 1 ? guests[0].id : ""));
              setMessage(null);
            }}
            disabled={guests.length === 0 || saving || !!form}
            className="min-h-10 rounded-lg bg-rose px-4 text-sm font-medium text-white disabled:opacity-50"
          >
            הוסף מתנה
          </button>
        )}
      </div>

      {gifts.loading && <p className="mt-3 text-sm text-muted-foreground">טוענים מתנות…</p>}
      {gifts.error && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {gifts.error}{" "}
          <button type="button" onClick={() => void gifts.refresh()} className="underline">
            נסו שוב
          </button>
        </p>
      )}
      {message && (!form || readOnly || !ready) && (
        <p role="status" className="mt-3 text-sm text-foreground">
          {message}
        </p>
      )}
      {ready && gifts.entries.length === 0 && (
        <p className="mt-3 text-sm text-muted-foreground">עדיין אין מתנות מפורטות.</p>
      )}

      {report && (
        <div className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
          <div className="rounded-lg bg-secondary/60 p-3">
            <span className="block text-xs text-muted-foreground">סך מתנות לפי הרישומים</span>
            <strong>{formatGiftAmount(report.total)}</strong>
          </div>
          <div className="rounded-lg bg-secondary/60 p-3">
            <span className="block text-xs text-muted-foreground">צ׳קים שטרם הופקדו</span>
            <strong>{formatGiftAmount(report.pendingCheckCents / 100)}</strong>
          </div>
          <div className="rounded-lg bg-secondary/60 p-3">
            <span className="block text-xs text-muted-foreground">צ׳קים עתידיים שטרם הופקדו</span>
            <strong>{formatGiftAmount(report.futureCheckCents / 100)}</strong>
          </div>
          <div className="rounded-lg border border-border p-3 sm:col-span-2">
            <h3 className="font-medium">לפי אמצעי קבלה</h3>
            {report.byPaymentMethod.map(({ label, entries, total }) => (
              <p key={label} className="mt-1 flex justify-between gap-2">
                <span>
                  {label} · {entries === 1 ? "רישום אחד" : `${entries} רישומים`}
                </span>
                <strong>{formatGiftAmount(total)}</strong>
              </p>
            ))}
          </div>
          <div className="rounded-lg border border-border p-3">
            <h3 className="font-medium">לפי צד</h3>
            {[...report.sides.entries()].map(([side, value]) => (
              <p key={side} className="mt-1 flex justify-between gap-2">
                <span>
                  {side} · {value.count} רישומים
                </span>
                <strong>{formatGiftAmount(value.cents / 100)}</strong>
              </p>
            ))}
          </div>
        </div>
      )}

      <GiftLedger
        entries={ready ? ledger?.entries : undefined}
        memberNames={memberNames}
        today={today}
        renderEntry={renderGift}
      />
      {zeroGifts.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-sm">
            רישומים ללא סכום ({zeroGifts.length})
          </summary>
          <ul className="divide-y divide-border">{zeroGifts.map((gift) => renderGift(gift))}</ul>
        </details>
      )}

      {form && !readOnly && ready && (
        <div
          ref={editor}
          tabIndex={-1}
          role="group"
          className="mt-5 grid gap-3 rounded-xl border border-border bg-background p-4 sm:grid-cols-2"
          aria-label="עריכת מתנה"
        >
          <GiftGroupPicker
            key={form.id}
            guests={guests}
            membersByGuest={membersByGuest}
            labels={guestNames}
            value={form.guestId}
            locked={form.version !== null}
            saving={saving}
            onChange={(guestId) => update({ guestId, memberId: "" })}
          />
          <label className="text-xs">
            משתתף (אופציונלי)
            <select
              value={form.memberId}
              disabled={
                saving ||
                !selectedGroup ||
                !!gifts.entries.find((gift) => gift.id === form.id)?.legacy_slot
              }
              onChange={(event) => update({ memberId: event.target.value })}
              className="mt-1 min-h-10 w-full rounded-lg border border-border bg-card px-2 text-sm"
            >
              <option value="">ללא שיוך אישי</option>
              {missingMember && (
                <option value={form.memberId} disabled>
                  המשתתף אינו זמין. בדקו את השיוך.
                </option>
              )}
              {(membersByGuest[form.guestId] ?? []).map((member) => (
                <option key={member.id} value={member.id}>
                  {memberNames.get(member.id)}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            סכום
            <input
              required
              inputMode="decimal"
              value={form.amount}
              disabled={saving}
              onChange={(event) => update({ amount: event.target.value })}
              className="mt-1 min-h-10 w-full rounded-lg border border-border bg-card px-2 text-sm"
            />
          </label>
          <label className="text-xs">
            אמצעי קבלה
            <select
              value={form.method}
              disabled={saving}
              onChange={(event) =>
                update({
                  method: event.target.value,
                  checkDueOn: "",
                  depositedOn: "",
                  depositStatus: "pending",
                })
              }
              className="mt-1 min-h-10 w-full rounded-lg border border-border bg-card px-2 text-sm"
            >
              <option value="">לא צוין</option>
              {METHODS.map((method) => (
                <option key={method} value={method}>
                  {method}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            תאריך קבלה (אופציונלי)
            <input
              type="date"
              value={form.receivedOn}
              disabled={saving}
              onChange={(event) => update({ receivedOn: event.target.value })}
              className="mt-1 min-h-10 w-full rounded-lg border border-border bg-card px-2 text-sm"
            />
          </label>
          {form.method === "צ'ק" && (
            <>
              <label className="text-xs">
                תאריך פירעון (אופציונלי)
                <input
                  type="date"
                  value={form.checkDueOn}
                  disabled={saving}
                  onChange={(event) => update({ checkDueOn: event.target.value })}
                  className="mt-1 min-h-10 w-full rounded-lg border border-border bg-card px-2 text-sm"
                />
              </label>
              <label className="text-xs">
                מצב הפקדה
                <select
                  value={form.depositStatus}
                  disabled={saving}
                  onChange={(event) =>
                    update({
                      depositStatus: event.target.value as FormState["depositStatus"],
                      depositedOn: "",
                    })
                  }
                  className="mt-1 min-h-10 w-full rounded-lg border border-border bg-card px-2 text-sm"
                >
                  <option value="pending">טרם הופקד</option>
                  <option value="deposited">הופקד</option>
                </select>
              </label>
              {form.depositStatus === "deposited" && (
                <label className="text-xs">
                  תאריך הפקדה
                  <input
                    type="date"
                    value={form.depositedOn}
                    disabled={saving}
                    onChange={(event) => update({ depositedOn: event.target.value })}
                    className="mt-1 min-h-10 w-full rounded-lg border border-border bg-card px-2 text-sm"
                  />
                </label>
              )}
            </>
          )}
          <label className="text-xs sm:col-span-2">
            הערה (אופציונלית)
            <textarea
              maxLength={2000}
              value={form.notes}
              disabled={saving}
              onChange={(event) => update({ notes: event.target.value })}
              className="mt-1 min-h-20 w-full rounded-lg border border-border bg-card px-2 py-2 text-sm"
            />
          </label>
          {message && (
            <p role="alert" className="text-sm text-destructive sm:col-span-2">
              {message}
            </p>
          )}
          <div className="flex gap-2 sm:col-span-2">
            <button
              type="button"
              disabled={saving || !selectedGroup || !!missingMember}
              onClick={() => void save()}
              className="min-h-11 rounded-lg bg-rose px-4 text-sm font-medium text-white disabled:opacity-50"
            >
              {saving ? "שומר…" : "שמור מתנה"}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setMessage(null);
                setForm(null);
              }}
              className="min-h-10 rounded-lg border border-border px-4 text-sm"
            >
              ביטול
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
