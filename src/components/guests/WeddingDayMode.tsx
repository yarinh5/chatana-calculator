import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { Link, useBlocker } from "react-router-dom";
import { ReceptionAssignmentDialog } from "./ReceptionAssignmentDialog";
import { GroupGiftSummary } from "./GroupGiftSummary";
import type { AssignReceptionPlaces } from "@/hooks/useActiveSeatingLayout";
import type { ReceptionTarget } from "@/lib/reception-assignment";
import { Check, Gift, Search, X } from "lucide-react";
import { formatILS } from "@/lib/wedding-data";
import { contactSearch } from "@/lib/contact-import";
import {
  arrivalCount,
  arrivalPatch,
  receptionSearchResult,
  receptionSeatWarning,
  receptionSummary,
  type receptionResponses,
} from "@/lib/wedding-day";
import {
  PAYMENT_METHODS,
  type Guest,
  type PaymentMethod,
  type ReceptionConflicts,
} from "@/hooks/useGuests";
import { parseGiftDraft, storedGiftDraftAmount } from "@/lib/gifts";
import {
  ReceptionMapDialog,
  ReceptionPlacements,
  type ReceptionMapCheck,
  type ReceptionMapSelection,
  type ReceptionSeating,
} from "./ReceptionSeating";

type GiftDraft = { amount: string; method: string };

const EMPTY_PENDING = new Map<string, number>();

export function WeddingDayMode({
  guests,
  listError,
  stats,
  onUpdate,
  onRefresh,
  receptionConflicts,
  leaveGuard,
  readOnly,
  attendanceLocked,
  onAttendanceBlocked,
  canViewGifts,
  giftsReadOnly,
  giftMethods,
  detailedGiftGuestIds,
  seating,
  onRefreshLayout,
  onAssignPlaces,
  onRetryAssignmentAccess,
  memberNames,
  membersRefreshing,
  memberError,
  receptionReport,
  responsesLoading,
}: {
  guests: Guest[];
  listError: boolean;
  stats: { arrivedCount: number; totalInvited: number; totalGifts: number | null };
  onUpdate: (
    id: string,
    updates: Partial<Guest>,
    onCommitted: (revision: string) => void,
  ) => Promise<boolean>;
  onRefresh: () => Promise<{ guestsUpdated: boolean; detailsUpdated: boolean }>;
  receptionConflicts: ReceptionConflicts;
  leaveGuard: Ref<() => boolean>;
  readOnly?: boolean;
  attendanceLocked?: boolean;
  onAttendanceBlocked?: () => void;
  canViewGifts: boolean;
  giftsReadOnly?: boolean;
  giftMethods: ReadonlyMap<string, string> | null;
  detailedGiftGuestIds: ReadonlySet<string>;
  seating: ReceptionSeating;
  onRefreshLayout: () => Promise<{ id: string; version: number } | null | undefined>;
  onAssignPlaces?: AssignReceptionPlaces;
  onRetryAssignmentAccess?: () => Promise<void>;
  memberNames: Readonly<Record<string, readonly string[]>>;
  membersRefreshing: boolean;
  memberError: boolean;
  receptionReport: ReturnType<typeof receptionResponses> | null;
  responsesLoading: boolean;
}) {
  const [filter, setFilter] = useState({ term: "", onlyExpected: false });
  const { term, onlyExpected } = filter;
  const [visibleLimit, setVisibleLimit] = useState(40);
  const [mapCheck, setMapCheck] = useState<ReceptionMapCheck | null>(null);
  const mapTrigger = useRef<HTMLButtonElement | null>(null);
  const [target, setTarget] = useState<(ReceptionTarget & { remaining: number }) | null>(null);
  const seatTrigger = useRef<HTMLButtonElement | null>(null);
  const targetGuest = target ? guests.find((guest) => guest.id === target.guestId) : null;
  const searchInput = useRef<HTMLInputElement | null>(null);
  const openCard = useRef<HTMLElement | null>(null);
  const [details, setDetails] = useState<{
    id: string;
    filter: typeof filter;
    checkedIn?: boolean;
  } | null>(null);
  const openId = details?.id;
  const [arrivalDraft, setArrivalDraft] = useState<string | null>(null);
  const [giftDraft, setGiftDraft] = useState<GiftDraft | null>(null);
  const giftsLedgerReady = !!giftMethods;
  const [draftRevision, setDraftRevision] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [refreshStatus, setRefreshStatus] = useState<"idle" | "success" | "failed">("idle");
  const pendingRef = useRef(false);
  const refreshRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canKeepAssignment = (!!onAssignPlaces && !readOnly) || !!onRetryAssignmentAccess;
  useEffect(() => {
    if (seating.kind === "hidden") setMapCheck(null);
  }, [seating.kind]);

  async function verifyMap(selection: ReceptionMapSelection) {
    const request: ReceptionMapCheck = { selection, version: "checking" };
    setMapCheck(request);
    const layout = await onRefreshLayout();
    if (!mountedRef.current) return;
    // Closing the map or choosing another table supersedes the previous read.
    setMapCheck((current) =>
      current !== request
        ? current
        : {
            selection,
            version:
              layout === undefined
                ? "failed"
                : layout?.id === selection.layoutId
                  ? layout.version
                  : "changed",
          },
    );
  }

  useEffect(() => {
    if (target && (!canKeepAssignment || !targetGuest)) setTarget(null);
  }, [target, canKeepAssignment, targetGuest]);

  useEffect(() => {
    if (!canViewGifts) setGiftDraft(null);
  }, [canViewGifts]);

  const hasRsvp = receptionReport !== null;
  useEffect(() => {
    if (!hasRsvp)
      setFilter((current) =>
        current.onlyExpected ? { ...current, onlyExpected: false } : current,
      );
  }, [hasRsvp]);
  const expected = !refreshing && !receptionConflicts.size ? receptionReport?.summary : null;
  const filteringExpected = hasRsvp && onlyExpected;
  const pendingGroups = filteringExpected ? (expected?.pending ?? EMPTY_PENDING) : undefined;
  // A search or filter change, even while saving, starts a new check-in context.
  const sameFilter = details?.filter === filter;
  const keepCheckedIn = filteringExpected && !!expected && sameFilter && !!details?.checkedIn;

  const tableSearch = useMemo(() => {
    if (seating.kind !== "ready") return null;
    const numbers: Record<string, number[]> = Object.create(null);
    const names: Record<string, string[]> = Object.create(null);
    for (const [guestId, tables] of Object.entries(seating.byGuestId)) {
      numbers[guestId] = tables.map((table) => table.number);
      names[guestId] = tables.map((table) => table.name);
    }
    return { numbers, names };
  }, [seating]);
  const search = useMemo(
    () =>
      receptionSearchResult(
        guests,
        term,
        visibleLimit,
        tableSearch?.numbers,
        memberNames,
        tableSearch?.names,
        openId,
        pendingGroups,
        keepCheckedIn,
      ),
    [guests, term, visibleLimit, tableSearch, memberNames, openId, pendingGroups, keepCheckedIn],
  );
  const openGuest = openId ? guests.find((guest) => guest.id === openId) : undefined;
  // During a background read the search indexes temporarily omit unverified data.
  // Keep the keyed editor mounted using only the current authorized guest row.
  const checkingFilter =
    (filteringExpected && responsesLoading) ||
    (!!term.trim() && (seating.kind === "loading" || membersRefreshing));
  const results = search.rows;
  const retainedEditor =
    sameFilter && checkingFilter && openGuest && !results.includes(openGuest) ? openGuest : null;
  const cards = retainedEditor ? [retainedEditor, ...results] : results;
  const memberMatch = term.trim() ? contactSearch(term) : null;
  const calculated = useMemo(() => receptionSummary(guests), [guests]);
  const arrivedCount = calculated.arrived;
  const invitedCount = calculated.invited;

  const hasDraft = arrivalDraft !== null || giftDraft !== null;
  const staleDraft = hasDraft && !!openGuest && draftRevision !== openGuest.updated_at;
  const arrivalChanged =
    !!openGuest && arrivalDraft !== null && arrivalDraft !== String(arrivalCount(openGuest));
  const giftChanged =
    !!openGuest &&
    canViewGifts &&
    !!giftDraft &&
    (giftDraft.amount !== storedGiftDraftAmount(openGuest.gift_amount) ||
      giftDraft.method !== (openGuest.payment_method ?? ""));
  const missingDraft = hasDraft && !!openId && !openGuest;
  const hasChanges = arrivalChanged || giftChanged || missingDraft;

  const confirmLeave = useCallback(() => {
    if (pendingRef.current) return window.confirm("השמירה עדיין מתבצעת. לצאת לפני קבלת אישור?");
    if (missingDraft) return window.confirm("הקבוצה כבר לא ברשימה. להמשיך ולוותר על הטיוטה?");
    return (
      !hasChanges ||
      window.confirm(
        `יש שינויים שעדיין לא נשמרו בקבוצה ״${openGuest?.full_name}״. להמשיך ולוותר עליהם?`,
      )
    );
  }, [hasChanges, missingDraft, openGuest?.full_name]);

  // The parent can ask before navigation without holding any gift details.
  useImperativeHandle(leaveGuard, () => confirmLeave, [confirmLeave]);

  // Back and Forward bypass link handlers without unloading the document.
  const blocker = useBlocker(
    ({ historyAction }) => historyAction === "POP" && (hasChanges || pendingRef.current),
  );
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    if (confirmLeave()) blocker.proceed();
    else blocker.reset();
  }, [blocker, confirmLeave]);

  useEffect(() => {
    if (!hasChanges && !pendingId) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasChanges, pendingId]);

  function showDetails(guest: Guest) {
    if (pendingRef.current || refreshRef.current || !confirmLeave()) return;
    setDetails((current) => (current?.id === guest.id ? null : { id: guest.id, filter }));
    setArrivalDraft(null);
    setGiftDraft(null);
    setErrors((current) => ({ ...current, [guest.id]: "" }));
  }

  async function save(guest: Guest, updates: Partial<Guest>, kind: "attendance" | "gift") {
    if (
      readOnly ||
      receptionConflicts.has(guest.id) ||
      (guest.id === openId && staleDraft) ||
      pendingRef.current ||
      refreshRef.current
    )
      return;
    if (kind === "attendance" && attendanceLocked) {
      onAttendanceBlocked?.();
      return;
    }
    if (kind === "gift" && (!canViewGifts || giftsReadOnly)) return;
    if (kind === "attendance") {
      if (openId !== guest.id && !confirmLeave()) return;
      if (
        openId === guest.id &&
        arrivalChanged &&
        (!arrivalDraft?.trim() || Number(arrivalDraft) !== updates.arrived_count) &&
        !window.confirm(
          `כמות ההגעה בקבוצה ״${guest.full_name}״ לא נשמרה. להחליף אותה ב־${updates.arrived_count}?`,
        )
      )
        return;
    }
    pendingRef.current = true;
    setRefreshStatus("idle");
    setPendingId(guest.id);
    setErrors((current) => ({ ...current, [guest.id]: "" }));
    try {
      // Only our own confirmed write may advance a second draft on the same card.
      const ok = await onUpdate(guest.id, updates, (revision) => {
        if (mountedRef.current && guest.id === openId) setDraftRevision(revision);
      });
      if (!mountedRef.current) return;
      if (!ok) {
        setErrors((current) => ({
          ...current,
          [guest.id]: "לא התקבל אישור לשמירה. בדקו את הפרטים לפני ניסיון נוסף.",
        }));
        return;
      }
      if (kind === "attendance") {
        setArrivalDraft(null);
        if (openId !== guest.id) setGiftDraft(null);
        setDetails({ id: guest.id, filter, checkedIn: true });
      } else {
        setGiftDraft(null);
      }
    } catch {
      if (mountedRef.current)
        setErrors((current) => ({
          ...current,
          [guest.id]: "שגיאת תקשורת. רעננו את הרשימה ובדקו אם השינוי נשמר.",
        }));
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) setPendingId(null);
    }
  }

  function savePartial(guest: Guest) {
    if (attendanceLocked) {
      onAttendanceBlocked?.();
      return;
    }
    const raw = arrivalDraft?.trim() ?? String(arrivalCount(guest));
    if (!raw) {
      setErrors((current) => ({ ...current, [guest.id]: "יש להזין מספר אנשים שהגיעו." }));
      return;
    }
    try {
      void save(guest, arrivalPatch(Number(raw), guest.group_size), "attendance");
    } catch (reason) {
      setErrors((current) => ({
        ...current,
        [guest.id]: reason instanceof Error ? reason.message : "מספר לא תקין",
      }));
    }
  }

  function saveGift(guest: Guest, draft: GiftDraft) {
    if (!canViewGifts || giftsReadOnly) return;
    if (!giftsLedgerReady || detailedGiftGuestIds.has(guest.id)) {
      setErrors((current) => ({
        ...current,
        [guest.id]: detailedGiftGuestIds.has(guest.id)
          ? "לקבוצה יש מתנות מפורטות. חזרו לרשימת המוזמנים וערכו אותן באזור מתנות מפורטות."
          : "פירוט המתנות עדיין לא נטען. רעננו ונסו שוב.",
      }));
      return;
    }
    let parsed: ReturnType<typeof parseGiftDraft>;
    try {
      parsed = parseGiftDraft(draft.amount, draft.method, PAYMENT_METHODS);
    } catch (error) {
      setErrors((current) => ({
        ...current,
        [guest.id]: error instanceof Error ? error.message : "פרטי המתנה אינם תקינים.",
      }));
      return;
    }
    void save(
      guest,
      { gift_amount: parsed.amount, payment_method: parsed.paymentMethod as PaymentMethod | null },
      "gift",
    );
  }

  async function refreshReception() {
    if (refreshRef.current || pendingRef.current || !confirmLeave()) return;
    refreshRef.current = true;
    setRefreshing(true);
    setRefreshStatus("idle");
    try {
      const { guestsUpdated, detailsUpdated } = await onRefresh();
      if (!mountedRef.current) return;
      if (!guestsUpdated) {
        setRefreshStatus("failed");
        return;
      }
      // An open draft may contain counts from before another operator's update.
      setDetails(null);
      setArrivalDraft(null);
      setGiftDraft(null);
      setErrors({});
      setRefreshStatus(detailsUpdated ? "success" : "failed");
    } catch {
      if (mountedRef.current) setRefreshStatus("failed");
    } finally {
      refreshRef.current = false;
      if (mountedRef.current) setRefreshing(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card p-3 text-sm">
        {listError ? (
          <span role="alert" className="text-destructive">
            רשימת המוזמנים לא התעדכנה. העריכה חסומה עד לרענון מוצלח.
          </span>
        ) : (
          <span>רשימת המוזמנים מתעדכנת אוטומטית. אפשר לרענן גם ידנית.</span>
        )}
        <button
          type="button"
          onClick={() => void refreshReception()}
          disabled={refreshing || !!pendingId}
          className="min-h-10 rounded-lg border border-border px-3 font-medium disabled:opacity-50"
        >
          {refreshing ? "מרעננים..." : listError ? "נסה שוב" : "רענון רשימת המוזמנים"}
        </button>
      </div>
      {missingDraft && (
        <p role="alert" className="text-sm text-destructive">
          הקבוצה אינה ברשימה העדכנית. הטיוטה לא נשמרה. כדי לוותר עליה, רעננו את הרשימה.
        </p>
      )}
      {!listError && !missingDraft && refreshStatus === "success" && (
        <p role="status" className="text-xs text-success">
          הרשימה עודכנה. פרטים פתוחים נסגרו כדי למנוע עריכה של נתונים ישנים.
        </p>
      )}
      {!listError && refreshStatus === "failed" && (
        <p role="alert" className="text-xs text-destructive">
          חלק מנתוני הקבלה לא התרעננו. נסו שוב לפני עריכה.
        </p>
      )}
      <div
        className={`grid gap-2 ${canViewGifts ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-2 sm:grid-cols-3"}`}
      >
        {[
          ["הגיעו", arrivedCount],
          ["טרם הגיעו מכלל המוזמנים", calculated.missing],
          ["קבוצות שהגיעו חלקית", calculated.partialGroups],
        ].map(([label, value]) => (
          <div
            key={label}
            className="rounded-2xl bg-card p-3 text-center shadow-sm ring-1 ring-border"
          >
            <div className="text-xs text-muted-foreground">{label}</div>
            <div className="font-display text-2xl tabular-nums">{value}</div>
          </div>
        ))}
        {canViewGifts && (
          <div className="rounded-2xl bg-card p-3 text-center shadow-sm ring-1 ring-border">
            <div className="text-xs text-muted-foreground">מתנות</div>
            <div className="font-display text-2xl tabular-nums text-gold">
              {stats.totalGifts === null ? "לא זמין" : formatILS(stats.totalGifts)}
            </div>
          </div>
        )}
      </div>
      {receptionReport && (
        <section
          aria-label="מעקב לפי אישורי הגעה"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card p-3"
        >
          <div className="min-w-0 text-sm" aria-live="polite" aria-atomic="true">
            {expected ? (
              <>
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">נותרו להגעה לפי האישורים</span>
                  <strong className="font-display text-2xl tabular-nums">
                    {expected.remaining}
                  </strong>
                </div>
                <p className="text-xs text-muted-foreground">
                  {expected.confirmed
                    ? `מתוך ${expected.confirmed} שאישרו, בחישוב לכל קבוצה בנפרד.`
                    : "עדיין אין אורחים שאישרו הגעה."}
                </p>
              </>
            ) : responsesLoading || refreshing ? (
              "מעדכנים את אישורי ההגעה…"
            ) : (
              "לא ניתן לחשב כמה מהמאשרים טרם הגיעו. רעננו את רשימת המוזמנים."
            )}
          </div>
          <button
            type="button"
            aria-pressed={filteringExpected}
            disabled={!filteringExpected && !expected}
            onClick={() => {
              setFilter({ term, onlyExpected: !filteringExpected });
              setVisibleLimit(40);
            }}
            className="inline-flex min-h-11 items-center gap-2 rounded-full border border-border px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
          >
            {filteringExpected && <Check size={16} aria-hidden />}
            אישרו וטרם הגיעו
          </button>
        </section>
      )}
      <p className="text-xs text-muted-foreground">
        {arrivedCount} מתוך {invitedCount} מוזמנים סומנו כהגיעו.{" "}
        {filteringExpected
          ? "הסינון מציג קבוצות שבהן הגיעו פחות אנשים ממספר המאשרים. לחצו שוב לביטול הסינון."
          : "כברירת מחדל מוצגות קבוצות שטרם הגיעו או שהגיעו חלקית."}{" "}
        כרטיס פתוח יישאר זמין עד לסגירת הפרטים או למעבר לקבוצה אחרת.
      </p>
      {memberError && (
        <p role="alert" className="text-xs text-destructive">
          שמות המשתתפים אינם זמינים. חפשו לפי שם הקבוצה או רעננו את הרשימה.
        </p>
      )}
      {seating.kind !== "hidden" && (
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/seating"
            onClick={(event) => {
              if (
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey &&
                !event.altKey &&
                !confirmLeave()
              )
                event.preventDefault();
            }}
            className="rounded-full border border-border bg-card px-3 py-2 text-sm"
          >
            סקיצת אולם
          </Link>
          <span className="text-xs text-muted-foreground">
            {seating.kind === "ready"
              ? `השיבוצים לפי הסקיצה הפעילה ״${seating.layoutName}״`
              : seating.kind === "loading"
                ? "טוענים את השיבוצים…"
                : seating.kind === "no_layout"
                  ? "טרם נשמרה סקיצה פעילה"
                  : "שיבוץ לא זמין. רעננו את הרשימה."}
          </span>
        </div>
      )}
      <div className="sticky top-0 z-10 rounded-2xl bg-card p-2 shadow-sm ring-1 ring-border">
        <label className="flex items-center gap-2">
          <Search size={18} className="text-muted-foreground" />
          <span className="sr-only">
            {seating.kind === "ready"
              ? "חיפוש מהיר לפי שם, טלפון, שם שולחן או מספר שולחן"
              : "חיפוש מהיר לפי שם או טלפון"}
          </span>
          <input
            ref={searchInput}
            value={term}
            onChange={(event) => {
              setFilter({ term: event.target.value, onlyExpected });
              setVisibleLimit(40);
            }}
            placeholder={
              seating.kind === "ready" ? "שם, טלפון או שולחן 7..." : "חיפוש מהיר לפי שם או טלפון..."
            }
            className="min-h-12 w-full rounded-lg bg-transparent text-base outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </label>
      </div>
      {hasChanges && openGuest && !cards.includes(openGuest) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 text-sm">
          <span role="status" className="min-w-0 break-words">
            יש שינויים שלא נשמרו בקבוצה ״{openGuest.full_name}״
          </span>
          <button
            type="button"
            className="min-h-11 font-medium text-primary-deep underline"
            onClick={() => {
              setFilter({ term: "", onlyExpected: false });
              setVisibleLimit(40);
              requestAnimationFrame(() => {
                openCard.current?.focus({ preventScroll: true });
                openCard.current?.scrollIntoView({ block: "center" });
              });
            }}
          >
            חזרה לעריכה
          </button>
        </div>
      )}
      {search.total > results.length && (
        <p role="status" className="text-xs text-muted-foreground">
          מוצגות {results.length} מתוך {search.total} קבוצות מתאימות. חדדו את החיפוש או הציגו עוד.
        </p>
      )}
      <div className="space-y-3">
        {cards.map((guest) => {
          const conflicted =
            receptionConflicts.has(guest.id) || (guest.id === openId && staleDraft);
          const assigned =
            seating.kind === "ready"
              ? (seating.byGuestId[guest.id]?.reduce((total, place) => total + place.count, 0) ?? 0)
              : 0;
          const remaining = guest.group_size - assigned;
          const seatWarning =
            seating.kind === "ready" &&
            receptionSeatWarning(assigned, expected?.confirmedByGuest.get(guest.id));
          const open = openId === guest.id;
          const gift =
            open && canViewGifts
              ? (giftDraft ?? {
                  amount: storedGiftDraftAmount(guest.gift_amount),
                  method: guest.payment_method ?? "",
                })
              : null;
          const busy = pendingId === guest.id;
          const matchingNames = memberMatch
            ? memberNames[guest.id]?.filter((name) => memberMatch(name, []))
            : undefined;
          const currentCount = arrivalCount(guest);
          const stillExpected = expected?.pending.get(guest.id);
          const complete = guest.arrived === true && currentCount === guest.group_size;
          return (
            <article
              key={guest.id}
              ref={open ? openCard : null}
              tabIndex={open ? -1 : undefined}
              className="rounded-2xl bg-card p-4 shadow-sm ring-1 ring-border"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate text-lg font-semibold">{guest.full_name}</h3>
                  {guest === retainedEditor && (
                    <p className="text-xs text-muted-foreground">
                      הכרטיס נשאר פתוח לעריכה בזמן בדיקת ההתאמה לסינון.
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {currentCount} מתוך {guest.group_size} הגיעו
                    {guest.side ? ` · ${guest.side}` : ""}
                  </p>
                  {receptionReport && (
                    <p className="mt-1 text-sm">
                      {responsesLoading
                        ? "טוענים אישור הגעה…"
                        : (receptionReport.labels.get(guest.id) ?? "אישור הגעה לא זמין")}
                    </p>
                  )}
                  {stillExpected && (
                    <p className="mt-1 text-xs font-medium text-primary-deep">
                      נותרו להגעה בקבוצה לפי האישורים · {stillExpected}
                    </p>
                  )}
                  {!!matchingNames?.length && (
                    <p className="mt-1 break-words text-sm text-muted-foreground">
                      בקבוצה · {matchingNames.join(" · ")}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    aria-pressed={complete}
                    disabled={complete || readOnly || conflicted || refreshing || !!pendingId}
                    onClick={() =>
                      void save(
                        guest,
                        arrivalPatch(guest.group_size, guest.group_size),
                        "attendance",
                      )
                    }
                    aria-label={`סמן את כל קבוצת ${guest.full_name} כהגיעה`}
                    className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border ${complete ? "border-emerald-600 bg-emerald-600 text-white" : "border-emerald-600/40 text-emerald-700 disabled:opacity-50"}`}
                  >
                    <Check size={20} />
                  </button>
                  <button
                    type="button"
                    disabled={readOnly || conflicted || refreshing || !!pendingId}
                    onClick={() =>
                      void save(guest, arrivalPatch(0, guest.group_size), "attendance")
                    }
                    aria-label={`סמן את קבוצת ${guest.full_name} כלא הגיעה`}
                    className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl border disabled:opacity-50 ${guest.arrived === false ? "border-destructive bg-destructive text-white" : "border-destructive/40 text-destructive"}`}
                  >
                    <X size={20} />
                  </button>
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => showDetails(guest)}
                    disabled={refreshing || !!pendingId}
                    className="rounded-xl border border-border px-3 text-sm disabled:opacity-50"
                  >
                    {open ? "סגור פרטים" : canViewGifts ? "הגעה חלקית / מתנה" : "הגעה חלקית"}
                  </button>
                </div>
              </div>
              {seatWarning && (
                <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm font-medium text-amber-950">
                  {seatWarning}
                </p>
              )}
              {seating.kind === "ready" && (
                <ReceptionPlacements
                  seating={seating}
                  guestId={guest.id}
                  groupSize={guest.group_size}
                  showMap={(selection, trigger) => {
                    mapTrigger.current = trigger;
                    void verifyMap(selection);
                  }}
                />
              )}
              {seating.kind === "ready" && onAssignPlaces && !readOnly && remaining > 0 && (
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-label={`שיבוץ לשולחן · ${guest.full_name}`}
                  disabled={conflicted || refreshing || !!pendingId}
                  className="mt-2 inline-flex min-h-11 items-center rounded-xl border border-primary/30 bg-primary/5 px-3 text-sm font-semibold text-primary-deep disabled:opacity-50"
                  onClick={(event) => {
                    seatTrigger.current = event.currentTarget;
                    setTarget({
                      guestId: guest.id,
                      groupSize: guest.group_size,
                      remaining,
                      layoutId: seating.layoutId,
                      version: seating.version,
                    });
                  }}
                >
                  שיבוץ לשולחן · {remaining === 1 ? "מקום אחד" : `${remaining} מקומות`}
                </button>
              )}
              {conflicted && (
                <div
                  role="alert"
                  className="mt-3 rounded-xl border border-destructive/30 p-3 text-sm"
                >
                  <p>
                    {receptionConflicts.get(guest.id)?.reason === "unconfirmed"
                      ? "לא התקבל אישור לשמירה. ייתכן שהשינוי כבר נשמר."
                      : "פרטי הקבוצה עודכנו בעמדה אחרת."}{" "}
                    רעננו את הרשימה ובדקו את הנתונים לפני תיקון.
                  </p>
                  <button
                    type="button"
                    onClick={() => void refreshReception()}
                    disabled={refreshing || !!pendingId}
                    className="mt-2 min-h-11 rounded-lg border border-border px-3 font-medium disabled:opacity-50"
                  >
                    רענון וסגירת הטיוטה
                  </button>
                </div>
              )}
              {!conflicted && errors[guest.id] && (
                <p role="alert" className="mt-2 text-sm text-destructive">
                  {errors[guest.id]}
                </p>
              )}
              {open && (
                <div
                  className="mt-3 space-y-3 border-t border-border pt-3"
                  onFocusCapture={() => {
                    if (!sameFilter) setDetails({ id: guest.id, filter });
                  }}
                >
                  <div className="flex flex-wrap items-end gap-2">
                    <label className="text-sm">
                      מספר אנשים שהגיעו
                      <input
                        type="number"
                        min="0"
                        max={guest.group_size}
                        inputMode="numeric"
                        disabled={readOnly || conflicted || refreshing || !!pendingId}
                        value={arrivalDraft ?? String(currentCount)}
                        onChange={(event) => {
                          if (!hasDraft) setDraftRevision(guest.updated_at);
                          setArrivalDraft(event.target.value);
                        }}
                        className="mt-1 block min-h-10 w-24 rounded-lg border border-border bg-background px-2"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={readOnly || conflicted || refreshing || !!pendingId}
                      onClick={() => savePartial(guest)}
                      className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50"
                    >
                      שמור הגעה חלקית
                    </button>
                  </div>
                  {gift && (giftDraft || !detailedGiftGuestIds.has(guest.id)) && (
                    <div className="flex flex-wrap items-end gap-2 border-t border-border pt-3">
                      <Gift size={17} className="mb-2 text-gold" />
                      <label className="text-sm">
                        סכום מתנה
                        <input
                          type="text"
                          inputMode="decimal"
                          disabled={
                            readOnly ||
                            conflicted ||
                            giftsReadOnly ||
                            !giftsLedgerReady ||
                            detailedGiftGuestIds.has(guest.id) ||
                            refreshing ||
                            !!pendingId
                          }
                          value={gift.amount}
                          onChange={(event) => {
                            if (!hasDraft) setDraftRevision(guest.updated_at);
                            setGiftDraft({ ...gift, amount: event.target.value });
                          }}
                          className="mt-1 block min-h-10 w-28 rounded-lg border border-border bg-background px-2"
                        />
                      </label>
                      <label className="text-sm">
                        אמצעי תשלום
                        <select
                          disabled={
                            readOnly ||
                            conflicted ||
                            giftsReadOnly ||
                            !giftsLedgerReady ||
                            detailedGiftGuestIds.has(guest.id) ||
                            refreshing ||
                            !!pendingId
                          }
                          value={gift.method}
                          onChange={(event) => {
                            if (!hasDraft) setDraftRevision(guest.updated_at);
                            setGiftDraft({ ...gift, method: event.target.value });
                          }}
                          className="mt-1 block min-h-10 rounded-lg border border-border bg-background px-2"
                        >
                          <option value="">לא צוין</option>
                          {PAYMENT_METHODS.map((method) => (
                            <option key={method} value={method}>
                              {method}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        disabled={
                          readOnly ||
                          conflicted ||
                          giftsReadOnly ||
                          !giftsLedgerReady ||
                          detailedGiftGuestIds.has(guest.id) ||
                          !giftChanged ||
                          refreshing ||
                          !!pendingId
                        }
                        onClick={() => saveGift(guest, gift)}
                        className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50"
                      >
                        שמור מתנה
                      </button>
                    </div>
                  )}
                  {canViewGifts && detailedGiftGuestIds.has(guest.id) && (
                    <div className="space-y-1 text-sm">
                      {giftMethods && (
                        <GroupGiftSummary
                          amount={guest.gift_amount}
                          method={giftMethods.get(guest.id)}
                        />
                      )}
                      <p className="text-xs text-muted-foreground">
                        לקבוצה יש מתנות מפורטות. ערכו אותן באזור מתנות מפורטות ברשימת המוזמנים
                        הרגילה.
                      </p>
                    </div>
                  )}
                  {canViewGifts && !giftsLedgerReady && (
                    <p className="text-xs text-muted-foreground">
                      פירוט המתנות עדיין לא נטען; עריכת מתנות זמנית אינה זמינה.
                    </p>
                  )}
                  {busy && (
                    <p role="status" className="text-xs text-muted-foreground">
                      שומרים...
                    </p>
                  )}
                </div>
              )}
            </article>
          );
        })}
        {cards.length === 0 && (
          <div className="rounded-2xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            {filteringExpected && !expected
              ? "הסינון ממתין לנתונים מעודכנים."
              : filteringExpected && !expected?.remaining
                ? "אין כרגע מאשרים נוספים שממתינים להגעתם."
                : "לא נמצאו קבוצות מוזמנים."}
          </div>
        )}
        {search.total > results.length && (
          <button
            type="button"
            onClick={() => setVisibleLimit((current) => current + 40)}
            className="w-full rounded-xl border border-border bg-card px-4 py-3 text-sm font-medium"
          >
            הציגו עוד קבוצות ({search.total - results.length} נותרו)
          </button>
        )}
      </div>
      {target && targetGuest && canKeepAssignment && (
        <ReceptionAssignmentDialog
          target={target}
          guest={targetGuest}
          confirmed={expected?.confirmedByGuest.get(target.guestId)}
          seating={seating}
          onAssign={onAssignPlaces}
          onRetryAccess={onRetryAssignmentAccess}
          onClose={() => setTarget(null)}
          restoreFocus={() => {
            const trigger = seatTrigger.current;
            (trigger?.isConnected ? trigger : searchInput.current)?.focus();
            seatTrigger.current = null;
          }}
        />
      )}
      {mapCheck && (
        <ReceptionMapDialog
          seating={seating}
          check={mapCheck}
          onRetry={() => void verifyMap(mapCheck.selection)}
          onClose={() => setMapCheck(null)}
          restoreFocus={() => {
            const trigger = mapTrigger.current;
            (trigger?.isConnected ? trigger : searchInput.current)?.focus();
            mapTrigger.current = null;
          }}
        />
      )}
    </div>
  );
}
