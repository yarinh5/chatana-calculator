import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { newSecureUuid } from "@/lib/secure-uuid";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  GUEST_AGE_GROUPS,
  GUEST_MEAL_PREFERENCES,
  type GuestAgeGroup,
  type GuestMealPreference,
} from "@/lib/guest-domain";
import { type Guest, type GuestSide } from "@/hooks/useGuests";
import { SIDES } from "@/lib/guest-domain";
import type { GuestMember, GuestMemberUpdate, NewGuestMember } from "@/hooks/useGuestMembers";

type MemberDraft = {
  full_name: string;
  age_group: GuestAgeGroup | "";
  meal_preference: GuestMealPreference | "";
  dietary_notes: string;
  accessibility_notes: string;
};

type Props = {
  canViewAttendance: boolean;
  canViewGifts: boolean;
  categories: readonly import("@/hooks/useGuestCategories").GuestCategory[];
  categoriesAvailable: boolean;
  guest: Guest | null;
  members: GuestMember[];
  open: boolean;
  readOnly?: boolean;
  loadingMembers?: boolean;
  membersError?: string | null;
  onRetryMembers?: () => void;
  onClose: () => void;
  onUpdateGuest: (
    id: string,
    updates: Partial<Guest>,
    onCommitted: (revision: string) => void,
  ) => Promise<boolean>;
  onAddMember: (guestId: string, values: NewGuestMember, id: string) => Promise<boolean>;
  onUpdateMember: (member: GuestMember, updates: GuestMemberUpdate) => Promise<boolean>;
  onDeleteMember: (member: GuestMember) => Promise<boolean>;
};

const field = "min-h-10 w-full rounded-lg border border-border bg-background px-3 text-sm";

function toDraft(member?: GuestMember): MemberDraft {
  return {
    full_name: member?.full_name ?? "",
    age_group: (member?.age_group as GuestAgeGroup | null) ?? "",
    meal_preference: (member?.meal_preference as GuestMealPreference | null) ?? "",
    dietary_notes: member?.dietary_notes ?? "",
    accessibility_notes: member?.accessibility_notes ?? "",
  };
}

function toMemberPayload(draft: MemberDraft): NewGuestMember {
  return {
    full_name: draft.full_name.trim() || null,
    age_group: draft.age_group || null,
    meal_preference: draft.meal_preference || null,
    dietary_notes: draft.dietary_notes.trim() || null,
    accessibility_notes: draft.accessibility_notes.trim() || null,
  };
}

export function GuestDetailsDialog({
  canViewAttendance,
  canViewGifts,
  categories,
  categoriesAvailable,
  guest,
  members,
  open,
  readOnly,
  loadingMembers,
  membersError,
  onRetryMembers,
  onClose,
  onUpdateGuest,
  onAddMember,
  onUpdateMember,
  onDeleteMember,
}: Props) {
  const [fullName, setFullName] = useState("");
  const [groupSize, setGroupSize] = useState(1);
  const [side, setSide] = useState<GuestSide>("משותף");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [groupCategory, setGroupCategory] = useState("");
  const [relationship, setRelationship] = useState("");
  const [needsTransport, setNeedsTransport] = useState(false);
  const [pickupLocation, setPickupLocation] = useState("");
  const [notes, setNotes] = useState("");
  const [groupError, setGroupError] = useState("");
  const [savingGroup, setSavingGroup] = useState(false);
  const [newMember, setNewMember] = useState<MemberDraft>(toDraft());
  const [savingMemberId, setSavingMemberId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<
    Record<string, { revision: string | null; fields: MemberDraft }>
  >({});
  const memberBusy = useRef(false);
  const pendingAddition = useRef<string | null>(null);
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const savingRef = useRef(false);

  const loadGroup = useCallback((guest: Guest) => {
    setDraftRevision(guest.updated_at);
    setFullName(guest.full_name);
    setGroupSize(guest.group_size || 1);
    setSide(guest.side ?? "משותף");
    setPhone(guest.phone ?? "");
    setEmail(guest.email ?? "");
    setGroupCategory(guest.group_category ?? "");
    setRelationship(guest.relationship ?? "");
    setNeedsTransport(guest.needs_transport);
    setPickupLocation(guest.pickup_location ?? "");
    setNotes(guest.notes ?? "");
    setGroupError("");
  }, []);

  useEffect(() => {
    // The parent keys the dialog by guest. Never rebase an open draft on a background read.
    if (!open || !guest) setDraftRevision(null);
    else if (draftRevision === null) loadGroup(guest);
  }, [guest, open, draftRevision, loadGroup]);

  useLayoutEffect(() => {
    // Reconcile even on a delayed reload, before the add form becomes interactive again.
    const id = pendingAddition.current;
    if (!id) return;
    const saved = members.find((member) => member.id === id);
    if (!saved) return;
    pendingAddition.current = null;
    // The first INSERT may have landed after the user revised the retry.
    const stored = toMemberPayload(toDraft(saved));
    const entered = toMemberPayload(newMember);
    const fields = Object.keys(newMember) as (keyof MemberDraft)[];
    if (fields.some((key) => entered[key] !== stored[key])) {
      setDrafts((prev) => ({ ...prev, [id]: { revision: null, fields: newMember } }));
    }
    setNewMember(toDraft());
  }, [members, newMember]);

  const memberLimitReached = !!guest && members.length >= guest.group_size;
  const arrivedCount = canViewAttendance ? (guest?.arrived_count ?? 0) : 0;
  const groupMinimum = Math.max(1, members.length, arrivedCount);
  const sizeError =
    groupSize < arrivedCount
      ? `כבר הגיעו ${arrivedCount} אנשים. מספר המוזמנים בקבוצה חייב להיות לפחות ${arrivedCount}.`
      : groupSize < members.length
        ? `אי אפשר להקטין את הקבוצה לפחות מ־${members.length} משתתפים שכבר פורטו.`
        : !Number.isInteger(groupSize) || groupSize < 1
          ? "הזינו מספר שלם של מוזמנים, לפחות אחד."
          : "";
  const needsReview = draftRevision !== null && draftRevision !== guest?.updated_at;
  const canSaveGroup =
    Boolean(draftRevision && fullName.trim()) && !sizeError && !needsReview && !savingGroup;

  const sortedMembers = useMemo(
    () =>
      [...members].sort(
        (a, b) => a.position - b.position || a.created_at.localeCompare(b.created_at),
      ),
    [members],
  );

  const saveGroup = async () => {
    if (!guest || !draftRevision || readOnly || !canSaveGroup || savingRef.current) return;
    if (
      groupCategory &&
      groupCategory !== (guest.group_category ?? "") &&
      (!categoriesAvailable ||
        !categories.some(
          (category) => category.name === groupCategory && category.event_id === guest.event_id,
        ))
    ) {
      setGroupError("הקטגוריה שנבחרה אינה זמינה באירוע הזה. רעננו את הקטגוריות ונסו שוב.");
      return;
    }
    savingRef.current = true;
    setSavingGroup(true);
    setGroupError("");
    try {
      const ok = await onUpdateGuest(
        guest.id,
        {
          updated_at: draftRevision,
          full_name: fullName.trim(),
          group_size: groupSize,
          side,
          phone: phone.trim() || null,
          email: email.trim() || null,
          group_category: groupCategory.trim() || null,
          relationship: relationship.trim() || null,
          needs_transport: needsTransport,
          pickup_location: needsTransport ? pickupLocation.trim() || null : null,
          notes: notes.trim() || null,
        },
        setDraftRevision,
      );
      if (ok) toast.success("פרטי הקבוצה נשמרו");
      else setGroupError("לא התקבל אישור לשמירה. הטיוטה נשמרה בטופס.");
    } catch {
      setGroupError("לא התקבל אישור לשמירה. הטיוטה נשמרה בטופס.");
    } finally {
      savingRef.current = false;
      setSavingGroup(false);
    }
  };

  function startMemberSave(id: string) {
    if (readOnly || memberBusy.current) return false;
    memberBusy.current = true;
    setSavingMemberId(id);
    return true;
  }

  function finishMemberSave() {
    memberBusy.current = false;
    setSavingMemberId(null);
  }

  const addMember = async () => {
    if (!guest || memberLimitReached || !startMemberSave("new")) return;
    try {
      const id = (pendingAddition.current ??= newSecureUuid());
      await onAddMember(guest.id, toMemberPayload(newMember), id);
    } catch {
      toast.error("לא ניתן להוסיף את המשתתף כרגע. הפרטים נשמרו בטופס.");
    } finally {
      finishMemberSave();
    }
  };

  function discardDraft(id: string) {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  function updateDraft(member: GuestMember, patch: Partial<MemberDraft>) {
    setDrafts((prev) => {
      const current = prev[member.id];
      return {
        ...prev,
        [member.id]: {
          revision: current?.revision ?? member.updated_at,
          fields: { ...(current?.fields ?? toDraft(member)), ...patch },
        },
      };
    });
  }

  const saveMember = async (member: GuestMember, remove: boolean) => {
    const draft = drafts[member.id];
    if (readOnly || memberBusy.current || (draft && draft.revision !== member.updated_at)) return;
    if (remove) {
      const warning = canViewGifts ? " מתנות משויכות יישמרו בקבוצה ללא שיוך אישי." : "";
      if (
        !window.confirm(
          `למחוק את המשתתף מהפירוט האישי?\nהשיבוצים האישיים שלו יימחקו מכל סקיצות ההושבה.${warning}\nכדי לשמור מקום לקבוצה, בחרו קודם ״הסרת השם בלבד״ בשולחן ושמרו את הסקיצה.`,
        )
      )
        return;
    }
    if (!startMemberSave(member.id)) return;
    // Keep the reviewed version even if a delete conflicts on an untouched row.
    if (!draft) updateDraft(member, {});
    try {
      const ok = remove
        ? await onDeleteMember(member)
        : await onUpdateMember(member, toMemberPayload(draft?.fields ?? toDraft(member)));
      if (ok) discardDraft(member.id);
    } finally {
      finishMemberSave();
    }
  };

  if (!guest) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => (!value && !memberBusy.current ? onClose() : undefined)}
    >
      <DialogContent className="max-h-[92vh] max-w-3xl overflow-y-auto" dir="rtl">
        <DialogHeader className="text-right">
          <DialogTitle>פרטי קבוצה</DialogTitle>
          <DialogDescription>
            עריכת פרטי ההזמנה ופירוט אישי אופציונלי למשתתפים בקבוצה.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <section className="space-y-3 rounded-xl border border-border p-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-sm sm:col-span-2">
                <span className="mb-1 block text-muted-foreground">שם קבוצה *</span>
                <input
                  className={field}
                  value={fullName}
                  disabled={readOnly}
                  onChange={(event) => setFullName(event.target.value)}
                />
              </label>
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">מספר מוזמנים</span>
                <input
                  type="number"
                  min={groupMinimum}
                  aria-invalid={!!sizeError}
                  className={field}
                  value={groupSize}
                  disabled={readOnly}
                  onChange={(event) => {
                    const next = Number(event.target.value) || 1;
                    setGroupSize(next);
                    setGroupError("");
                  }}
                />
              </label>
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">צד</span>
                <select
                  className={field}
                  value={side}
                  disabled={readOnly}
                  onChange={(event) => setSide(event.target.value as GuestSide)}
                >
                  {SIDES.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">טלפון</span>
                <input
                  className={field}
                  value={phone}
                  disabled={readOnly}
                  onChange={(event) => setPhone(event.target.value)}
                />
              </label>
              <label className="block text-sm">
                <span className="mb-1 block text-muted-foreground">מייל</span>
                <input
                  className={field}
                  value={email}
                  disabled={readOnly}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
            </div>

            <details className="rounded-lg bg-secondary/30 p-3">
              <summary className="cursor-pointer text-sm font-medium text-foreground">
                פרטים נוספים
              </summary>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="block text-sm">
                  <span className="mb-1 block text-muted-foreground">קטגוריית קבוצה</span>
                  <span className="mb-1 block text-xs text-muted-foreground">
                    אפשר לשנות אחרי שמירה. כרגע ניתן לשייך קטגוריה אחת לכל קבוצה.
                  </span>
                  <select
                    className={field}
                    value={groupCategory}
                    disabled={readOnly}
                    onChange={(event) => setGroupCategory(event.target.value)}
                  >
                    <option value="">ללא קטגוריה</option>
                    {groupCategory &&
                      !categories.some((category) => category.name === groupCategory) && (
                        <option value={groupCategory}>{groupCategory} (ערך קיים)</option>
                      )}
                    {categories.map((category) => (
                      <option key={category.id} value={category.name}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                  {!categoriesAvailable && (
                    <span className="text-xs text-destructive">ממתינים לטעינת קטגוריות</span>
                  )}
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block text-muted-foreground">קרבה</span>
                  <input
                    className={field}
                    value={relationship}
                    disabled={readOnly}
                    onChange={(event) => setRelationship(event.target.value)}
                  />
                </label>
                <label className="flex min-h-10 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={needsTransport}
                    disabled={readOnly}
                    onChange={(event) => setNeedsTransport(event.target.checked)}
                  />
                  צריכים הסעה
                </label>
                {needsTransport && (
                  <label className="block text-sm">
                    <span className="mb-1 block text-muted-foreground">נקודת איסוף</span>
                    <input
                      className={field}
                      value={pickupLocation}
                      disabled={readOnly}
                      onChange={(event) => setPickupLocation(event.target.value)}
                    />
                  </label>
                )}
                <label className="block text-sm sm:col-span-2">
                  <span className="mb-1 block text-muted-foreground">הערות</span>
                  <textarea
                    className="min-h-20 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
                    value={notes}
                    disabled={readOnly}
                    onChange={(event) => setNotes(event.target.value)}
                  />
                </label>
              </div>
            </details>

            {needsReview && !readOnly ? (
              <div role="alert" className="space-y-2 text-sm text-destructive">
                פרטי הקבוצה השתנו מאז פתיחת הטופס. הטיוטה שלכם נשארה כאן. העתיקו ממנה את השינויים
                שתרצו לשמור לפני טעינה מחדש.
                <button
                  className="block min-h-10 rounded-lg border border-border px-3 text-foreground"
                  type="button"
                  disabled={savingGroup}
                  onClick={() => loadGroup(guest)}
                >
                  ויתור על הטיוטה וטעינת הפרטים העדכניים
                </button>
              </div>
            ) : (
              (sizeError || groupError) && (
                <div role="alert" className="text-sm text-destructive">
                  {sizeError || groupError}
                </div>
              )
            )}
            {!readOnly && (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={saveGroup}
                  disabled={!canSaveGroup}
                  className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-rose px-4 text-sm font-medium text-white disabled:opacity-50"
                >
                  {savingGroup && <Loader2 size={16} className="animate-spin" />}
                  שמור פרטי קבוצה
                </button>
              </div>
            )}
          </section>

          <section className="space-y-3 rounded-xl border border-border p-3">
            <div>
              <h3 className="text-sm font-semibold text-foreground">פירוט אישי</h3>
              <p className="text-xs text-muted-foreground">
                {membersError
                  ? "הפירוט האישי אינו זמין כרגע."
                  : loadingMembers
                    ? "טוענים את הפירוט האישי..."
                    : `${members.length} מתוך ${guest.group_size} משתתפים פורטו.`}
              </p>
            </div>

            {membersError ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
              >
                <span>לא הצלחנו לטעון את הפירוט האישי. העריכה חסומה עד לטעינה מוצלחת.</span>
                <button
                  type="button"
                  onClick={onRetryMembers}
                  className="rounded-full bg-card px-3 py-1 text-xs font-semibold text-foreground ring-1 ring-border hover:bg-secondary"
                >
                  נסה שוב
                </button>
              </div>
            ) : loadingMembers ? (
              <div className="flex min-h-20 items-center justify-center">
                <Loader2 className="size-5 animate-spin text-rose" />
              </div>
            ) : sortedMembers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
                טרם הוספתם פירוט אישי לקבוצה. אפשר להשאיר את הקבוצה כפי שהיא או לפרט את המשתתפים.
              </div>
            ) : (
              <div className="space-y-3">
                {sortedMembers.map((member) => {
                  const edit = drafts[member.id];
                  const stale = !!edit && edit.revision !== member.updated_at;
                  return (
                    <div key={member.id} className="rounded-xl bg-secondary/30 p-3">
                      <MemberFields
                        draft={edit?.fields ?? toDraft(member)}
                        disabled={readOnly || stale || savingMemberId === member.id}
                        onChange={(patch) => updateDraft(member, patch)}
                      />
                      {stale && (
                        <div role="alert" className="mt-2 rounded-lg bg-gold/15 p-3 text-sm">
                          <p>
                            {edit.revision === null
                              ? "המשתתף נוסף עם פרטים שונים מהטיוטה שמוצגת כאן."
                              : "פרטי המשתתף השתנו."}{" "}
                            טעינת הפרטים העדכניים תחליף רק את הטיוטה הזו.
                          </p>
                          <button
                            type="button"
                            className="min-h-11 font-semibold text-rose underline"
                            onClick={() => discardDraft(member.id)}
                          >
                            טעינת פרטי המשתתף העדכניים
                          </button>
                        </div>
                      )}
                      {!readOnly && (
                        <div className="mt-3 flex flex-wrap justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => saveMember(member, true)}
                            disabled={stale || !!savingMemberId}
                            className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-destructive/40 px-3 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
                          >
                            <Trash2 size={14} /> מחק
                          </button>
                          <button
                            type="button"
                            onClick={() => saveMember(member, false)}
                            disabled={stale || !!savingMemberId}
                            className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-border bg-card px-3 text-xs hover:bg-secondary disabled:opacity-50"
                          >
                            {savingMemberId === member.id && (
                              <Loader2 size={14} className="animate-spin" />
                            )}
                            שמור משתתף
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {!readOnly && !membersError && !loadingMembers && (
              <div className="rounded-xl border border-border p-3">
                <MemberFields
                  draft={newMember}
                  disabled={memberLimitReached || !!savingMemberId}
                  onChange={(patch) => setNewMember((prev) => ({ ...prev, ...patch }))}
                />
                {memberLimitReached && (
                  <div className="mt-2 text-xs text-muted-foreground">
                    הגעתם למספר המשתתפים שהוגדר לקבוצה. הגדילו את מספר המוזמנים כדי להוסיף עוד.
                  </div>
                )}
                <div className="mt-3 flex justify-end">
                  <button
                    type="button"
                    onClick={addMember}
                    disabled={memberLimitReached || !!savingMemberId}
                    className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-gold/20 px-4 text-sm font-medium text-foreground ring-1 ring-gold/40 hover:bg-gold/30 disabled:opacity-50"
                  >
                    {savingMemberId === "new" ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <Plus size={16} />
                    )}
                    הוסף משתתף
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function MemberFields({
  draft,
  disabled,
  onChange,
}: {
  draft: MemberDraft;
  disabled?: boolean;
  onChange: (patch: Partial<MemberDraft>) => void;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="block text-sm sm:col-span-2">
        <span className="mb-1 block text-muted-foreground">שם משתתף</span>
        <input
          className={field}
          value={draft.full_name}
          disabled={disabled}
          onChange={(event) => onChange({ full_name: event.target.value })}
        />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-muted-foreground">גיל</span>
        <select
          className={field}
          value={draft.age_group}
          disabled={disabled}
          onChange={(event) => onChange({ age_group: event.target.value as GuestAgeGroup | "" })}
        >
          <option value="">לא צוין</option>
          {GUEST_AGE_GROUPS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-muted-foreground">מנה</span>
        <select
          className={field}
          value={draft.meal_preference}
          disabled={disabled}
          onChange={(event) =>
            onChange({ meal_preference: event.target.value as GuestMealPreference | "" })
          }
        >
          <option value="">לא צוין</option>
          {GUEST_MEAL_PREFERENCES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-muted-foreground">הערות תזונה</span>
        <input
          className={field}
          value={draft.dietary_notes}
          disabled={disabled}
          onChange={(event) => onChange({ dietary_notes: event.target.value })}
        />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block text-muted-foreground">נגישות</span>
        <input
          className={field}
          value={draft.accessibility_notes}
          disabled={disabled}
          onChange={(event) => onChange({ accessibility_notes: event.target.value })}
        />
      </label>
    </div>
  );
}
