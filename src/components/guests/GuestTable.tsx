import { useEffect, useRef, useState, type FormEvent } from "react";
import { Trash2, Check, X, Info } from "lucide-react";
import {
  PAYMENT_METHODS,
  type Guest,
  type PaymentMethod,
  type ReceptionConflicts,
} from "@/hooks/useGuests";
import { arrivalPatch } from "@/lib/wedding-day";
import {
  parseGiftDraft,
  summarizeGifts,
  formatGiftAmount,
  storedGiftDraftAmount,
} from "@/lib/gifts";
import {
  labelForGuestAgeGroup,
  labelForGuestMealPreference,
  type GuestAgeGroup,
} from "@/lib/guest-domain";
import type { GuestMember } from "@/hooks/useGuestMembers";
import { GroupGiftSummary } from "./GroupGiftSummary";

type Props = {
  guests: Guest[];
  giftMethods: ReadonlyMap<string, string> | null;
  detailedGiftGuestIds: ReadonlySet<string>;
  receptionConflicts: ReceptionConflicts;
  membersByGuest?: Record<string, GuestMember[]>;
  readOnly?: boolean;
  attendanceLocked?: boolean;
  canViewGifts?: boolean;
  canEditGifts?: boolean;
  canViewAttendance?: boolean;
  onAttendanceBlocked?: () => void;
  onOpenDetails: (guest: Guest) => void;
  onUpdate: (id: string, updates: Partial<Guest>) => Promise<boolean>;
  onDelete: (id: string) => void;
};

function useReceptionSave(g: Guest, onUpdate: Props["onUpdate"], readOnly?: boolean) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const needsReview = draftRevision !== null && draftRevision !== g.updated_at;
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function save(updates: Partial<Guest>, onSuccess: () => void) {
    if (readOnly || needsReview || pendingRef.current) return;
    pendingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const ok = await onUpdate(g.id, updates);
      if (!mountedRef.current) return;
      if (ok) {
        setDraftRevision(null);
        onSuccess();
      } else setError("השמירה לא אושרה. בדקו את הנתונים לפני ניסיון נוסף.");
    } catch {
      if (mountedRef.current) setError("שגיאת תקשורת. לא התקבל אישור לשמירה.");
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }
  const review =
    needsReview && !readOnly ? (
      <div className="basis-full text-xs" role="alert">
        הנתונים השתנו מאז תחילת העריכה. השוו את הטיוטה לנתון שברשימה.
        <button
          type="button"
          className="mt-1 block min-h-10 rounded-lg border border-border px-2 font-medium"
          onClick={() => {
            setDraftRevision(g.updated_at);
            setError(null);
          }}
        >
          בדקתי, המשך עריכה
        </button>
      </div>
    ) : null;
  return {
    saving,
    error,
    setError,
    save,
    needsReview,
    review,
    startDraft: () => setDraftRevision((initial) => initial ?? g.updated_at),
    clearDraft: () => setDraftRevision(null),
  };
}

function ArrivalEditor({
  g,
  onUpdate,
  readOnly,
  attendanceLocked,
  onAttendanceBlocked,
}: {
  g: Guest;
  onUpdate: Props["onUpdate"];
  readOnly?: boolean;
  attendanceLocked?: boolean;
  onAttendanceBlocked?: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const { saving, error, setError, save, startDraft, clearDraft, needsReview, review } =
    useReceptionSave(g, onUpdate, readOnly);
  const storedCount = g.arrived === null ? "" : g.arrived ? (g.arrived_count ?? g.group_size) : 0;
  const positiveCount =
    typeof storedCount === "number" && storedCount > 0 && storedCount <= g.group_size
      ? storedCount
      : g.group_size;
  const cancel = () => {
    setDraft(null);
    clearDraft();
    setError(null);
  };
  const submit = (raw: string) => {
    if (readOnly || saving) return;
    if (attendanceLocked) {
      onAttendanceBlocked?.();
      return;
    }
    try {
      const count = /^\d+$/.test(raw) ? Number(raw) : NaN;
      void save(arrivalPatch(count, g.group_size), cancel);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "כמות המגיעים אינה תקינה.");
    }
  };

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (draft !== null) submit(draft);
      }}
      className="flex flex-wrap items-center gap-1.5"
    >
      <button
        type="button"
        disabled={readOnly || saving || draft !== null}
        onClick={() => submit(String(positiveCount))}
        aria-label="סמן הגיע"
        className={`inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg border text-xs disabled:opacity-50 ${
          g.arrived === true
            ? "border-emerald-600 bg-emerald-600/15 text-emerald-700"
            : "border-border bg-card text-muted-foreground hover:bg-secondary"
        }`}
      >
        <Check size={16} />
      </button>
      <button
        type="button"
        disabled={readOnly || saving || draft !== null}
        onClick={() => submit("0")}
        aria-label="סמן לא הגיע"
        className={`inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg border text-xs disabled:opacity-50 ${
          g.arrived === false
            ? "border-destructive bg-destructive/10 text-destructive"
            : "border-border bg-card text-muted-foreground hover:bg-secondary"
        }`}
      >
        <X size={16} />
      </button>
      <input
        type="number"
        inputMode="numeric"
        min={0}
        max={g.group_size}
        step={1}
        disabled={readOnly || saving}
        readOnly={attendanceLocked}
        className="min-h-9 w-20 rounded-lg border border-border bg-background px-2 text-sm"
        value={draft ?? storedCount}
        aria-label="כמה הגיעו"
        aria-invalid={!!error}
        onClick={() => {
          if (attendanceLocked && !readOnly) onAttendanceBlocked?.();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !saving) cancel();
        }}
        onChange={(event) => {
          startDraft();
          setDraft(event.target.value);
          setError(null);
        }}
      />
      {draft !== null && !readOnly && !attendanceLocked && (
        <>
          <button
            type="submit"
            disabled={saving || needsReview}
            className="min-h-9 rounded-lg border border-border px-2 text-xs font-medium hover:bg-secondary disabled:opacity-50"
          >
            שמור כמות
          </button>
          <button
            type="button"
            disabled={saving}
            className="min-h-9 rounded-lg px-2 text-xs hover:bg-secondary"
            onClick={cancel}
          >
            ביטול
          </button>
        </>
      )}
      {saving && (
        <span role="status" className="text-xs">
          שומר…
        </span>
      )}
      {draft !== null && !saving && (
        <span className="basis-full text-xs text-muted-foreground">
          הכמות בשדה היא טיוטה. ברשימה כרגע{" "}
          {storedCount === "" ? "טרם סומנה הגעה" : `${storedCount} מתוך ${g.group_size} הגיעו`}.
        </span>
      )}
      {review}
      {error && !needsReview && (
        <span role="alert" className="basis-full text-xs text-destructive">
          {error}
        </span>
      )}
    </form>
  );
}

function GiftEditor({
  g,
  giftMethods,
  detailedGiftGuestIds,
  onUpdate,
  readOnly,
}: Pick<Props, "giftMethods" | "detailedGiftGuestIds"> & {
  g: Guest;
  onUpdate: Props["onUpdate"];
  readOnly?: boolean;
}) {
  const [amountDraft, setAmountDraft] = useState("");
  const [methodDraft, setMethodDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState<ReturnType<typeof parseGiftDraft> | null>(null);
  const { saving, error, setError, save, startDraft, clearDraft, needsReview, review } =
    useReceptionSave(g, onUpdate, readOnly);
  const persistedAmount = storedGiftDraftAmount(g.gift_amount);
  const amount = dirty ? amountDraft : persistedAmount;
  const method = dirty ? methodDraft : (g.payment_method ?? "");
  const detailed = detailedGiftGuestIds.has(g.id);
  const locked = detailed || !giftMethods;
  if (!dirty && locked) {
    if (!giftMethods)
      return <span className="text-xs text-muted-foreground">ממתינים לאימות המתנות</span>;
    return (
      <div className="min-w-0 text-sm">
        <GroupGiftSummary amount={g.gift_amount} method={giftMethods.get(g.id)} />
        {!readOnly && <p className="text-xs text-muted-foreground">לעריכה עברו ל״מתנות מפורטות״</p>}
      </div>
    );
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (readOnly || !dirty || saving || locked) return;
    let parsed: ReturnType<typeof parseGiftDraft>;
    try {
      parsed = parseGiftDraft(amount, method, PAYMENT_METHODS);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "פרטי המתנה אינם תקינים.");
      return;
    }
    setSaved(null);
    void save(
      {
        gift_amount: parsed.amount,
        payment_method: parsed.paymentMethod as PaymentMethod | null,
      },
      () => {
        setDirty(false);
        setSaved(parsed);
      },
    );
  };

  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-1.5">
      <input
        type="text"
        inputMode="decimal"
        disabled={readOnly || saving || locked}
        className="min-h-9 w-24 rounded-lg border border-border bg-background px-2 text-sm"
        value={amount}
        onChange={(event) => {
          startDraft();
          setAmountDraft(event.target.value);
          setMethodDraft(method);
          setDirty(true);
          setSaved(null);
          setError(null);
        }}
        aria-label={`סכום מתנה עבור ${g.full_name}`}
      />
      <select
        disabled={readOnly || saving || locked}
        className="min-h-9 rounded-lg border border-border bg-background px-2 text-sm"
        value={method}
        onChange={(event) => {
          startDraft();
          setMethodDraft(event.target.value);
          setAmountDraft(amount);
          setDirty(true);
          setSaved(null);
          setError(null);
        }}
        aria-label={`אמצעי תשלום עבור ${g.full_name}`}
      >
        <option value="">—</option>
        {PAYMENT_METHODS.map((value) => (
          <option key={value} value={value}>
            {value}
          </option>
        ))}
      </select>
      {!readOnly && (
        <button
          type="submit"
          disabled={!dirty || saving || needsReview || locked}
          className="min-h-9 rounded-lg border border-border px-2 text-xs font-medium hover:bg-secondary disabled:opacity-50"
        >
          {saving ? "שומר…" : "שמור מתנה"}
        </button>
      )}
      {dirty && !saving && !readOnly && (
        <button
          type="button"
          className="min-h-9 rounded-lg px-2 text-xs hover:bg-secondary"
          onClick={() => {
            clearDraft();
            setDirty(false);
            setError(null);
          }}
          aria-label={`ביטול עריכת מתנה עבור ${g.full_name}`}
        >
          ביטול
        </button>
      )}
      {dirty && !saving && (
        <span className="basis-full text-xs text-muted-foreground">
          פרטי המתנה בשדות הם טיוטה. ברשימה כרגע {formatGiftAmount(g.gift_amount ?? 0)} ·{" "}
          {giftMethods ? (giftMethods.get(g.id) ?? "ללא אמצעי תשלום") : "פירוט המתנות לא אומת"}.
          {detailed && " לקבוצה יש מתנות מפורטות. ערכו אותן בנפרד."}
        </span>
      )}
      {saved &&
        !dirty &&
        !readOnly &&
        saved.amount === (g.gift_amount ?? 0) &&
        saved.paymentMethod === g.payment_method && (
          <span role="status" className="text-xs text-emerald-700">
            נשמר
          </span>
        )}
      {review}
      {error && !needsReview && (
        <span role="alert" className="basis-full text-xs text-destructive">
          {error}
        </span>
      )}
    </form>
  );
}

function GroupSummary({ g, members }: { g: Guest; members: GuestMember[] }) {
  const ageCounts = members.reduce<Record<GuestAgeGroup, number>>(
    (acc, member) => {
      const key = member.age_group as GuestAgeGroup | null;
      if (key === "adult" || key === "child" || key === "infant") acc[key] += 1;
      return acc;
    },
    { adult: 0, child: 0, infant: 0 },
  );
  const parts = [
    g.group_category,
    g.relationship,
    g.needs_transport ? `הסעה${g.pickup_location ? ` · ${g.pickup_location}` : ""}` : null,
    members.length
      ? (Object.entries(ageCounts) as [GuestAgeGroup, number][])
          .filter(([, count]) => count > 0)
          .map(([ageGroup, count]) => `${labelForGuestAgeGroup(ageGroup)} ${count}`)
          .join(" · ")
      : null,
  ].filter(Boolean);

  if (parts.length === 0) return null;

  return (
    <div className="mt-1 flex flex-wrap gap-1.5">
      {parts.map((part) => (
        <span
          key={part}
          className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground"
        >
          {part}
        </span>
      ))}
    </div>
  );
}

function memberMealSummary(members: GuestMember[]) {
  return members
    .map((member) => labelForGuestMealPreference(member.meal_preference))
    .filter(Boolean)
    .slice(0, 2)
    .join(" · ");
}

function GuestCard({
  g,
  giftMethods,
  detailedGiftGuestIds,
  members,
  receptionConflicts,
  onUpdate,
  onDelete,
  onOpenDetails,
  readOnly,
  attendanceLocked,
  onAttendanceBlocked,
  canViewGifts = true,
  canEditGifts = true,
  canViewAttendance = true,
}: { g: Guest; members: GuestMember[] } & Omit<Props, "guests" | "membersByGuest">) {
  const receptionReadOnly = readOnly || receptionConflicts.has(g.id);
  return (
    <div className="rounded-2xl bg-card p-4 shadow-sm ring-1 ring-border transition-all duration-300 hover:shadow-md">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate font-semibold text-foreground">{g.full_name}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {g.group_size} אנשים{g.side ? ` · ${g.side}` : ""}
          </div>
          <GroupSummary g={g} members={members} />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {canViewAttendance && (
          <ArrivalEditor
            g={g}
            onUpdate={onUpdate}
            readOnly={receptionReadOnly}
            attendanceLocked={attendanceLocked}
            onAttendanceBlocked={onAttendanceBlocked}
          />
        )}
        {canViewGifts && (
          <GiftEditor
            g={g}
            giftMethods={giftMethods}
            detailedGiftGuestIds={detailedGiftGuestIds}
            onUpdate={onUpdate}
            readOnly={receptionReadOnly || !canEditGifts}
          />
        )}
        <button
          onClick={() => onOpenDetails(g)}
          className="ms-auto inline-flex min-h-9 items-center gap-1 rounded-lg border border-border px-2 text-xs text-muted-foreground hover:bg-secondary"
        >
          <Info size={14} /> פרטים
        </button>
      </div>
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
        <span>{g.phone || g.email || g.notes || "אין פרטים נוספים"}</span>
        {members.length > 0 && (
          <span>{memberMealSummary(members) || `${members.length} פורטו`}</span>
        )}
      </div>
      {!readOnly && (
        <button
          onClick={() => onDelete(g.id)}
          className="mt-3 inline-flex min-h-9 items-center gap-1 rounded-lg border border-destructive/40 px-3 text-xs text-destructive hover:bg-destructive/10"
        >
          <Trash2 size={14} /> מחק אורח
        </button>
      )}
    </div>
  );
}

const GROUPS_PER_STEP = 50;

export function GuestTable({
  guests,
  giftMethods,
  detailedGiftGuestIds,
  receptionConflicts,
  membersByGuest = {},
  onUpdate,
  onDelete,
  onOpenDetails,
  readOnly,
  attendanceLocked,
  onAttendanceBlocked,
  canViewGifts = true,
  canEditGifts = true,
  canViewAttendance = true,
}: Props) {
  // Expand in place so an open gift or attendance editor keeps its draft.
  // Only the rendered cards and rows are bounded. Totals cover every match.
  const [visibleCount, setVisibleCount] = useState(GROUPS_PER_STEP);
  const visible = guests.slice(0, visibleCount);
  let giftTotal: number | null = null;
  if (canViewGifts) {
    try {
      const summary = summarizeGifts(guests);
      giftTotal = summary.invalidGiftRows === 0 ? summary.total : null;
    } catch {
      giftTotal = null;
    }
  }
  if (guests.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-border bg-card p-8 text-center text-sm text-muted-foreground">
        אין אורחים להצגה
      </div>
    );
  }

  return (
    <>
      {guests.length > GROUPS_PER_STEP && (
        <p role="status" className="text-sm text-muted-foreground">
          מוצגות {visible.length} מתוך {guests.length} קבוצות · החיפוש כולל את כל הרשימה
        </p>
      )}
      {/* Mobile cards */}
      <div className="space-y-3 md:hidden">
        {visible.map((g) => (
          <GuestCard
            key={g.id}
            g={g}
            giftMethods={giftMethods}
            detailedGiftGuestIds={detailedGiftGuestIds}
            receptionConflicts={receptionConflicts}
            members={membersByGuest[g.id] ?? []}
            onUpdate={onUpdate}
            onDelete={onDelete}
            onOpenDetails={onOpenDetails}
            readOnly={readOnly}
            attendanceLocked={attendanceLocked}
            onAttendanceBlocked={onAttendanceBlocked}
            canViewGifts={canViewGifts}
            canEditGifts={canEditGifts}
            canViewAttendance={canViewAttendance}
          />
        ))}
      </div>

      {/* Desktop table */}
      <div className="hidden overflow-hidden rounded-2xl bg-card shadow-sm ring-1 ring-border md:block">
        <table className="w-full text-right text-sm">
          <thead className="bg-secondary/60 text-xs text-muted-foreground">
            <tr>
              <th className="p-3 font-medium">שם</th>
              <th className="p-3 font-medium">כמות</th>
              <th className="p-3 font-medium">צד</th>
              <th className="p-3 font-medium">פרטים</th>
              <th className="p-3 font-medium">טלפון</th>
              {canViewAttendance && <th className="p-3 font-medium">הגעה וכמות</th>}
              {canViewGifts && (
                <th colSpan={2} className="p-3 font-medium">
                  מתנה ואמצעי תשלום
                </th>
              )}
              <th className="p-3" />
            </tr>
          </thead>
          <tbody>
            {visible.map((g) => (
              <tr key={g.id} className="border-t border-border align-middle">
                <td className="p-3 font-medium text-foreground">
                  {g.full_name}
                  {g.notes && <div className="text-xs text-muted-foreground">{g.notes}</div>}
                </td>
                <td className="p-3">{g.group_size}</td>
                <td className="p-3">{g.side ?? "—"}</td>
                <td className="max-w-52 p-3">
                  <GroupSummary g={g} members={membersByGuest[g.id] ?? []} />
                </td>
                <td className="p-3 text-muted-foreground">{g.phone ?? "—"}</td>
                {canViewAttendance && (
                  <td className="p-3">
                    <ArrivalEditor
                      g={g}
                      onUpdate={onUpdate}
                      readOnly={readOnly || receptionConflicts.has(g.id)}
                      attendanceLocked={attendanceLocked}
                      onAttendanceBlocked={onAttendanceBlocked}
                    />
                  </td>
                )}
                {canViewGifts && (
                  <td colSpan={2} className="p-3">
                    <GiftEditor
                      g={g}
                      giftMethods={giftMethods}
                      detailedGiftGuestIds={detailedGiftGuestIds}
                      onUpdate={onUpdate}
                      readOnly={readOnly || !canEditGifts || receptionConflicts.has(g.id)}
                    />
                  </td>
                )}
                <td className="p-3">
                  <button
                    onClick={() => onOpenDetails(g)}
                    aria-label="פרטי קבוצה"
                    className="me-1 rounded-lg p-2 text-muted-foreground hover:bg-secondary"
                  >
                    <Info size={16} />
                  </button>
                  {!readOnly && (
                    <button
                      onClick={() => onDelete(g.id)}
                      aria-label="מחק"
                      className="rounded-lg p-2 text-destructive hover:bg-destructive/10"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {visible.length < guests.length && (
        <button
          type="button"
          className="min-h-11 w-full rounded-xl border border-border bg-card px-4 py-2 text-sm font-medium text-primary-deep hover:bg-secondary"
          onClick={() => setVisibleCount((count) => count + GROUPS_PER_STEP)}
        >
          הצגת קבוצות נוספות ({Math.min(GROUPS_PER_STEP, guests.length - visible.length)})
        </button>
      )}
      <div className="mt-3 text-xs text-muted-foreground md:hidden">
        {canViewGifts
          ? giftTotal === null
            ? "סיכום המתנות ברשימה אינו זמין"
            : `סה״כ מתנות ברשימה: ${formatGiftAmount(giftTotal)}`
          : "מתנות מוסתרות בהרשאה הנוכחית"}
      </div>
    </>
  );
}
