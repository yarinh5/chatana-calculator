import {
  lazy,
  Suspense,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "framer-motion";
import { DraftExitGuard, type DraftLeaveGuard } from "@/components/DraftExitGuard";
import {
  ArrowLeft,
  Check,
  ListChecks,
  Loader2,
  MessageSquareText,
  RotateCcw,
  Upload,
  X,
} from "lucide-react";
import { type Guest, type GuestSide } from "@/hooks/useGuests";
import { useAuth } from "@/hooks/use-auth";
import type { GuestCategory } from "@/hooks/useGuestCategories";
import { supabase } from "@/integrations/supabase/client";
import { withRequestDeadline } from "@/lib/request-deadline";
import { formatGuestRate, SIDES } from "@/lib/guest-domain";
import {
  newContactImportRequestId,
  CONTACT_BATCH_SIZE,
  contactImportPayload,
  existingCampaignGreetings,
  existingCampaignOptions,
  verifiedContactOutcomes,
  type ContactRequest,
  type ImportedContact,
} from "@/lib/contact-import-request";
import {
  clearAllContactDrafts,
  ContactDraftConflict,
  deleteContactDraft,
  frozenContactCategoryIsCurrent,
  loadContactDraft,
  makeContactDraft,
  purgeExpiredContactDrafts,
  sameContactDraft,
  saveContactDraft,
  type ContactDraftRecord,
} from "@/lib/contact-import-draft";
import {
  assignCategoryToPendingInvites,
  buildInvitedContactDraft,
  lastUndoableContactDecision,
  canCorrectContact,
  classifyContactSwipe,
  compactPhoneInput,
  contactDuplicateOptions,
  contactSearch,
  correctContactPreview,
  getPendingInvitedContactIndexes,
  getContactReviewWindow,
  inviteContactSelection,
  normalizeDraftCategoryName,
  normalizePhone,
  parsePastedContacts,
  prepareContactPreview,
  reviewContactSelection,
  rewindContactDecision,
  separateContactNumbers,
  sharedContactPhones,
  switchContactForPhone,
  summarizeContactDecisions,
  summarizeInvitedByCategory,
  type ContactDecision,
  type ContactDecisionHistoryEntry,
  type ContactPreview,
  type ContactPreviewStatus,
  type ContactReviewFilter,
  type RawContact,
} from "@/lib/contact-import";
import { readContactFiles } from "@/lib/contact-files";
import { browserContactPicker, checkContactProperties } from "@/lib/browser-contacts";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ContactGreetingReview } from "./ContactGreetingReview";

const ImportedContactCampaign = lazy(() => import("./ImportedContactCampaign"));

type CardTransition = ContactDecision | "undo";

const CARD_VARIANTS = {
  enter: (choice: CardTransition) => ({
    opacity: 0,
    x: choice === "invite" ? -26 : choice === "decline" ? 26 : 0,
    y: choice === "maybe" ? 16 : choice === "skip" ? -16 : 0,
    rotate: choice === "invite" ? -2 : choice === "decline" ? 2 : 0,
  }),
  center: { opacity: 1, x: 0, y: 0, rotate: 0 },
  exit: (choice: CardTransition) => ({
    opacity: 0,
    x: choice === "invite" ? 140 : choice === "decline" ? -140 : 0,
    y: choice === "maybe" ? -90 : choice === "skip" ? 90 : 0,
    rotate: choice === "invite" ? 7 : choice === "decline" ? -7 : 0,
  }),
};

const REDUCED_CARD_VARIANTS = {
  enter: { opacity: 1 },
  center: { opacity: 1 },
  exit: { opacity: 1 },
};

function SwipeCardFrame({ choice, children }: { choice: CardTransition; children: ReactNode }) {
  // AnimatePresence retains the departing card and its handlers until the spring finishes.
  const present = useIsPresent();
  const reducedMotion = useReducedMotion();
  return (
    <motion.div
      inert={!present}
      custom={choice}
      variants={reducedMotion ? REDUCED_CARD_VARIANTS : CARD_VARIANTS}
      initial="enter"
      animate="center"
      exit="exit"
      transition={
        reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 390, damping: 32, mass: 0.8 }
      }
    >
      {children}
    </motion.div>
  );
}

// Restoring a draft compacts its rows. Older groups have no index in the new review.
type ContactReceipt = ImportedContact & { index?: number };

type ContactImportDialogProps = {
  leaveGuard: DraftLeaveGuard;
  scopeId: string;
  canPrepareCampaign: boolean;
  onRetrySubscription?: () => Promise<void>;
  weddingDate: string | null;
  existingGuests: Guest[];
  readOnly: boolean;
  listUnavailable: boolean;
  categories: readonly GuestCategory[];
  categoriesAvailable: boolean;
  categoryReadFailed: boolean;
  reloadCategories: () => Promise<void>;
  canManageCategories: boolean;
  onCreateCategory: (name: string, color: string) => Promise<GuestCategory | null>;
  reloadGuests: () => Promise<boolean>;
  onClose: () => void;
};

const STATUS_LABEL: Record<ContactPreviewStatus, string> = {
  ready: "מוכן לבחירה",
  duplicate_import: "מספר כפול בייבוא",
  existing_guest: "כבר ברשימת המוזמנים",
  import_unavailable: "הבקשה פגה או שהקבוצה אינה זמינה. לא נוצרה קבוצה חדשה.",
  missing_name: "חסר שם",
  missing_phone: "חסר מספר טלפון",
  invalid_phone: "מספר טלפון לא תקין",
};

const REVIEW_PAGE_SIZE = 50;
const DECISION_LABELS: Record<ContactDecision, string> = {
  invite: "מוזמן",
  decline: "לא מוזמן",
  maybe: "אולי",
  skip: "דילוג",
};
const CATEGORY_COLORS = ["#e11d48", "#d97706", "#059669", "#2563eb", "#7c3aed"];
const BULK_UNASSIGNED = "__unassigned__";
const DRAFT_CONFLICT_MESSAGE = "הטיוטה במכשיר נמחקה או השתנתה בחלון אחר. השמירה האוטומטית הופסקה.";

function ContactAvatar({ photo, fullName }: { photo?: Blob; fullName: string }) {
  const [image, setImage] = useState<{ source: Blob; url: string } | null>(null);
  const [failedPhoto, setFailedPhoto] = useState<Blob | null>(null);
  useEffect(() => {
    setFailedPhoto(null);
    if (!photo) {
      setImage(null);
      return;
    }
    let url: string;
    try {
      url = URL.createObjectURL(photo);
    } catch {
      setImage(null);
      return;
    }
    setImage({ source: photo, url });
    return () => URL.revokeObjectURL(url);
  }, [photo]);

  if (photo && image?.source === photo && failedPhoto !== photo) {
    return (
      <img
        src={image.url}
        alt=""
        onError={() => setFailedPhoto(photo)}
        className="h-12 w-12 shrink-0 rounded-full object-cover"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-rose/10 text-base font-semibold text-rose"
    >
      {fullName
        .trim()
        .split(/\s+/u)
        .slice(0, 2)
        .map((part) => part[0])
        .join("")}
    </span>
  );
}

function ContactDialogFrame({
  children,
  onEscape,
  onSecondaryTouch,
}: {
  children: ReactNode;
  onEscape?: () => void;
  onSecondaryTouch?: () => void;
}) {
  const trigger = useRef<HTMLElement | null>(null);
  return (
    <Dialog.Root open>
      <Dialog.Portal>
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          onPointerDownCapture={(event) => {
            // A second finger also cancels a swipe when it lands on a control or the backdrop.
            if (event.pointerType === "touch" && !event.isPrimary) onSecondaryTouch?.();
          }}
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
            onEscape?.();
          }}
          dir="rtl"
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4"
        >
          <Dialog.Title className="sr-only">ייבוא אנשי קשר להזמנה</Dialog.Title>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type ContactCorrection = { fullName: string; phone: string };

function phoneOption(phone: string, preferredPhone?: string, matchesSearch = false) {
  const valid = !!normalizePhone(phone);
  return (
    <option key={phone} value={phone} disabled={!valid}>
      {valid ? phone : `${phone} (מספר לא תקין)`}
      {valid && phone === preferredPhone && " · מועדף בכרטיס"}
      {valid && matchesSearch && " · תואם לחיפוש"}
    </option>
  );
}

function ContactCorrectionForm({
  row,
  correction,
  onEdit,
  disabled,
  onApply,
}: {
  row: ContactPreview;
  correction?: ContactCorrection;
  onEdit: (patch: Partial<ContactCorrection>) => void;
  disabled: boolean;
  onApply: (fullName: string, phone: string) => string;
}) {
  const [message, setMessage] = useState("");
  return (
    <form
      autoComplete="off"
      className="mt-2 flex flex-wrap items-end gap-2"
      onInput={() => setMessage("")}
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled) return;
        const data = new FormData(event.currentTarget);
        setMessage(onApply(String(data.get("fullName") ?? ""), String(data.get("phone") ?? "")));
      }}
    >
      {!row.fullName.trim() && (
        <label className="min-w-0 flex-1 basis-36 text-xs">
          השלמת שם מלא
          <input
            name="fullName"
            value={correction?.fullName ?? ""}
            onChange={(event) => onEdit({ fullName: event.target.value })}
            aria-required="true"
            className="mt-1 min-h-11 w-full rounded-lg border border-input bg-card px-2 text-base"
            disabled={disabled}
          />
        </label>
      )}
      {(!row.normalizedPhones.length || row.status === "invalid_phone") && (
        <label className="min-w-0 flex-1 basis-36 text-xs">
          השלמת מספר טלפון
          <input
            name="phone"
            type="tel"
            dir="ltr"
            aria-required="true"
            value={correction?.phone ?? row.phones[0] ?? ""}
            onChange={(event) => onEdit({ phone: event.target.value })}
            className="mt-1 min-h-11 w-full rounded-lg border border-input bg-card px-2 text-base"
            disabled={disabled}
          />
        </label>
      )}
      <button
        type="submit"
        disabled={disabled}
        className="min-h-11 rounded-lg border border-border bg-card px-3 font-medium text-primary-deep hover:bg-secondary disabled:opacity-50"
      >
        עדכון בטיוטה
      </button>
      {message && (
        <p role="alert" className="w-full text-xs text-destructive">
          {message}
        </p>
      )}
    </form>
  );
}

function SeparateContact({
  name,
  first,
  keep,
  alternatives,
  disabled,
  onSeparate,
}: {
  name: string;
  first: string;
  keep: string;
  alternatives: string[];
  disabled: boolean;
  onSeparate: (number: string) => void;
}) {
  const [number, setNumber] = useState("");
  const valid = alternatives.includes(number);
  return (
    <div className="mt-2 space-y-2 border-t border-border pt-2">
      <p className="break-words text-xs">
        אלה אנשים שונים? אפשר להשאיר את {first} עם המספר{" "}
        <bdi dir="ltr" className="tabular-nums">
          {keep}
        </bdi>{" "}
        ולבחור מספר אחר עבור {name}.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label={`מספר נפרד עבור ${name}`}
          value={valid ? number : ""}
          onChange={(event) => setNumber(event.target.value)}
          disabled={disabled}
          dir={valid ? "ltr" : "rtl"}
          className="min-h-11 min-w-0 flex-1 basis-40 rounded-lg border border-border bg-card px-2 text-base"
        >
          <option value="" disabled>
            בחרו מספר נפרד
          </option>
          {alternatives.map((item) => (
            <option key={item} value={item} dir="ltr">
              {item}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-label={`הפרדת אנשי הקשר · ${name}`}
          disabled={disabled || !valid}
          onClick={() => onSeparate(number)}
          className="min-h-11 rounded-lg border border-border bg-card px-3 text-xs font-semibold text-primary-deep disabled:opacity-50"
        >
          הפרדת אנשי הקשר
        </button>
      </div>
    </div>
  );
}

export function ContactImportDialog({
  leaveGuard,
  scopeId,
  canPrepareCampaign,
  onRetrySubscription,
  weddingDate,
  existingGuests,
  readOnly: accessReadOnly,
  listUnavailable,
  categories,
  categoriesAvailable,
  categoryReadFailed,
  reloadCategories,
  canManageCategories,
  onCreateCategory,
  reloadGuests,
  onClose,
}: ContactImportDialogProps) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const readOnly = accessReadOnly || listUnavailable;
  const retryList = listUnavailable && !accessReadOnly;
  const retryAction =
    onRetrySubscription ??
    (retryList
      ? reloadGuests
      : categoryReadFailed && !accessReadOnly
        ? reloadCategories
        : undefined);
  const retryButton = useRef<HTMLButtonElement>(null);
  const retryPending = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const [rows, setRows] = useState<ContactPreview[] | null>(null);
  const [choices, setChoices] = useState<Record<number, ContactDecision>>({});
  const [phones, setPhones] = useState<Record<number, string>>({});
  const [groupSizes, setGroupSizes] = useState<Record<number, string>>({});
  const [categoryIds, setCategoryIds] = useState<Record<number, string>>({});
  const [sides, setSides] = useState<Record<number, GuestSide>>({});
  const [newCategoryName, setNewCategoryName] = useState("");
  const [newCategoryColor, setNewCategoryColor] = useState(CATEGORY_COLORS[0]);
  const [categorySaving, setCategorySaving] = useState(false);
  const [bulkCategoryId, setBulkCategoryId] = useState("");
  const [bulkMessage, setBulkMessage] = useState("");
  const [history, setHistory] = useState<ContactDecisionHistoryEntry[]>([]);
  const [cardTransition, setCardTransition] = useState<CardTransition>("undo");
  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [receipts, setReceipts] = useState<readonly ContactReceipt[]>([]);
  const currentReceipts = useRef(receipts);
  function replaceReceipts(next: readonly ContactReceipt[]) {
    // The next batch can persist its snapshot before React renders this batch.
    currentReceipts.current = next;
    setReceipts(next);
  }
  const saved = useMemo(
    () => new Set(receipts.flatMap(({ index }) => (index === undefined ? [] : [index]))),
    [receipts],
  );
  const resumedCount = receipts.length - saved.size;
  const [selectedExisting, setSelectedExisting] = useState<ReadonlyMap<string, ImportedContact>>(
    () => new Map(),
  );
  // Keep the exact selection through guest list refreshes. The RSVP reader verifies it again.
  const [preparing, setPreparing] = useState<readonly ImportedContact[] | null>(null);
  const campaignTitle = useRef<HTMLHeadingElement>(null);
  const campaignTrigger = useRef<HTMLButtonElement>(null);
  const canPrepare = canPrepareCampaign && !readOnly && !!userId;
  const keepCampaignOpen = canPrepare || !!onRetrySubscription;
  const includeReceipts = canPrepareCampaign || !!onRetrySubscription;
  // Preserve opt-ins across a failed read. Permission loss still clears the audience.
  const keepSelection = keepCampaignOpen || (retryList && canPrepareCampaign && !!userId);
  useEffect(() => {
    if (!keepCampaignOpen) setPreparing(null);
    else if (preparing) campaignTitle.current?.focus();
  }, [preparing, keepCampaignOpen]);
  useEffect(() => {
    if (!keepSelection) setSelectedExisting((current) => (current.size ? new Map() : current));
  }, [keepSelection]);
  const [replayed, setReplayed] = useState(false);
  const [notImported, setNotImported] = useState(0);
  const [attempted, setAttempted] = useState<number[]>([]);
  const uncertain = useMemo(
    () => new Set(attempted.filter((index) => !saved.has(index))),
    [attempted, saved],
  );
  const hasUnresolvedAttempt = uncertain.size > 0;
  const [step, setActiveStep] = useState("import");
  // Returning to deferred cards never clears a choice or makes it eligible for bulk invitation.
  const [revisit, setRevisit] = useState<{ indexes: number[]; position: number } | null>(null);
  const deck = useRef<HTMLDivElement>(null);
  const setStep = (next: string) => {
    setRevisit(null);
    setActiveStep(next);
  };
  const pane = useRef<HTMLDivElement>(null);
  useEffect(() => {
    pane.current?.scrollTo({ top: 0 });
  }, [step]);
  const [reviewPage, setReviewPage] = useState(0);
  const [reviewSearch, setReviewSearch] = useState("");
  const [reviewFilter, setReviewFilter] = useState<ContactReviewFilter>("all");
  // Rows keep their indices. The boundary belongs only to this open dialog.
  const [latestStart, setLatestStart] = useState(0);
  const [latestOnly, setLatestOnly] = useState(false);
  const reviewStart = latestOnly ? latestStart : 0;
  const [correctedIndex, setCorrectedIndex] = useState<number | null>(null);
  // Keep unapplied edits in this dialog only. They are never part of a device or server draft.
  const [corrections, setCorrections] = useState<Record<number, ContactCorrection>>({});
  const [editingNames, setEditingNames] = useState(false);
  function editCorrection(index: number, row: ContactPreview, patch: Partial<ContactCorrection>) {
    setCorrections((previous) => {
      const baseline = { fullName: "", phone: row.phones[0] ?? "" };
      const changed = { ...(previous[index] ?? baseline), ...patch };
      const next = { ...previous };
      if (changed.fullName === baseline.fullName && changed.phone === baseline.phone)
        delete next[index];
      else next[index] = changed;
      return next;
    });
  }
  function resetReview() {
    setLatestOnly(false);
    setCorrectedIndex(null);
    setReviewSearch("");
    setReviewFilter("all");
    setReviewPage(0);
  }
  const [lastSource, setLastSource] = useState("");
  const [error, setError] = useState("");
  const [readSource, setReadSource] = useState<"picker" | "files" | "draft" | null>(null);
  const reading = readSource !== null;
  const [saving, setSaving] = useState(false);
  const [availableDraft, setAvailableDraft] = useState<ContactDraftRecord | null>(null);
  const [draftEnabled, setDraftEnabled] = useState(false);
  const [draftStatus, setDraftStatus] = useState<
    "off" | "saving" | "saved" | "error" | "expired" | "conflict"
  >("off");
  const [picker, setPicker] = useState(browserContactPicker);
  const [includePhotos, setIncludePhotos] = useState(false);
  const [manualName, setManualName] = useState("");
  const [manualPhone, setManualPhone] = useState("");
  const [pastedList, setPastedList] = useState("");
  const [pasteError, setPasteError] = useState("");
  const pasteInput = useRef<HTMLTextAreaElement>(null);
  const readVersion = useRef(0);
  const mounted = useRef(true);
  const saveInFlight = useRef(false);
  const draftSession = useRef<{ createdAt: number; base: ContactDraftRecord | null } | null>(null);
  const draftWriteQueue = useRef<Promise<void>>(Promise.resolve());
  const draftWriteVersion = useRef(0);
  const confirmedRef = useRef(new Set<number>());
  const requests = useRef(new Map<number, ContactRequest>());
  const readOnlyRef = useRef(readOnly);
  const scopeRef = useRef(scopeId);
  const swipeStart = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const reducedMotion = useReducedMotion();
  readOnlyRef.current = readOnly;
  scopeRef.current = scopeId;
  useEffect(() => {
    if (retryAction && !saving && !retrying && !preparing) {
      retryButton.current?.scrollIntoView({ block: "center" });
    }
  }, [retryAction, saving, retrying, preparing]);

  const retryRead = async () => {
    if (!retryAction || saving || retryPending.current) return;
    retryPending.current = true;
    setRetrying(true);
    try {
      await retryAction();
    } finally {
      retryPending.current = false;
      if (mounted.current) setRetrying(false);
    }
  };

  const stopConflictingDraft = useCallback((latest: ContactDraftRecord | null) => {
    draftWriteVersion.current++;
    draftSession.current = null;
    setDraftEnabled(false);
    setAvailableDraft(latest);
    setDraftStatus("conflict");
  }, []);

  const expireDeviceDraft = useCallback(() => {
    draftWriteVersion.current++;
    draftSession.current = null;
    setDraftEnabled(false);
    setAvailableDraft(null);
    setDraftStatus("expired");
    void draftWriteQueue.current
      .then(() => purgeExpiredContactDrafts())
      .catch(() => {
        if (mounted.current) setError("ניקוי הטיוטה שפג תוקפה נכשל. נסו למחוק את הטיוטות מהמכשיר.");
      });
  }, []);

  const persistDraft = useCallback(
    async (replace = false) => {
      const session = draftSession.current;
      if (!userId || !session) throw new Error("LOCAL_DRAFT_UNAVAILABLE");
      const now = Date.now();
      const snapshot = makeContactDraft({
        userId,
        eventId: scopeId,
        now,
        createdAt: session.createdAt,
        rows: rows ?? [],
        choices,
        phones,
        groupSizes,
        categoryIds,
        sides,
        requests: requests.current,
        saved: confirmedRef.current,
        receipts: includeReceipts ? currentReceipts.current : undefined,
      });
      if (snapshot.expiresAt <= now) {
        expireDeviceDraft();
        throw new Error("LOCAL_DRAFT_EXPIRED");
      }
      const version = ++draftWriteVersion.current;
      setDraftStatus("saving");
      const write = draftWriteQueue.current.then(async () => {
        if (draftSession.current !== session) throw new ContactDraftConflict(null);
        // Compare with the preceding committed write, not the version at render time.
        if (snapshot.rows.length) {
          session.base = await saveContactDraft(snapshot, session.base, replace);
        } else {
          await deleteContactDraft(snapshot, session.base);
          session.base = null;
        }
      });
      draftWriteQueue.current = write.catch(() => undefined);
      try {
        await write;
        if (mounted.current && version === draftWriteVersion.current) {
          if (snapshot.rows.length === 0) setAvailableDraft(null);
          setDraftStatus("saved");
        }
      } catch (cause) {
        if (mounted.current && draftSession.current === session) {
          if (cause instanceof ContactDraftConflict) stopConflictingDraft(cause.latest);
          else if (version === draftWriteVersion.current) setDraftStatus("error");
        }
        throw cause;
      }
    },
    [
      userId,
      scopeId,
      rows,
      choices,
      phones,
      groupSizes,
      categoryIds,
      sides,
      includeReceipts,
      expireDeviceDraft,
      stopConflictingDraft,
    ],
  );

  useEffect(() => {
    if (!userId) return;
    let active = true;
    void loadContactDraft({ userId, eventId: scopeId }).then(
      (draft) => {
        if (active) setAvailableDraft(draft);
      },
      () => {
        if (active) setDraftStatus("error");
      },
    );
    return () => {
      active = false;
    };
  }, [userId, scopeId]);

  useEffect(() => {
    if (!draftEnabled) return;
    void persistDraft().catch(() => undefined);
  }, [draftEnabled, persistDraft]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      readVersion.current += 1;
    };
  }, []);

  const hasPendingContacts = useMemo(
    () => rows?.some((row, index) => row.status === "ready" && !saved.has(index)),
    [rows, saved],
  );
  const manualWarning =
    manualName.trim() || manualPhone.trim()
      ? "פרטי איש הקשר שהקלדתם עדיין לא נוספו לייבוא ויאבדו בסגירה."
      : null;
  const importWarning = saving
    ? "שמירת המוזמנים עדיין מתבצעת. בדקו את רשימת המוזמנים לפני ייבוא חוזר."
    : hasUnresolvedAttempt && !(draftEnabled && draftStatus === "saved")
      ? "יש שמירה שטרם אומתה. סגירה תאבד את מזהה הבקשה הבטוח לחזרה. בדקו את רשימת המוזמנים לפני ייבוא חוזר, כדי לא ליצור כפילות."
      : draftEnabled && draftStatus !== "saved"
        ? "שמירת טיוטת הייבוא במכשיר טרם אושרה. בחירות שלא נשמרו יאבדו."
        : !draftEnabled && hasPendingContacts
          ? "בחירות ופרטים שלא נשמרו בייבוא אנשי הקשר יאבדו. מוזמנים שכבר נשמרו באירוע יישארו ברשימה."
          : null;
  const unappliedWarning = [
    manualWarning,
    selectedExisting.size > 0 &&
      "בחירת הקבוצות הקיימות בחלון הייבוא תתאפס. טיוטת קמפיין ששמרתם באירוע תישאר.",
    pastedList.trim() && "רשימת אנשי הקשר שהדבקתם עדיין לא נוספה לבדיקה ותאבד בסגירה.",
    Object.keys(corrections).length > 0 && "תיקונים לפרטי אנשי קשר שעדיין לא החלתם יאבדו.",
    editingNames && "שינויים בשמות לפנייה שעדיין לא החלתם יאבדו.",
  ]
    .filter(Boolean)
    .join("\n");
  const exitWarning = [importWarning, unappliedWarning].filter(Boolean).join("\n");
  const exitGuard = (
    <DraftExitGuard
      message={exitWarning ? exitWarning + "\nלצאת בכל זאת?" : null}
      leaveGuard={leaveGuard}
    />
  );

  useEffect(() => {
    if (picker.state !== "checking") return;
    let active = true;
    // Bound the capability probe only. Choosing people can take as long as needed.
    void withRequestDeadline(() => checkContactProperties(picker.manager)).then(
      (result) => {
        if (active) setPicker(result);
      },
      () => {
        if (active) setPicker({ state: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [picker]);

  const stopWaiting = () => {
    // Native pickers and device storage may still reply. Ignore the abandoned
    // read, including its finally block if the user started a new one.
    readVersion.current++;
    setReadSource(null);
    requestAnimationFrame(() =>
      pane.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus(),
    );
  };

  const restoreSavedDraft = async () => {
    // Restoring replaces the request map, including the IDs needed for a safe retry.
    if (
      !availableDraft ||
      saving ||
      saveInFlight.current ||
      reading ||
      !userId ||
      hasUnresolvedAttempt
    )
      return;
    if (
      rows?.length &&
      !window.confirm("שחזור הטיוטה השמורה יחליף את אנשי הקשר שבחלון הנוכחי. להמשיך?")
    )
      return;
    if (availableDraft.expiresAt <= Date.now()) {
      expireDeviceDraft();
      return;
    }
    // The resume button can outlive a deletion in another tab. Recheck before
    // copying names, pending import requests or destinations into the dialog.
    const version = ++readVersion.current;
    setReadSource("draft");
    try {
      const current = await loadContactDraft({ userId, eventId: scopeId });
      if (!mounted.current || version !== readVersion.current) return;
      if (!sameContactDraft(current, availableDraft)) {
        stopConflictingDraft(current);
        return;
      }
    } catch {
      if (mounted.current && version === readVersion.current)
        setError("לא הצלחנו לקרוא את הטיוטה מהמכשיר. נסו שוב.");
      return;
    } finally {
      if (mounted.current && version === readVersion.current) setReadSource(null);
    }
    const restoredRows = prepareContactPreview(
      availableDraft.rows.map((row) => ({
        fullName: row.fullName,
        phones: row.phones,
        ...(row.preferredPhoneIndex !== undefined
          ? { preferredPhone: row.phones[row.preferredPhoneIndex] }
          : {}),
        sharedPhoneIndexes: row.sharedPhoneIndexes,
        ...(row.givenName !== undefined ? { givenName: row.givenName } : {}),
      })),
      existingGuests,
      "saved",
    );
    const nextChoices: Record<number, ContactDecision> = {};
    const nextPhones: Record<number, string> = {};
    const nextSizes: Record<number, string> = {};
    const nextCategories: Record<number, string> = {};
    const nextSides: Record<number, GuestSide> = {};
    const nextRequests = new Map<number, ContactRequest>();
    availableDraft.rows.forEach((row, index) => {
      if (row.decision) nextChoices[index] = row.decision;
      if (row.selectedPhone) nextPhones[index] = row.selectedPhone;
      if (row.groupSize !== undefined) nextSizes[index] = row.groupSize;
      if (row.categoryId) nextCategories[index] = row.categoryId;
      if (row.side) nextSides[index] = row.side;
      if (row.request) {
        // A lost response can make an already committed import look like a
        // duplicate after reload. Only a frozen request is eligible to replay.
        nextRequests.set(index, row.request);
        // Keep the original spelling for requests frozen before direction marks were stripped.
        restoredRows[index].fullName = row.fullName;
        restoredRows[index].status = "ready";
      }
    });
    resetReview();
    setCorrections({});
    setSelectedExisting(new Map());
    setRows(restoredRows);
    setLatestStart(0);
    setStep(
      restoredRows.some((row, i) => row.status === "ready" && !nextChoices[i])
        ? "choose"
        : "review",
    );
    setChoices(nextChoices);
    setPhones(nextPhones);
    setGroupSizes(nextSizes);
    setCategoryIds(nextCategories);
    setSides(nextSides);
    requests.current = nextRequests;
    confirmedRef.current.clear();
    replaceReceipts(availableDraft.receipts ?? []);
    setAttempted([...nextRequests.keys()]);
    setReplayed(false);
    setNotImported(0);
    setHistory([]);
    setLastSource("טיוטה שמורה במכשיר");
    draftSession.current = { createdAt: availableDraft.createdAt, base: availableDraft };
    setDraftEnabled(true);
    setDraftStatus("saved");
    setAvailableDraft(null);
    setError("");
  };

  const enableDeviceDraft = async () => {
    if (!userId || saving || reading || draftEnabled || draftSession.current) return;
    if (
      availableDraft &&
      !window.confirm("יש טיוטה שמורה במכשיר. יצירת טיוטה חדשה תחליף אותה. להמשיך?")
    )
      return;
    const session = { createdAt: Date.now(), base: availableDraft };
    draftSession.current = session;
    try {
      await persistDraft(true);
      if (!mounted.current || draftSession.current !== session) return;
      setDraftEnabled(true);
      setAvailableDraft(null);
      setError("");
    } catch (cause) {
      if (draftSession.current === session) draftSession.current = null;
      if (mounted.current && !(cause instanceof ContactDraftConflict))
        setError("שמירת טיוטה במכשיר אינה זמינה. אפשר להמשיך בחלון הזה בלבד.");
    }
  };

  const removeDeviceDraft = async (all = false) => {
    if (!userId || saving || reading || (!all && !draftEnabled && !availableDraft)) return;
    if (
      all &&
      !window.confirm(
        "כל טיוטות ייבוא אנשי הקשר שנשמרו בדפדפן הזה, גם מחשבונות אחרים, יימחקו. בחירות שכבר נשמרו ברשימת המוזמנים לא יימחקו. להמשיך?",
      )
    )
      return;
    if (
      !all &&
      hasUnresolvedAttempt &&
      !window.confirm(
        "יש ניסיון שמירה שלא אומת. מחיקת הטיוטה תאבד את מזהה הבקשה לשחזור לאחר רענון. למחוק בכל זאת?",
      )
    )
      return;
    const session = draftSession.current;
    const removal = draftWriteQueue.current.then(async () => {
      if (all) await clearAllContactDrafts();
      else {
        if (session !== draftSession.current) return;
        await deleteContactDraft(
          { userId, eventId: scopeId },
          session ? session.base : availableDraft,
        );
      }
      // Invalidate queued autosaves before letting them run behind a deletion.
      draftSession.current = null;
      draftWriteVersion.current++;
      if (!mounted.current) return;
      setDraftEnabled(false);
      setDraftStatus("off");
      setAvailableDraft(null);
      setError("");
    });
    draftWriteQueue.current = removal.catch(() => undefined);
    try {
      await removal;
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof ContactDraftConflict) stopConflictingDraft(cause.latest);
      else
        setError(
          all
            ? "מחיקת טיוטות אנשי הקשר מהמכשיר נכשלה. נסו שוב."
            : "מחיקת הטיוטה מהמכשיר נכשלה. נסו שוב.",
        );
    }
  };

  const currentIndex = useMemo(
    () =>
      revisit
        ? (revisit.indexes[revisit.position] ?? -1)
        : (rows?.findIndex((row, index) => row.status === "ready" && !choices[index]) ?? -1),
    [choices, rows, revisit],
  );
  const pending = useMemo(
    () => getPendingInvitedContactIndexes(rows ?? [], choices, saved),
    [choices, rows, saved],
  );
  const campaignReady = canPrepare && !hasUnresolvedAttempt && !pending.length && !saving;
  const showSavedCampaign = campaignReady && receipts.length > 0;
  useEffect(() => {
    if (showSavedCampaign && step === "review" && !preparing)
      campaignTrigger.current?.scrollIntoView({ block: "nearest" });
  }, [showSavedCampaign, step, preparing]);
  const reviewable = useMemo(
    () => getPendingInvitedContactIndexes(rows ?? [], choices, saved, uncertain),
    [uncertain, choices, rows, saved],
  );
  const availableCategoryIds = useMemo(
    () => new Set(categories.map((category) => category.id)),
    [categories],
  );
  const missingCategory = reviewable.find(
    (index) => categoryIds[index] && !availableCategoryIds.has(categoryIds[index]),
  );
  // Without a matching option the browser displays "unassigned" even though
  // the draft still contains a category ID and requires an explicit decision.
  function categoryOptions(selected: string | undefined) {
    return (
      <>
        {selected && !availableCategoryIds.has(selected) && (
          <option value={selected} disabled>
            הקטגוריה אינה זמינה
          </option>
        )}
        <option value="">ללא קטגוריה</option>
        {categories.map((category) => (
          <option key={category.id} value={category.id}>
            {category.name}
          </option>
        ))}
      </>
    );
  }
  // Restore the saved selection as-is. Require an explicit change before any
  // batch is written, even when the affected contact is on a different page.
  const invalidSelection = useMemo(() => {
    if (!rows) return;
    const index = reviewable.find((i) => !normalizePhone(phones[i] ?? rows[i].selectedPhone ?? ""));
    return index === undefined ? undefined : rows[index];
  }, [phones, reviewable, rows]);

  const applyGreetings = (names: ReadonlyMap<number, string>) => {
    if (saving || saveInFlight.current || reading || readOnlyRef.current) return;
    setRows(
      (previous) =>
        previous?.map((row, index) =>
          names.has(index) ? { ...row, givenName: names.get(index) } : row,
        ) ?? null,
    );
  };

  const changeContactPhone = (index: number, phone: string) => {
    if (
      !rows ||
      readOnlyRef.current ||
      saving ||
      reading ||
      saveInFlight.current ||
      confirmedRef.current.has(index) ||
      requests.current.has(index) ||
      phone === (phones[index] ?? rows[index].selectedPhone)
    )
      return;
    setPhones((previous) => ({ ...previous, [index]: phone }));
    // A greeting for one number must never silently follow a different destination.
    if (rows[index].givenName)
      setRows(
        (previous) =>
          previous?.map((row, i) => (i === index ? { ...row, givenName: "" } : row)) ?? null,
      );
  };

  const summary = useMemo(
    () => summarizeContactDecisions(rows ?? [], choices, saved),
    [choices, rows, saved],
  );
  const reviewed = revisit?.position ?? summary.decided;
  const cardCount = revisit?.indexes.length ?? summary.eligible;
  const progress = cardCount ? (100 * reviewed) / cardCount : 0;
  const invitedByCategory = useMemo(
    () =>
      summarizeInvitedByCategory(rows ?? [], choices, categoryIds, categories, saved, uncertain),
    [categoryIds, categories, choices, rows, saved, uncertain],
  );
  const current = currentIndex >= 0 ? rows?.[currentIndex] : null;
  const sharedPhones = useMemo(() => sharedContactPhones(rows ?? []), [rows]);
  const greetingHints = useMemo(
    () =>
      preparing && selectedExisting.size
        ? existingCampaignGreetings(rows ?? [], selectedExisting, sharedPhones)
        : undefined,
    [preparing, rows, selectedExisting, sharedPhones],
  );
  const currentPhone = phones[currentIndex] ?? current?.selectedPhone;
  const sharedDestination = !!currentPhone && sharedPhones.has(currentPhone);
  const existingByPhone = useMemo(() => {
    const matches = new Map<string, Guest | null>();
    for (const guest of existingGuests) {
      if (guest.event_id !== scopeId || !guest.phone) continue;
      const phone = normalizePhone(guest.phone);
      if (phone) matches.set(phone, matches.has(phone) ? null : guest);
    }
    return matches;
  }, [existingGuests, scopeId]);
  const { replacements: duplicateOptions, separations } = useMemo(
    () => contactDuplicateOptions(rows ?? [], existingByPhone, saved, uncertain, choices, phones),
    [rows, existingByPhone, saved, uncertain, choices, phones],
  );
  const canCompareCurrent =
    sharedDestination &&
    [...duplicateOptions.values()].some(
      ({ previous, phone }) => previous === currentIndex && phone === currentPhone,
    );
  const locked = useMemo(() => {
    const indexes = new Set([...saved, ...uncertain]);
    rows?.forEach((row, index) => {
      if (row.status !== "ready") indexes.add(index);
    });
    return indexes;
  }, [rows, saved, uncertain]);
  const latest = useMemo(() => {
    if (!rows || !latestStart) return null;
    const added = rows.slice(latestStart);
    return {
      count: added.length,
      blocked: added.filter((row) => row.status !== "ready").length,
      names: added
        .slice(0, 2)
        .map((row) => row.fullName || "ללא שם")
        .join(" · "),
    };
  }, [rows, latestStart]);
  const phoneQuery = useMemo(
    () => (compactPhoneInput(reviewSearch) ? contactSearch(reviewSearch) : null),
    [reviewSearch],
  );
  const review = useMemo(
    () =>
      rows && step === "review"
        ? reviewContactSelection(
            rows,
            choices,
            locked,
            reviewSearch,
            reviewFilter,
            sharedPhones,
            reviewStart,
            phones,
          )
        : { matches: [], eligible: [], phoneMismatches: new Set<number>() },
    [rows, step, choices, locked, reviewSearch, reviewFilter, sharedPhones, reviewStart, phones],
  );
  const reviewWindow = getContactReviewWindow(review.matches.length, reviewPage, REVIEW_PAGE_SIZE);
  const filtered = latestOnly || !!reviewSearch.trim() || reviewFilter !== "all";
  const existingOptions = useMemo(
    () => existingCampaignOptions(canPrepare ? (rows ?? []) : [], existingByPhone, receipts),
    [canPrepare, rows, existingByPhone, receipts],
  );
  const existingMatches = useMemo(() => {
    const groups = new Map<string, ImportedContact>();
    for (const index of review.matches) {
      // Searching a second number must not silently select the first number on a card.
      const numbers = rows?.[index].normalizedPhones;
      if (numbers?.length !== 1 || review.phoneMismatches.has(index)) continue;
      const match = existingOptions.get(index)?.get(numbers[0]);
      if (match) groups.set(match.guestId, match);
    }
    return groups;
  }, [existingOptions, review, rows]);
  const staleExisting = [...selectedExisting.values()].some(
    ({ guestId, phone }) => existingByPhone.get(phone)?.id !== guestId,
  );
  const campaignCount = receipts.length + selectedExisting.size;
  const showCampaignAction = campaignReady && (campaignCount > 0 || existingOptions.size > 0);
  function toggleExisting(groups: Iterable<ImportedContact>, checked: boolean) {
    if (!canPrepare || saving || reading) return;
    const next = new Map(selectedExisting);
    for (const group of groups) {
      if (checked) next.set(group.guestId, group);
      else next.delete(group.guestId);
    }
    setSelectedExisting(next);
  }
  const lastChoice = history[lastUndoableContactDecision(history, locked)];
  const undoWarningId = useId();
  const undoIncludesEarlier =
    latestOnly &&
    lastChoice &&
    ("invited" in lastChoice
      ? lastChoice.invited.some((index) => index < reviewStart && !locked.has(index))
      : lastChoice.index < reviewStart);
  const markedTogether =
    lastChoice && "invited" in lastChoice
      ? lastChoice.invited.filter((index) => !locked.has(index)).length
      : 0;

  function inviteMatches() {
    if (!review.eligible.length || readOnlyRef.current || saving || reading || saveInFlight.current)
      return;
    const result = inviteContactSelection(choices, history, review.eligible);
    setHistory(result.history);
    setChoices(result.choices);
    setBulkMessage("");
  }

  function replaceDuplicate(index: number) {
    const option = duplicateOptions.get(index);
    if (!rows || !option || saving || reading || readOnlyRef.current || saveInFlight.current)
      return;
    const { previous, phone } = option;
    if (
      [previous, index].some(
        (i) => i !== null && (confirmedRef.current.has(i) || requests.current.has(i)),
      )
    )
      return;
    if (
      !window.confirm(
        [
          previous === null
            ? `להשתמש ב״${rows[index].fullName}״ למספר הפנוי \u2066${phone}\u2069?`
            : `להשתמש ב״${rows[index].fullName}״ במקום ״${rows[previous].fullName}״ למספר \u2066${phone}\u2069?`,
          previous !== null && choices[previous]
            ? "ההחלטה הקודמת תתבטל. תוכלו לבחור מחדש אם להזמין את איש הקשר הזה."
            : "אחרי האישור תוכלו לבחור אם להזמין את איש הקשר הזה.",
          "השינוי יחול רק בטיוטת הייבוא. לא יישלחו הודעות.",
        ].join("\n"),
      )
    )
      return;
    const next = switchContactForPhone(rows, choices, history, phones, index, option);
    setRows(next.rows);
    setChoices(next.choices);
    setHistory(next.history);
    setPhones(next.phones);
    focusResolvedContact(index);
  }

  function separateDuplicate(index: number, number: string) {
    const option = separations.get(index);
    if (!rows || !option || saving || reading || readOnlyRef.current || saveInFlight.current)
      return;
    const { previous, keep } = option;
    if ([previous, index].some((i) => confirmedRef.current.has(i) || requests.current.has(i)))
      return;
    const next = separateContactNumbers(rows, phones, index, option, number);
    if (
      !next ||
      !window.confirm(
        [
          "להשאיר בטיוטה רק את המספרים האלה לשני אנשי הקשר?",
          `${rows[previous].fullName} · \u2066${keep}\u2069`,
          `${rows[index].fullName} · \u2066${number}\u2069`,
          `הבחירה של ${rows[previous].fullName} תישמר. אחר כך תוכלו לבחור אם להזמין את ${rows[index].fullName}. לא יישלחו הודעות.`,
        ].join("\n"),
      )
    )
      return;
    setRows(next.rows);
    setPhones(next.phones);
    focusResolvedContact(index, true);
  }

  function focusResolvedContact(index: number, separated = false) {
    setBulkMessage("");
    setCorrectedIndex(index);
    // The old shared number may no longer be searchable after separating a pair.
    if (reviewFilter === "blocked" || (separated && reviewSearch.trim())) {
      setReviewFilter("all");
      setReviewSearch("");
      setReviewPage(Math.floor((index - reviewStart) / REVIEW_PAGE_SIZE));
    }
    requestAnimationFrame(() =>
      pane.current?.querySelector<HTMLSelectElement>(`[data-contact-decision="${index}"]`)?.focus(),
    );
  }

  const resetSwipe = () => {
    swipeStart.current = null;
    setDragX(0);
    setDragging(false);
  };

  const choose = (index: number, choice: ContactDecision | "") => {
    if (
      !rows ||
      rows[index]?.status !== "ready" ||
      confirmedRef.current.has(index) ||
      requests.current.has(index) ||
      saving ||
      readOnly
    )
      return;
    if (revisit) {
      if (index !== currentIndex || !choice) return;
      // Keeping “maybe” or skipping again counts as reviewing this card once.
      setRevisit({ ...revisit, position: revisit.position + 1 });
    } else if ((choices[index] ?? "") === choice) return;
    resetSwipe();
    setBulkMessage("");
    setCardTransition(choice || "undo");
    setHistory((previous) => [...previous, { index, previous: choices[index] }]);
    setChoices((previous) => {
      if (choice) return { ...previous, [index]: choice };
      const next = { ...previous };
      delete next[index];
      return next;
    });
  };

  const undo = () => {
    if (saving || reading || readOnlyRef.current || saveInFlight.current || !history.length) return;
    const result = rewindContactDecision(choices, history, locked);
    if (!result) return;
    resetSwipe();
    setBulkMessage("");
    setCardTransition("undo");
    if (revisit) {
      setRevisit(revisit.position > 0 ? { ...revisit, position: revisit.position - 1 } : null);
    }
    setChoices(result.choices);
    setHistory(result.history);
  };

  const createCategory = async () => {
    if (saving || readOnly || categorySaving || !canManageCategories || !categoriesAvailable)
      return;
    const name = normalizeDraftCategoryName(
      newCategoryName,
      categories.map((category) => category.name),
    );
    if (!name) {
      setError("שם הקטגוריה חייב להיות ייחודי ובאורך עד 60 תווים.");
      return;
    }
    setCategorySaving(true);
    try {
      const result = await onCreateCategory(name, newCategoryColor);
      if (!mounted.current) return;
      if (!result) {
        setError("הקטגוריה לא נשמרה. נסו שוב לפני שמירת המוזמנים.");
        return;
      }
      setNewCategoryName("");
      setError("");
    } finally {
      if (mounted.current) setCategorySaving(false);
    }
  };

  const bulkAssignCategory = () => {
    if (!rows || saving || readOnly || !bulkCategoryId) return;
    const categoryId = bulkCategoryId === BULK_UNASSIGNED ? null : bulkCategoryId;
    try {
      const result = assignCategoryToPendingInvites(
        rows,
        choices,
        categoryIds,
        new Set([...confirmedRef.current, ...requests.current.keys()]),
        categoryId,
        availableCategoryIds,
      );
      if (!result.count) {
        setBulkMessage("אין קבוצות מוזמנים ממתינות לשיוך.");
        return;
      }
      setCategoryIds(result.assignments);
      setBulkMessage(
        `השינוי הוחל על ${result.count === 1 ? "קבוצה אחת" : `${result.count} קבוצות`} בטיוטה. הוא יישמר רק לאחר שמירת המוזמנים.`,
      );
    } catch {
      setBulkMessage("הקטגוריה שנבחרה אינה זמינה. בחרו קטגוריה אחרת.");
    }
  };

  const correctRow = (index: number, fullName: string, phone: string) => {
    if (
      !rows ||
      readOnlyRef.current ||
      saving ||
      reading ||
      saveInFlight.current ||
      confirmedRef.current.has(index) ||
      requests.current.has(index)
    )
      return "לא ניתן לערוך את איש הקשר כרגע.";
    const result = correctContactPreview(rows, index, { fullName, phone }, existingGuests);
    if (!result.ok) {
      switch (result.reason) {
        case "missing_name":
          return "הזינו שם מלא.";
        case "invalid_phone":
          return "הזינו מספר טלפון תקין.";
        case "existing_guest":
          return "המספר כבר שייך למוזמן באירוע.";
        case "duplicate_import":
          return "המספר כבר מופיע בייבוא. בדקו את איש הקשר האחר.";
        case "locked":
          return "לא ניתן לערוך את איש הקשר הזה.";
      }
    }
    setRows(rows.map((row, i) => (i === index ? result.row : row)));
    setPhones((previous) => {
      if (!(index in previous)) return previous;
      const next = { ...previous };
      delete next[index];
      return next;
    });
    setCorrections((previous) => {
      const next = { ...previous };
      delete next[index];
      return next;
    });
    setCorrectedIndex(index);
    return "";
  };

  const appendContacts = (contacts: RawContact[], source: string) => {
    resetReview();
    const previous = rows ?? [];
    const additions = prepareContactPreview([...previous, ...contacts], existingGuests).slice(
      previous.length,
    );
    const canChoose = additions.some((row) => row.status === "ready");
    setLatestStart(previous.length);
    setLatestOnly(previous.length > 0 && !canChoose);
    setStep(canChoose ? "choose" : "review");
    setRows([...previous, ...additions]);
    setLastSource(source);
    setError("");
  };

  const addManualContact = () => {
    if (saving || reading || readOnly) return;
    if (!manualName.trim() || !normalizePhone(manualPhone)) {
      setError("יש להזין שם ומספר טלפון תקין.");
      return;
    }
    appendContacts([{ fullName: manualName.trim(), phones: [manualPhone.trim()] }], "הזנה ידנית");
    setManualName("");
    setManualPhone("");
  };

  const addPastedContacts = () => {
    if (saving || reading || readOnlyRef.current || saveInFlight.current) return;
    const parsed = parsePastedContacts(pastedList);
    if (!parsed.ok) {
      setPasteError(
        parsed.format === "vcard"
          ? "לא הצלחנו לקרוא את כרטיסי הקשר. הדביקו כרטיסים שלמים בלבד, או בחרו קובץ VCF. הרשימה עדיין לא נוספה."
          : parsed.format === "table"
            ? `בדקו את שורה ${parsed.line}. ודאו שמספר העמודות תואם לכותרת ושיש שם ומספר טלפון תקין. הרשימה עדיין לא נוספה.`
            : parsed.line
              ? `בדקו את שורה ${parsed.line}. כתבו שם ואחריו מספר טלפון אחד תקין. הרשימה עדיין לא נוספה.`
              : "הדביקו לפחות שם אחד ומספר טלפון.",
      );
      const input = pasteInput.current;
      if (input && parsed.line) {
        const lines = input.value.split(/[\n\u2028\u2029]/);
        const start = lines
          .slice(0, parsed.line - 1)
          .reduce((sum, line) => sum + line.length + 1, 0);
        input.focus();
        input.setSelectionRange(start, start + lines[parsed.line - 1].length);
      }
      return;
    }
    appendContacts(parsed.contacts, "רשימה שהודבקה");
    setPasteError("");
    setPastedList("");
  };

  const pickContacts = async () => {
    if (picker.state !== "ready" || saving || reading || readOnly) return;
    const version = ++readVersion.current;
    setReadSource("picker");
    setError("");
    setIncludePhotos(false);
    try {
      const selected = await picker.pick(includePhotos);
      if (!mounted.current || version !== readVersion.current || readOnlyRef.current) return;
      if (selected.length) appendContacts(selected, "אנשי קשר מהמכשיר");
    } catch (cause) {
      if (!mounted.current || version !== readVersion.current || readOnlyRef.current) return;
      if (cause instanceof DOMException && cause.name === "AbortError") return;
      setError(
        cause instanceof DOMException && cause.name === "NotAllowedError"
          ? "לא התקבל אישור לשיתוף אנשי קשר. אפשר לנסות שוב, לבחור קובץ או להקליד שם וטלפון."
          : "בחירת אנשי הקשר לא זמינה כרגע. אפשר לנסות שוב, לבחור קובץ או להקליד שם וטלפון.",
      );
    } finally {
      if (mounted.current && version === readVersion.current) setReadSource(null);
    }
  };

  const readFiles = async (files: File[], replace: boolean) => {
    if (!files.length || reading || saving || saveInFlight.current || readOnlyRef.current) return;
    if ([...requests.current.keys()].some((index) => !confirmedRef.current.has(index))) {
      setError("יש מוזמן שניסיון שמירתו טרם אומת. נסו שוב את אותה שורה לפני טעינת קובץ אחר.");
      return;
    }
    const version = ++readVersion.current;
    setError("");
    setReadSource("files");
    const isCurrent = () =>
      mounted.current && version === readVersion.current && !readOnlyRef.current;
    try {
      const contacts = await readContactFiles(
        files,
        (number) => {
          if (!isCurrent()) return false;
          const source = files.length > 1 ? `קובץ ${number} מתוך ${files.length}` : "הקובץ";
          return window.confirm(
            `${source} עשוי להיות בקידוד עברי ישן (Windows-1255). לפתוח אותו לבדיקה? ודאו שהשמות מוצגים נכון לפני שמירת המוזמנים.`,
          );
        },
        isCurrent,
      );
      if (!contacts.length || !isCurrent()) return;
      const source = files.length === 1 ? files[0].name : `${files.length} קבצים`;
      if (rows?.length && !replace) {
        appendContacts(contacts, source);
        return;
      }
      const nextRows = prepareContactPreview(contacts, existingGuests);
      if (
        rows?.length &&
        !window.confirm(
          "החלפת הטיוטה תסיר את הבחירות הנוכחיות. מוזמנים שכבר נשמרו באירוע יישארו ברשימה. להחליף את הטיוטה?",
        )
      )
        return;
      setCorrections({});
      setSelectedExisting(new Map());
      setRows(nextRows);
      setLatestStart(0);
      setStep(nextRows.some((row) => row.status === "ready") ? "choose" : "review");
      resetSwipe();
      setChoices({});
      setPhones({});
      setGroupSizes({});
      setCategoryIds({});
      setSides({});
      setNewCategoryName("");
      setNewCategoryColor(CATEGORY_COLORS[0]);
      setBulkCategoryId("");
      setBulkMessage("");
      setHistory([]);
      confirmedRef.current.clear();
      requests.current.clear();
      replaceReceipts([]);
      setAttempted([]);
      setReplayed(false);
      setNotImported(0);
      resetReview();
      setLastSource(source);
    } catch (cause) {
      if (mounted.current && version === readVersion.current) {
        setError(cause instanceof Error ? cause.message : "לא הצלחנו לקרוא את הקובץ.");
      }
    } finally {
      if (mounted.current && version === readVersion.current) setReadSource(null);
    }
  };

  const saveInvited = async () => {
    if (!rows || reading || readOnlyRef.current || saveInFlight.current || categorySaving) return;
    const currentPending = getPendingInvitedContactIndexes(rows, choices, confirmedRef.current);
    if (!currentPending.length) return;
    if (invalidSelection) return;
    if (
      !categoriesAvailable &&
      currentPending.some((index) => !!categoryIds[index] && !requests.current.has(index))
    ) {
      setError("הקטגוריות עדיין לא נטענו. רעננו אותן לפני שמירת המוזמנים.");
      return;
    }
    if (missingCategory !== undefined) {
      resetReview();
      setReviewPage(Math.floor(missingCategory / REVIEW_PAGE_SIZE));
      requestAnimationFrame(() =>
        pane.current
          ?.querySelector<HTMLSelectElement>(`[data-contact-category="${missingCategory}"]`)
          ?.focus(),
      );
      setError(
        `הקטגוריה של ${rows[missingCategory].fullName} אינה זמינה. בחרו קטגוריה אחרת או ״ללא קטגוריה״.`,
      );
      return;
    }
    saveInFlight.current = true;
    const startingScope = scopeId;
    setSaving(true);
    setError("");
    setBulkMessage("");
    let confirmedThisAttempt = 0;
    let refreshNeeded = false;
    const active = () =>
      mounted.current && scopeRef.current === startingScope && !readOnlyRef.current;
    try {
      for (let offset = 0; offset < currentPending.length; offset += CONTACT_BATCH_SIZE) {
        if (!active()) break;
        const indexes = currentPending.slice(offset, offset + CONTACT_BATCH_SIZE);
        const batch: ContactRequest[] = [];
        for (const index of indexes) {
          const row = rows[index];
          let request = requests.current.get(index);
          if (!request) {
            try {
              const guest = buildInvitedContactDraft(
                row,
                phones[index] ?? row.selectedPhone,
                Number(groupSizes[index] ?? "1"),
                categories.find((category) => category.id === categoryIds[index])?.name ?? null,
                sides[index] ?? "משותף",
              );
              request = {
                _event_id: startingScope,
                _request_id: newContactImportRequestId(),
                _full_name: guest.full_name,
                _group_size: guest.group_size,
                _phone: guest.phone,
                _group_category: guest.group_category ?? undefined,
                _side: guest.side,
              };
            } catch (cause) {
              setError(
                cause instanceof Error && cause.message.includes("מזהה מאובטח")
                  ? cause.message
                  : `בדקו את המספר ואת גודל הקבוצה של ${row.fullName}. יתר הבחירות נשארו בטיוטה.`,
              );
              return;
            }
          }
          if (
            !frozenContactCategoryIsCurrent(
              categoryIds[index],
              request._group_category,
              categoriesAvailable,
              categories,
            )
          ) {
            setError(
              `הקטגוריה של ${row.fullName} שונתה או נמחקה. בדקו את רשימת המוזמנים לפני ניסיון נוסף.`,
            );
            return;
          }
          batch.push(request);
        }

        // Freeze just this batch. Later groups stay editable if a request fails.
        const firstAttempts = indexes.filter((index) => !requests.current.has(index));
        // Only safe before dispatch or after a confirmed rollback. A prior
        // request whose response was lost must keep its exact retry payload.
        const releaseFirstAttempts = () => {
          firstAttempts.forEach((index) => requests.current.delete(index));
          setAttempted([...requests.current.keys()]);
        };
        indexes.forEach((index, i) => requests.current.set(index, batch[i]));
        setAttempted(
          [...requests.current.keys()].filter((index) => !confirmedRef.current.has(index)),
        );
        if (draftEnabled) {
          try {
            await persistDraft();
          } catch {
            if (active()) {
              releaseFirstAttempts();
              setError("מזהי הייבוא לא נשמרו במכשיר. הקבוצות הממתינות לא נשלחו לשרת. נסו שוב.");
            }
            return;
          }
        }
        if (!active()) return;
        const payload = batch.map((request, i) =>
          contactImportPayload(request, rows[indexes[i]].givenName),
        );
        // A timeout leaves this batch unverified. Keep its request IDs for the
        // user's next save, and don't send the remaining batches automatically.
        const { data, error: rpcError } = await withRequestDeadline((signal) =>
          supabase
            .rpc("import_workspace_contacts", {
              _event_id: startingScope,
              _contacts: payload,
            })
            .abortSignal(signal),
        );
        if (!active()) return;
        if (rpcError?.code === "42501") {
          setError("אין הרשאה לשמירת מוזמנים באירוע הזה. בדקו את ההרשאות ורעננו את הרשימה.");
          return;
        }
        if (rpcError?.code === "PT409") {
          if (rpcError.message === "IMPORT_CATEGORY_CHANGED") {
            releaseFirstAttempts();
            setBulkCategoryId("");
            let message =
              "קטגוריה שונתה או נמחקה. בדקו את השיוך לפני שמירה חוזרת. אפשר גם לבחור ״ללא קטגוריה״.";
            if (draftEnabled && firstAttempts.length) {
              try {
                await persistDraft();
              } catch {
                message += " השינוי בטיוטה לא נשמר במכשיר.";
              }
            }
            if (!active()) return;
            setError(message);
            // A slow category read must not hold the import form in saving mode.
            void reloadCategories().catch(() => undefined);
            return;
          }
          setError("פרטי הייבוא או הקטגוריה השתנו. בדקו את רשימת המוזמנים לפני ייבוא נוסף.");
          return;
        }
        const outcomes = rpcError ? null : verifiedContactOutcomes(data, indexes.length);
        if (!outcomes) throw new Error("Unverified contact import");
        refreshNeeded = true;

        const confirmed: (ImportedContact & { index: number })[] = [];
        const omitted = new Map<number, Pick<ContactPreview, "status" | "matchedPhone">>();
        outcomes.forEach(({ outcome, guestId }, i) => {
          const index = indexes[i];
          confirmedRef.current.add(index);
          requests.current.delete(index);
          if (guestId !== null) confirmed.push({ index, guestId, phone: batch[i]._phone ?? "" });
          else
            omitted.set(index, {
              status: outcome === "duplicate" ? "existing_guest" : "import_unavailable",
              matchedPhone: batch[i]._phone ?? undefined,
            });
        });
        confirmedThisAttempt += confirmed.length;
        setAttempted([...requests.current.keys()]);
        replaceReceipts([...currentReceipts.current, ...confirmed]);
        if (outcomes.some((row) => row.outcome === "replayed")) setReplayed(true);
        if (omitted.size) {
          setRows(
            (previous) =>
              previous?.map((row, index) => {
                // On draft restore a different number may have matched first.
                // Skipped requests provide no guest ID. Resolve the submitted phone after refresh.
                const skipped = omitted.get(index);
                return skipped
                  ? { ...row, ...skipped, existingGuestId: undefined, additionalMatches: undefined }
                  : row;
              }) ?? null,
          );
          setNotImported((previous) => previous + omitted.size);
        }
        if (draftEnabled) {
          try {
            await persistDraft();
          } catch {
            if (active())
              setError(
                "הייבוא אומת בשרת אך הטיוטה במכשיר לא עודכנה. בדקו את הרשימה לפני ייבוא נוסף.",
              );
            return;
          }
        }
      }
    } catch {
      if (active())
        setError(
          `שמירת ${confirmedThisAttempt} קבוצות אומתה בסבב הזה. לחצו שוב על שמירה כדי לבדוק את הקבוצות שנותרו עם אותם מזהי בקשה. שמירה קודמת לא תדרוס תיקונים.`,
        );
    } finally {
      try {
        // useGuests owns the read error. Never replay a confirmed import to refresh the list.
        if (refreshNeeded && mounted.current && scopeRef.current === startingScope)
          await reloadGuests();
      } finally {
        saveInFlight.current = false;
        if (mounted.current) setSaving(false);
      }
    }
  };

  const discard = async () => {
    if (saving) return;
    // Only applied changes can be flushed to an opted-in device draft.
    const warning = draftEnabled ? unappliedWarning : exitWarning;
    if (warning && !window.confirm(warning + "\nלסגור בכל זאת?")) return;
    if (draftEnabled) {
      try {
        await persistDraft();
        if (mounted.current) onClose();
      } catch (cause) {
        if (!mounted.current) return;
        if (cause instanceof ContactDraftConflict) {
          if (
            window.confirm(
              DRAFT_CONFLICT_MESSAGE + "\nבחירות מקומיות שלא נשמרו יאבדו. לסגור בכל זאת?",
            )
          )
            onClose();
        } else setError("הטיוטה לא נשמרה במכשיר. נסו שוב או מחקו אותה במפורש.");
      }
      return;
    }
    onClose();
  };

  const fileInput = (replace: boolean) => (
    <input
      type="file"
      multiple
      aria-label={replace ? "החלפת הטיוטה בקבצים אחרים" : "בחירת קובצי אנשי קשר"}
      accept=".xlsx,.csv,.vcf,.vcard,text/csv,text/vcard,text/x-vcard,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      disabled={saving || reading || readOnly}
      className="sr-only"
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        void readFiles(files, replace);
      }}
    />
  );

  const deferredCount = summary.skipped + summary.maybe;
  const revisitButton = rows && !summary.undecided && deferredCount > 0 && !readOnly && (
    <button
      type="button"
      disabled={saving || reading}
      className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-border bg-card px-3 text-sm font-medium text-primary-deep disabled:opacity-50"
      onClick={() => {
        const indexes = rows.flatMap((_, i) =>
          !locked.has(i) && (choices[i] === "maybe" || choices[i] === "skip") ? [i] : [],
        );
        if (!indexes.length) return;
        resetSwipe();
        setActiveStep("choose");
        setRevisit({ indexes, position: 0 });
        requestAnimationFrame(() => deck.current?.focus());
      }}
    >
      <RotateCcw size={15} aria-hidden="true" />
      חזרה לכרטיסים הממתינים ({deferredCount})
    </button>
  );

  const undoButton = (
    <button
      type="button"
      onClick={undo}
      aria-describedby={step === "review" && undoIncludesEarlier ? undoWarningId : undefined}
      disabled={saving || reading || readOnly || !lastChoice}
      className="inline-flex min-h-10 items-center gap-1 rounded-xl border border-border px-3 text-sm disabled:opacity-50"
    >
      <RotateCcw size={15} aria-hidden="true" />{" "}
      {markedTogether ? "ביטול סימון מרוכז" : "בטל בחירה אחרונה"}
    </button>
  );

  if (preparing && keepCampaignOpen)
    return (
      <ContactDialogFrame>
        <div className="max-h-[94dvh] w-full max-w-2xl overflow-y-auto overscroll-contain rounded-t-2xl border border-border bg-card p-3 shadow-xl sm:rounded-2xl sm:p-5">
          <h2
            tabIndex={-1}
            ref={campaignTitle}
            className="mb-3 text-sm font-semibold text-primary-deep"
          >
            מהייבוא הנוכחי · {preparing.length === 1 ? "קבוצה אחת" : `${preparing.length} קבוצות`}
            {selectedExisting.size > 0 && ` · מתוכן ${selectedExisting.size} שכבר היו באירוע`}
          </h2>
          <Suspense
            fallback={
              <>
                {exitGuard}
                <p role="status">טוענים את טיוטת ההודעה…</p>
              </>
            }
          >
            <ImportedContactCampaign
              onRetrySubscription={onRetrySubscription}
              leaveGuard={leaveGuard}
              importWarning={exitWarning || null}
              eventId={scopeId}
              imported={preparing}
              greetingHints={greetingHints}
              weddingDate={weddingDate}
              onClose={() => {
                setPreparing(null);
                requestAnimationFrame(() => campaignTrigger.current?.focus());
              }}
            />
          </Suspense>
        </div>
      </ContactDialogFrame>
    );

  return (
    <ContactDialogFrame onEscape={() => void discard()} onSecondaryTouch={resetSwipe}>
      {exitGuard}
      <Tabs
        dir="rtl"
        ref={pane}
        value={step}
        onValueChange={setStep}
        className="max-h-[94dvh] w-full max-w-2xl overflow-y-auto overscroll-contain rounded-t-2xl border border-border bg-card p-4 shadow-xl sm:rounded-2xl sm:p-5"
      >
        <header className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-xl text-foreground">ייבוא אנשי קשר להזמנה</h2>
            {step === "import" && (
              <p className="mt-1 text-sm text-muted-foreground">
                הבחירה נעשית במכשיר. רק מוזמנים שתבחרו לשמור יתווספו לאירוע. לא יישלחו הודעות.
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => void discard()}
            disabled={saving}
            aria-label={draftEnabled ? "סגור ושמור טיוטה במכשיר" : "סגור וזרוק בחירות שלא נשמרו"}
            className="rounded-full p-2 hover:bg-secondary disabled:opacity-50"
          >
            <X size={18} />
          </button>
        </header>
        <TabsList
          aria-label="שלבי בחירת מוזמנים"
          className="grid h-auto w-full grid-cols-[auto_1fr_auto]"
        >
          <TabsTrigger
            className="min-h-10 px-2 text-xs sm:text-sm"
            value="import"
            disabled={saving || reading}
          >
            ייבוא
          </TabsTrigger>
          <TabsTrigger
            className="min-h-10 whitespace-normal px-1 text-xs sm:text-sm"
            value="choose"
            disabled={!rows?.length || saving || reading}
          >
            בוחרים את המוזמנים
          </TabsTrigger>
          <TabsTrigger
            className="min-h-10 px-2 text-xs sm:text-sm"
            value="review"
            disabled={!rows?.length || saving || reading}
          >
            סקירה ושמירה
          </TabsTrigger>
        </TabsList>
        {draftStatus === "conflict" && (
          <p role="alert" className="mt-3 rounded-xl bg-secondary p-3 text-sm">
            {DRAFT_CONFLICT_MESSAGE} הבחירות בחלון הזה נשארו זמינות. לשמירה מחדש עברו ללשונית
            הייבוא.
          </p>
        )}
        {draftStatus === "expired" && (
          <p role="alert" className="mt-3 rounded-xl bg-secondary p-3 text-sm">
            תוקף הטיוטה במכשיר פג. כדי לשמור בחירות חדשות, בחרו שוב בשמירת טיוטה בלשונית הייבוא.
          </p>
        )}
        {step !== "import" && draftEnabled && draftStatus === "error" && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            שמירת הטיוטה במכשיר נכשלה. אל תרעננו לפני שמירת המוזמנים.
          </p>
        )}
        {retryAction && (
          <div role="alert" className="mt-3 rounded-xl bg-secondary p-3 text-sm">
            <p>
              {onRetrySubscription
                ? "לא הצלחנו לבדוק את המנוי. בדקו שוב כדי להמשיך בייבוא."
                : retryList
                  ? "רשימת המוזמנים לא התעדכנה. רעננו אותה כדי להמשיך בלי לייבא שוב."
                  : "רשימת הקטגוריות לא התעדכנה. רעננו אותה לפני שמירה עם קטגוריה."}
            </p>
            <button
              type="button"
              ref={retryButton}
              disabled={saving || retrying}
              aria-busy={retrying}
              onClick={() => void retryRead()}
              className="mt-2 inline-flex min-h-11 items-center gap-2 rounded-lg border border-border bg-card px-3 text-sm font-semibold text-primary-deep disabled:opacity-50"
            >
              {retrying && (
                <Loader2 size={16} className="motion-safe:animate-spin" aria-hidden="true" />
              )}
              {onRetrySubscription
                ? "בדיקה חוזרת של המנוי"
                : retryList
                  ? "רענון רשימת המוזמנים"
                  : "רענון קטגוריות"}
            </button>
          </div>
        )}
        {error && (
          <p
            role="alert"
            className="mt-3 rounded-xl bg-destructive/10 p-3 text-sm text-destructive"
          >
            {error}
          </p>
        )}
        <TabsContent value="import" className="mt-4 space-y-3">
          {readSource && (
            <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-x-3 rounded-xl border border-border bg-card px-3 py-1 text-sm shadow-sm">
              <p role="status" className="flex items-center gap-2 py-2">
                <Loader2 size={16} className="motion-safe:animate-spin" aria-hidden="true" />
                {readSource === "picker"
                  ? "ממתינים לבחירת אנשי קשר…"
                  : readSource === "files"
                    ? "קוראים את הקבצים…"
                    : "בודקים את הטיוטה במכשיר…"}
              </p>
              <button
                type="button"
                className="min-h-11 font-medium text-primary-deep underline underline-offset-4"
                onClick={stopWaiting}
              >
                הפסקת המתנה
              </button>
            </div>
          )}
          {picker.state === "checking" ? (
            <p
              role="status"
              className="rounded-xl bg-secondary/50 p-3 text-xs text-muted-foreground"
            >
              בודקים אם אפשר לבחור אנשי קשר מהמכשיר…
            </p>
          ) : picker.state === "failed" ? (
            <div className="rounded-xl bg-secondary/50 px-3 py-2 text-sm">
              <p role="status">
                לא הצלחנו לבדוק אם המכשיר תומך בבחירת אנשי קשר. אפשר גם לבחור קובץ או להקליד פרטים.
              </p>
              <button
                type="button"
                className="min-h-11 font-medium text-primary-deep underline underline-offset-4 disabled:opacity-50"
                disabled={saving || reading || readOnly}
                onClick={() => setPicker(browserContactPicker())}
              >
                בדקו שוב את תמיכת המכשיר
              </button>
            </div>
          ) : picker.state === "ready" ? (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">
                נבקש שם וטלפון רק של אנשי הקשר שתבחרו. תוכלו לעבור עליהם לפני הוספה לרשימת המוזמנים.
              </p>
              {picker.supportsPhotos && (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-5 shrink-0 accent-rose"
                    checked={includePhotos}
                    onChange={(event) => setIncludePhotos(event.target.checked)}
                    disabled={saving || reading || readOnly}
                  />
                  לכלול תמונות בבחירה הזו לתצוגה בלבד
                </label>
              )}
              <button
                type="button"
                onClick={() => void pickContacts()}
                disabled={saving || reading || readOnly}
                className="min-h-12 w-full rounded-xl bg-rose px-4 font-medium text-white hover:bg-rose/90 disabled:opacity-50"
              >
                בחרו אנשי קשר מהמכשיר
              </button>
            </div>
          ) : (
            <p className="rounded-xl bg-secondary/50 px-3 py-2 text-sm">
              {picker.state === "insecure"
                ? "הקישור הזה נפתח ב־HTTP. בחירה ישירה מהטלפון דורשת HTTPS ודפדפן תומך. אפשר להדביק רשימה או לבחור קובץ."
                : picker.state === "embedded"
                  ? "לבחירה ישירה מהמכשיר, פתחו את האתר בלשונית נפרדת בדפדפן תומך."
                  : "בחירת אנשי קשר מהמכשיר דורשת דפדפן תומך. כאן אפשר להדביק רשימה, לבחור קובץ או להקליד פרטים."}
            </p>
          )}
          <details className="rounded-xl border border-border px-3 text-sm">
            <summary className="min-h-11 cursor-pointer py-3 font-medium text-primary-deep">
              הדבקת רשימת אנשי קשר
              {pastedList.trim() && <span className="font-normal"> · ממתינה לבדיקה</span>}
            </summary>
            <div className="space-y-2 pb-3">
              <label htmlFor="contact-paste" className="block font-medium">
                רשימת שמות וטלפונים
              </label>
              <p id="contact-paste-hint" className="text-sm text-muted-foreground">
                הדביקו שם וטלפון בכל שורה, כרטיסי vCard שלמים או טבלה עם שורת כותרות. בטבלה אפשר
                לכלול שם פרטי, שם משפחה וכמה עמודות טלפון. הרשימה תישאר במכשיר עד שתבחרו את מי
                לשמור.
              </p>
              <textarea
                id="contact-paste"
                ref={pasteInput}
                dir="auto"
                rows={4}
                value={pastedList}
                onChange={(event) => {
                  setPastedList(event.target.value);
                  setPasteError("");
                }}
                spellCheck={false}
                autoCorrect="off"
                autoComplete="off"
                placeholder={"דנה לוי 050-000-0000\nיואב כהן 052-000-0000"}
                aria-invalid={!!pasteError}
                aria-describedby={
                  pasteError ? "contact-paste-error contact-paste-hint" : "contact-paste-hint"
                }
                disabled={saving || reading || readOnly}
                className="block w-full resize-y rounded-lg border border-border bg-background p-3 text-base leading-relaxed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-deep"
              />
              {pasteError && (
                <p id="contact-paste-error" role="alert" className="text-sm text-destructive">
                  {pasteError}
                </p>
              )}
              <button
                type="button"
                onClick={addPastedContacts}
                disabled={saving || reading || readOnly || !pastedList.trim()}
                className="min-h-11 w-full rounded-lg bg-rose px-4 py-2 font-medium text-primary-foreground hover:bg-rose/90 disabled:opacity-50"
              >
                הוספת הרשימה לבדיקה
              </button>
            </div>
          </details>
          <label className="flex min-h-24 cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-border p-4 text-center hover:bg-secondary/40 focus-within:ring-2 focus-within:ring-rose">
            <Upload aria-hidden="true" className="mb-2 text-rose" size={20} />
            <span className="text-sm font-medium">
              {rows?.length ? "הוספת קובצי אנשי קשר לטיוטה" : "בחרו קובץ אחד או כמה קובצי אנשי קשר"}
            </span>
            <span className="mt-1 text-xs text-muted-foreground">
              <bdi dir="ltr">VCF, CSV, XLSX</bdi> · עד 5MB לקובץ. ב־VCF תמונות אישיות לא נספרות
              בגודל הקובץ.
            </span>
            {fileInput(false)}
          </label>
          {!!rows?.length && (
            <div className="flex flex-wrap items-center justify-between gap-x-2 text-sm">
              <p className="text-muted-foreground">הבחירות הקיימות יישמרו בטיוטה.</p>
              <label className="inline-flex min-h-11 cursor-pointer items-center rounded-lg px-1 font-medium text-primary-deep underline underline-offset-4 focus-within:ring-2 focus-within:ring-rose">
                החלפת הטיוטה בקבצים אחרים
                {fileInput(true)}
              </label>
            </div>
          )}
          <details className="rounded-xl bg-secondary/40 px-3 text-sm">
            <summary className="cursor-pointer py-3 font-medium text-primary-deep">
              איך שומרים אנשי קשר מהטלפון בקובץ?
            </summary>
            <div className="space-y-2 pb-3 leading-relaxed text-foreground">
              <p>
                <strong>באייפון</strong> פתחו את ״אנשי קשר״ ובחרו ״רשימות״. לחצו לחיצה ממושכת על
                הרשימה הרצויה ובחרו ״ייצוא״. סמנו שם וטלפון ושמרו בקבצים.
              </p>
              <p>
                <strong>באנדרואיד</strong> באפליקציית אנשי הקשר של Google חפשו ״ייצוא לקובץ״ בתפריט
                הניהול ושמרו קובץ VCF.
              </p>
              <p>
                חזרו לכאן ובחרו את הקבצים ששמרתם. תוכלו לעבור על השמות ולהחליט את מי להזמין. הקבצים
                עצמם נשארים במכשיר.
              </p>
            </div>
          </details>
          <p className="text-xs text-muted-foreground">
            ב־Excel שמרו מספרי טלפון כטקסט כדי לשמור על האפס הראשון. נקרא רק הגיליון הראשון, עד
            2,000 שורות.
          </p>
          <div className="grid gap-2 rounded-xl border border-border p-3 sm:col-span-2 sm:grid-cols-[1fr_1fr_auto]">
            <input
              value={manualName}
              onChange={(event) => setManualName(event.target.value)}
              placeholder="שם איש הקשר"
              aria-label="שם איש הקשר להזנה ידנית"
              disabled={saving || reading || readOnly}
              className="min-h-10 rounded-lg border border-border bg-background px-3 text-sm"
            />
            <input
              value={manualPhone}
              onChange={(event) => setManualPhone(event.target.value)}
              placeholder="מספר טלפון"
              aria-label="מספר טלפון להזנה ידנית"
              inputMode="tel"
              dir="ltr"
              disabled={saving || reading || readOnly}
              className="min-h-10 rounded-lg border border-border bg-background px-3 text-sm"
            />
            <button
              type="button"
              onClick={addManualContact}
              disabled={saving || reading || readOnly}
              className="min-h-10 rounded-lg border border-border px-3 text-sm hover:bg-secondary disabled:opacity-50"
            >
              הוסף לבדיקה
            </button>
          </div>
          {lastSource && (
            <p role="status" className="mt-2 break-words text-xs text-muted-foreground">
              מקור אחרון · <bdi>{lastSource}</bdi>
            </p>
          )}
          <section className="mb-4 rounded-xl border border-border bg-secondary/30 p-3 text-sm">
            <p>
              אנשי הקשר מעובדים במכשיר. אם תבחרו לשמור טיוטה, היא תכלול שמות, מספרי טלפון, החלטות
              ושיוכים. בייבוא שנעצר באמצע נשמרים גם מזהי הקבוצות שכבר נוספו ומספרי הטלפון שלהן עד
              להשלמת הייבוא, כדי שתוכלו להכין הודעה לכולן. אפשר למחוק את הטיוטה בכל עת. תמונות וקובץ
              המקור אינם נשמרים.
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              הטיוטה נשמרת בדפדפן הזה בלבד, לחשבון ולאירוע הנוכחיים, עד 30 יום. במכשיר משותף מומלץ
              למחוק אותה לאחר השימוש.
            </p>
            {availableDraft && !draftEnabled && hasUnresolvedAttempt && (
              <p role="status" className="mt-2 text-sm">
                לפני שחזור הטיוטה, חזרו ל״סקירה ושמירה״ ולחצו שוב על שמירה כדי לאמת את הייבוא
                הנוכחי.
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {availableDraft && !draftEnabled && (
                <button
                  type="button"
                  onClick={restoreSavedDraft}
                  disabled={saving || reading || hasUnresolvedAttempt}
                  className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
                >
                  המשך טיוטה שמורה במכשיר
                </button>
              )}
              {!draftEnabled ? (
                <button
                  type="button"
                  onClick={() => void enableDeviceDraft()}
                  disabled={saving || reading || !userId}
                  className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
                >
                  שמור את הטיוטה במכשיר הזה
                </button>
              ) : null}
              {(draftEnabled || availableDraft) && (
                <button
                  type="button"
                  onClick={() => void removeDeviceDraft()}
                  disabled={saving || reading || !userId}
                  className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
                >
                  מחק טיוטה מהמכשיר
                </button>
              )}
              {draftEnabled && (
                <span role="status" className="text-xs text-muted-foreground">
                  {draftStatus === "saved"
                    ? rows?.some(
                        (row, index) =>
                          (row.status === "ready" || requests.current.has(index)) &&
                          !confirmedRef.current.has(index),
                      )
                      ? "הטיוטה שמורה במכשיר"
                      : "אין אנשי קשר ממתינים בטיוטה"
                    : draftStatus === "saving"
                      ? "שומרים טיוטה…"
                      : "שמירת הטיוטה נכשלה"}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => void removeDeviceDraft(true)}
              disabled={saving || reading || !userId}
              className="mt-2 text-xs text-muted-foreground underline disabled:opacity-50"
            >
              מחק את כל טיוטות אנשי הקשר מהמכשיר הזה
            </button>
            {draftStatus === "error" && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                אחסון מקומי אינו זמין או שהתמלא. אפשר להמשיך בחלון הזה, אך רענון ימחק בחירות שלא
                נשמרו.
              </p>
            )}
          </section>
        </TabsContent>

        {rows && (
          <TabsContent value="choose" className="mt-4 space-y-3">
            {latest && (
              <section
                aria-label="תצוגה מקדימה של הייבוא האחרון"
                className="flex flex-wrap items-center justify-between gap-x-3 rounded-xl bg-secondary/50 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1 basis-44" role="status">
                  <p className="font-medium">
                    {latest.count === 1
                      ? "נקלט כעת איש קשר אחד"
                      : `נקלטו כעת ${latest.count} אנשי קשר`}
                    {latest.blocked > 0 && ` · ${latest.blocked} לבדיקה`}
                  </p>
                  <p className="mt-1 truncate text-muted-foreground">
                    <bdi>
                      {latest.names}
                      {latest.count > 2 && "…"}
                    </bdi>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    resetReview();
                    setLatestOnly(true);
                    setStep("review");
                  }}
                  className="inline-flex min-h-11 items-center gap-1 font-semibold text-primary-deep underline underline-offset-4"
                >
                  סקירת הייבוא האחרון <ArrowLeft size={14} aria-hidden="true" />
                </button>
              </section>
            )}
            <div className="space-y-1 text-xs text-muted-foreground">
              {summary.undecided > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    resetReview();
                    setStep("review");
                  }}
                  className="inline-flex min-h-11 items-center gap-1.5 font-semibold text-primary-deep underline underline-offset-4"
                >
                  <ListChecks size={16} aria-hidden="true" />
                  חיפוש ובחירה מרוכזת
                </button>
              )}
              <div className="flex justify-between gap-2">
                <span>
                  {revisit
                    ? "סבב נוסף"
                    : rows.length === 1
                      ? "איש קשר אחד"
                      : `${rows.length} אנשי קשר`}{" "}
                  · {summary.invited} להזמנה
                </span>
                <span>
                  {reviewed} מתוך {cardCount} ·{" "}
                  {formatGuestRate(reviewed, cardCount, Math.round(progress))}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label="התקדמות בבחירת אנשי קשר"
                aria-valuenow={reviewed}
                aria-valuemin={0}
                aria-valuemax={cardCount || 1}
                className="h-2 overflow-hidden rounded-full bg-secondary"
              >
                <div
                  className="h-full rounded-full bg-rose"
                  style={{
                    width: `${progress}%`,
                  }}
                />
              </div>
            </div>
            {summary.eligible > 0 && (
              <div
                ref={deck}
                className="relative rounded-2xl pb-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
                tabIndex={current ? 0 : -1}
                role="group"
                aria-label={
                  current
                    ? `${current.fullName}, ${currentPhone}. ${sharedDestination ? "מספר משותף לכמה אנשי קשר. " : ""}החלקה ימינה להזמנה או שמאלה ללא הזמנה. חצים מאפשרים גם אולי ודילוג`
                    : "הבחירה הסתיימה"
                }
                onKeyDown={(event) => {
                  if (!current || event.target !== event.currentTarget) return;
                  const keyboardChoices: Partial<Record<string, ContactDecision>> = {
                    ArrowRight: "invite",
                    ArrowLeft: "decline",
                    ArrowUp: "maybe",
                    ArrowDown: "skip",
                  };
                  const choice = keyboardChoices[event.key];
                  if (!choice) return;
                  event.preventDefault();
                  // Ignore held keys and a second choice while the previous card exits.
                  if (
                    event.repeat ||
                    !event.currentTarget.querySelector(`[data-card-index="${currentIndex}"]`)
                  )
                    return;
                  choose(currentIndex, choice);
                }}
              >
                {current && (
                  <>
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-6 bottom-0 top-5 rounded-2xl border border-border bg-secondary/60"
                    />
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-3 bottom-1 top-3 rounded-2xl border border-border bg-card"
                    />
                  </>
                )}
                <AnimatePresence mode="wait" initial={false} custom={cardTransition}>
                  {current && (
                    <SwipeCardFrame key={`${lastSource}:${currentIndex}`} choice={cardTransition}>
                      <motion.div
                        animate={{
                          x: reducedMotion ? 0 : dragX,
                          rotate: reducedMotion ? 0 : dragX / 28,
                        }}
                        transition={
                          dragging || reducedMotion
                            ? { duration: 0 }
                            : { type: "spring", stiffness: 390, damping: 32, mass: 0.8 }
                        }
                        data-card-index={currentIndex}
                        onPointerDown={(event) => {
                          if (
                            !event.isPrimary ||
                            (event.target as HTMLElement).closest("button, select, input, label") ||
                            readOnly ||
                            saving ||
                            (event.pointerType === "mouse" && event.button !== 0)
                          )
                            return;
                          swipeStart.current = {
                            x: event.clientX,
                            y: event.clientY,
                            pointerId: event.pointerId,
                          };
                          event.currentTarget.setPointerCapture(event.pointerId);
                          setDragging(true);
                        }}
                        onPointerMove={(event) => {
                          const start = swipeStart.current;
                          if (!start || start.pointerId !== event.pointerId) return;
                          const dx = event.clientX - start.x;
                          const dy = event.clientY - start.y;
                          if (Math.abs(dx) >= 6 && Math.abs(dx) >= Math.abs(dy) * 1.2) {
                            setDragX(Math.max(-160, Math.min(160, dx)));
                          } else if (Math.abs(dy) > Math.abs(dx)) {
                            setDragX(0);
                          }
                        }}
                        onPointerUp={(event) => {
                          const start = swipeStart.current;
                          if (!start || start.pointerId !== event.pointerId) return;
                          resetSwipe();
                          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                            event.currentTarget.releasePointerCapture(event.pointerId);
                          }
                          const choice = classifyContactSwipe(
                            event.clientX - start.x,
                            event.clientY - start.y,
                            event.pointerType,
                          );
                          if (choice) choose(currentIndex, choice);
                        }}
                        onPointerCancel={(event) => {
                          if (swipeStart.current?.pointerId === event.pointerId) resetSwipe();
                        }}
                        onLostPointerCapture={(event) => {
                          if (swipeStart.current?.pointerId === event.pointerId) resetSwipe();
                        }}
                        style={{ touchAction: "pan-y" }}
                        className={`relative z-10 rounded-2xl border p-5 shadow-sm ${
                          dragX >= 40
                            ? "border-success bg-success/10"
                            : dragX <= -40
                              ? "border-destructive bg-destructive/10"
                              : "border-border bg-background"
                        }`}
                      >
                        {Math.abs(dragX) >= 40 && (
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none absolute left-4 top-4 rounded-full px-2 py-1 text-xs font-semibold ${
                              dragX > 0
                                ? "bg-success/15 text-success"
                                : "bg-destructive/15 text-destructive"
                            }`}
                          >
                            {dragX > 0 ? "להזמין" : "לא להזמין"}
                          </span>
                        )}
                        <p className="text-xs text-muted-foreground">
                          {revisit
                            ? `כרטיס ${reviewed + 1} מתוך ${cardCount} · קודם בחרתם ״${DECISION_LABELS[choices[currentIndex]]}״`
                            : `איש קשר ${currentIndex + 1} מתוך ${rows.length}`}
                        </p>
                        <div className="mt-3 flex items-center gap-3">
                          <ContactAvatar photo={current.photo} fullName={current.fullName} />
                          <div className="min-w-0">
                            <h3 className="break-words font-display text-xl">{current.fullName}</h3>
                            {current.normalizedPhones.length === 1 && (
                              <bdi className="text-sm tabular-nums text-muted-foreground" dir="ltr">
                                {current.selectedPhone}
                              </bdi>
                            )}
                          </div>
                        </div>
                        {current.normalizedPhones.length > 1 && (
                          <label className="mt-3 block text-sm">
                            מספר להזמנה
                            <select
                              value={phones[currentIndex] ?? current.selectedPhone ?? ""}
                              onChange={(event) =>
                                changeContactPhone(currentIndex, event.target.value)
                              }
                              disabled={saving || reading || readOnly}
                              className="mt-1 min-h-10 w-full rounded-xl border border-border bg-card px-3"
                              dir="ltr"
                            >
                              {current.normalizedPhones.map((phone) =>
                                phoneOption(phone, current.preferredPhone),
                              )}
                            </select>
                          </label>
                        )}
                        {sharedDestination && (
                          <p className="mt-3 rounded-xl bg-secondary p-3 text-sm" role="status">
                            המספר הזה הופיע אצל כמה אנשי קשר. בדקו למי מיועדת ההזמנה לפני הבחירה.
                            {canCompareCurrent && (
                              <button
                                type="button"
                                className="block min-h-11 font-semibold text-primary-deep underline underline-offset-4"
                                onClick={() => {
                                  resetReview();
                                  setReviewSearch(currentPhone);
                                  setStep("review");
                                }}
                              >
                                השוואת אנשי הקשר עם המספר הזה
                              </button>
                            )}
                          </p>
                        )}
                        <div className="mt-4 grid gap-2 sm:grid-cols-2">
                          <label className="text-sm">
                            כמות מוזמנים בקבוצה
                            <input
                              type="number"
                              min={1}
                              step={1}
                              value={groupSizes[currentIndex] ?? "1"}
                              onChange={(event) =>
                                setGroupSizes((previous) => ({
                                  ...previous,
                                  [currentIndex]: event.target.value,
                                }))
                              }
                              disabled={saving || readOnly}
                              className="mt-1 min-h-10 w-full rounded-xl border border-border bg-card px-3"
                            />
                          </label>
                          <label className="text-sm">
                            קטגוריה מותאמת
                            <select
                              value={categoryIds[currentIndex] ?? ""}
                              onChange={(event) =>
                                setCategoryIds((previous) => ({
                                  ...previous,
                                  [currentIndex]: event.target.value,
                                }))
                              }
                              disabled={saving || readOnly}
                              className="mt-1 min-h-10 w-full rounded-xl border border-border bg-card px-3"
                            >
                              {categoryOptions(categoryIds[currentIndex])}
                            </select>
                          </label>
                          <label className="text-sm">
                            צד באירוע
                            <select
                              value={sides[currentIndex] ?? "משותף"}
                              onChange={(event) =>
                                setSides((previous) => ({
                                  ...previous,
                                  [currentIndex]: event.target.value as GuestSide,
                                }))
                              }
                              disabled={saving || readOnly}
                              className="mt-1 min-h-10 w-full rounded-xl border border-border bg-card px-3"
                            >
                              {SIDES.map((side) => (
                                <option key={side} value={side}>
                                  {side}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        <div className="mt-5 grid grid-cols-2 gap-2">
                          <button
                            type="button"
                            onClick={() => choose(currentIndex, "invite")}
                            disabled={readOnly || saving}
                            className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl bg-rose px-3 text-sm font-medium text-white disabled:opacity-50"
                          >
                            <Check size={16} /> להזמין
                          </button>
                          <button
                            type="button"
                            onClick={() => choose(currentIndex, "decline")}
                            disabled={readOnly || saving}
                            className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-xl border border-border px-3 text-sm disabled:opacity-50"
                          >
                            <ArrowLeft size={16} /> לא להזמין
                          </button>
                          <button
                            type="button"
                            onClick={() => choose(currentIndex, "maybe")}
                            disabled={readOnly || saving}
                            className="min-h-11 rounded-xl border border-border px-3 text-sm disabled:opacity-50"
                          >
                            אולי
                          </button>
                          <button
                            type="button"
                            onClick={() => choose(currentIndex, "skip")}
                            disabled={readOnly || saving}
                            className="min-h-11 rounded-xl border border-border px-3 text-sm disabled:opacity-50"
                          >
                            דלג לעת עתה
                          </button>
                        </div>
                        <p className="mt-2 text-center text-xs text-muted-foreground">
                          החליקו ימינה להזמנה או שמאלה לדחייה. אפשר לבחור גם במקשי החצים.
                        </p>
                      </motion.div>
                    </SwipeCardFrame>
                  )}
                </AnimatePresence>
              </div>
            )}
            {!current && (
              <p
                className="rounded-xl border border-border bg-secondary/50 p-3 text-sm"
                role="status"
              >
                {deferredCount > 0
                  ? "אפשר לחזור למי שסימנתם ״אולי״ או דילגתם עליהם. הם יישארו מחוץ להזמנה עד שתבחרו להזמין אותם."
                  : summary.eligible
                    ? "סיימתם לבחור. בסקירה אפשר לשנות החלטות ולבדוק שמות לפני השמירה."
                    : "אין אנשי קשר זמינים לבחירה. בסקירה תוכלו לראות מה דורש בדיקה."}
              </p>
            )}
            {!current && revisitButton}
            {summary.blocked > 0 && (
              <p className="text-xs text-muted-foreground">
                {summary.blocked === 1
                  ? "איש קשר אחד דורש בדיקה בלשונית הסקירה."
                  : `${summary.blocked} אנשי קשר דורשים בדיקה בלשונית הסקירה.`}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              {undoButton}
              <button
                type="button"
                onClick={() => setStep("review")}
                className="min-h-11 rounded-xl bg-rose px-3 text-sm font-medium text-white hover:bg-rose/90"
              >
                לסקירה ושמירה
              </button>
            </div>
            <details className="rounded-xl border border-border bg-background p-3 text-sm">
              <summary className="cursor-pointer font-medium">
                קטגוריות שמורות באירוע ({categories.length})
              </summary>
              <p className="mt-2 text-xs text-muted-foreground">
                הקטגוריות נשמרות לאירוע וניתן לשייך אותן לקבוצות מוזמנים. צד נשאר שדה נפרד.
              </p>
              {!categoriesAvailable && (
                <p role="alert" className="mt-2 text-destructive">
                  הקטגוריות עדיין לא נטענו. אי אפשר לשמור שיוך עד לטעינה מוצלחת.
                </p>
              )}
              {canManageCategories && (
                <div className="mt-3 flex flex-wrap gap-2">
                  <input
                    value={newCategoryName}
                    onChange={(event) => setNewCategoryName(event.target.value)}
                    maxLength={60}
                    disabled={saving || readOnly || categorySaving || !categoriesAvailable}
                    placeholder="שם קטגוריה חדשה"
                    aria-label="שם קטגוריה חדשה"
                    className="min-h-10 min-w-36 flex-1 rounded-lg border border-border bg-card px-3"
                  />
                  <input
                    type="color"
                    value={newCategoryColor}
                    onChange={(event) => setNewCategoryColor(event.target.value)}
                    disabled={saving || readOnly || categorySaving || !categoriesAvailable}
                    aria-label="צבע קטגוריה חדשה"
                    className="h-10 w-12 rounded-lg border border-border bg-card p-1"
                  />
                  <button
                    type="button"
                    onClick={() => void createCategory()}
                    disabled={
                      saving ||
                      readOnly ||
                      categorySaving ||
                      !categoriesAvailable ||
                      !newCategoryName.trim()
                    }
                    className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
                  >
                    {categorySaving ? "שומרים…" : "צור קטגוריה"}
                  </button>
                </div>
              )}
              {categories.length > 0 && (
                <ul className="mt-3 flex flex-wrap gap-2">
                  {categories.map((category) => (
                    <li
                      key={category.id}
                      className="inline-flex items-center gap-2 rounded-full border border-border px-3 py-1"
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
              )}
            </details>
          </TabsContent>
        )}
        {rows && (
          <TabsContent value="review" className="mt-4 space-y-4">
            {latest && (
              <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-xl bg-secondary/50 px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  className="size-5 shrink-0 accent-rose"
                  aria-label="רק הייבוא האחרון"
                  checked={latestOnly}
                  onChange={(event) => {
                    setLatestOnly(event.target.checked);
                    setReviewPage(0);
                  }}
                />
                <span className="min-w-0">
                  <span className="block font-medium">רק הייבוא האחרון ({latest.count})</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    <bdi>{lastSource}</bdi> · {latest.blocked} לבדיקה
                  </span>
                </span>
              </label>
            )}
            <div className="flex flex-wrap gap-2 text-xs">
              {latestOnly && <h3 className="w-full font-semibold">סיכום כל הטיוטה</h3>}
              <span className="rounded-full bg-secondary px-3 py-1">{rows.length} בייבוא</span>
              <span className="rounded-full bg-secondary px-3 py-1">
                {summary.invited} קבוצות להזמנה
              </span>
              <span className="rounded-full bg-secondary px-3 py-1">
                {summary.declined} לא מוזמנים
              </span>
              <span className="rounded-full bg-secondary px-3 py-1">{summary.maybe} אולי</span>
              <span className="rounded-full bg-secondary px-3 py-1">{summary.skipped} דולגו</span>
              <span className="rounded-full bg-secondary px-3 py-1">{summary.blocked} לבדיקה</span>
              <span className="rounded-full bg-secondary px-3 py-1">{summary.saved} נשמרו</span>
              <span className="rounded-full bg-secondary px-3 py-1">
                {summary.undecided} טרם נבדקו
              </span>
            </div>
            {!filtered && revisitButton}
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2 text-sm">
                <input
                  type="search"
                  aria-label="חיפוש אנשי קשר לפי שם או טלפון"
                  dir={phoneQuery ? "ltr" : "rtl"}
                  placeholder="חיפוש לפי שם או טלפון"
                  autoComplete="off"
                  value={reviewSearch}
                  onChange={(event) => {
                    setReviewSearch(event.target.value);
                    setReviewPage(0);
                  }}
                  className="min-h-11 min-w-0 flex-1 basis-40 rounded-xl border border-input bg-background px-3"
                />
                <select
                  aria-label="סינון לפי החלטה"
                  value={reviewFilter}
                  onChange={(event) => {
                    setReviewFilter(event.target.value as ContactReviewFilter);
                    setReviewPage(0);
                  }}
                  className="min-h-11 rounded-xl border border-input bg-background px-2"
                >
                  <option value="all">כל אנשי הקשר</option>
                  <option value="undecided">טרם נבדקו</option>
                  <option value="invite">להזמנה</option>
                  <option value="decline">לא להזמין</option>
                  <option value="maybe">אולי</option>
                  <option value="skip">דולגו</option>
                  <option value="blocked">לבדיקה</option>
                </select>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs">
                <p role="status" className="text-muted-foreground">
                  {filtered &&
                    `${latestOnly ? "בתצוגה זו" : "נמצאו"} ${review.matches.length} מתוך ${rows.length}. `}
                  {correctedIndex !== null &&
                    !choices[correctedIndex] &&
                    "הפרטים עודכנו בטיוטה. איש הקשר ממתין לבחירה. "}
                  {!undoIncludesEarlier && markedTogether === 1 && "איש קשר אחד סומן בטיוטה."}
                  {!undoIncludesEarlier &&
                    markedTogether > 1 &&
                    `${markedTogether} סומנו יחד בטיוטה.`}
                </p>
                {filtered && (
                  <button
                    type="button"
                    onClick={resetReview}
                    className="min-h-11 font-semibold underline underline-offset-4"
                  >
                    ניקוי חיפוש וסינון
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <button
                  type="button"
                  disabled={!review.eligible.length || saving || reading || readOnly}
                  onClick={inviteMatches}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-primary-deep px-3 font-medium text-white hover:brightness-95 disabled:cursor-not-allowed disabled:bg-secondary disabled:text-muted-foreground"
                >
                  <ListChecks size={16} aria-hidden="true" />
                  סימון להזמנה ({review.eligible.length})
                </button>
                {undoButton}
              </div>
              {undoIncludesEarlier && (
                <p id={undoWarningId} className="text-xs font-medium">
                  הביטול ישפיע על בחירות מייבוא קודם.
                </p>
              )}
              <p className="text-xs leading-relaxed text-muted-foreground">
                הסימון כולל את כל עמודי התוצאות. ייבחרו רק אנשי קשר שטרם נבדקו עם מספר יחיד שאינו
                משותף. רק שמירה תוסיף אותם לאירוע. לא יישלחו הודעות.
              </p>
              {canPrepare && (existingOptions.size > 0 || selectedExisting.size > 0) && (
                <section
                  aria-label="קבוצות קיימות לטיוטת אישורי הגעה"
                  className="space-y-2 rounded-xl border border-border p-3 text-sm"
                >
                  <h3 className="font-semibold">קבוצות שכבר נמצאות באירוע</h3>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    אפשר לצרף לטיוטת ההודעה קבוצות שזוהו לפי מספר טלפון ייחודי. כשיש כמה מספרים
                    בכרטיס, סמנו בנפרד כל קבוצה שתרצו לצרף. הבחירה זמנית עד שמירת הקמפיין.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {existingMatches.size > 0 && (
                      <button
                        type="button"
                        disabled={
                          saving ||
                          reading ||
                          staleExisting ||
                          [...existingMatches.keys()].every((id) => selectedExisting.has(id))
                        }
                        onClick={() => toggleExisting(existingMatches.values(), true)}
                        className="min-h-11 rounded-xl border border-border bg-card px-3 font-medium text-primary-deep disabled:opacity-50"
                      >
                        {filtered ? "בחירת הקבוצות הקיימות בתוצאות" : "בחירת כל הקבוצות הקיימות"} (
                        {existingMatches.size})
                      </button>
                    )}
                    {selectedExisting.size > 0 && (
                      <button
                        type="button"
                        disabled={saving || reading}
                        onClick={() => setSelectedExisting(new Map())}
                        className="min-h-11 px-2 underline"
                      >
                        ניקוי כל הבחירה בקבוצות קיימות
                      </button>
                    )}
                  </div>
                  <p role="status" className="text-xs text-muted-foreground">
                    נבחרו {selectedExisting.size} קבוצות קיימות לטיוטה בכל העמודים.
                  </p>
                  {staleExisting && (
                    <p role="alert" className="text-destructive">
                      שיוך של מספר טלפון השתנה. נקו את הבחירה ובדקו את הקבוצות מחדש.
                    </p>
                  )}
                </section>
              )}
            </div>
            <div
              key={`${reviewStart}:${reviewWindow.page}:${reviewFilter}:${reviewSearch}`}
              className="max-h-80 space-y-2 overflow-y-auto rounded-xl border border-border p-2 text-sm"
              aria-label="סקירת החלטות אנשי קשר"
            >
              {!review.matches.length && (
                <p className="p-4 text-center text-muted-foreground">
                  אין אנשי קשר שמתאימים לחיפוש ולסינון.
                </p>
              )}
              {review.matches.slice(reviewWindow.start, reviewWindow.end).map((index) => {
                const row = rows[index];
                const optionsByPhone = existingOptions.get(index);
                const isSaved = saved.has(index);
                const isAttempted = uncertain.has(index);
                const blocked = row.status !== "ready";
                const separation = separations.get(index);
                const replacementLabel = separation
                  ? "להחליף את איש הקשר שסומן"
                  : "לבחור באיש הקשר הזה";
                const displayedPhone =
                  duplicateOptions.get(index)?.phone ||
                  (blocked && row.matchedPhone) ||
                  phones[index] ||
                  row.selectedPhone;
                const matchingPhones =
                  blocked &&
                  (row.status === "existing_guest" || row.existingGuestId) &&
                  displayedPhone
                    ? [displayedPhone, ...(row.additionalMatches ?? []).map((match) => match.phone)]
                    : [];
                const shared = !!displayedPhone && sharedPhones.has(displayedPhone);
                const undecided = !choices[index] && !isAttempted;
                const mismatchId = review.phoneMismatches.has(index)
                  ? `contact-phone-mismatch-${index}`
                  : undefined;
                return (
                  <div key={`${index}-${row.fullName}`} className="rounded-lg bg-secondary/50 p-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="break-words font-medium">{row.fullName || "ללא שם"}</p>
                        {mismatchId && (
                          <p id={mismatchId} className="text-xs font-medium text-primary-deep">
                            החיפוש תואם למספר אחר בכרטיס. בדקו את המספר להזמנה לפני הבחירה.
                          </p>
                        )}
                        {!blocked &&
                          !isSaved &&
                          (shared || (undecided && row.normalizedPhones.length > 1)) && (
                            <p className="text-xs text-muted-foreground">
                              {shared ? "מספר משותף" : "כמה מספרים"}
                              {undecided ? " · נדרשת בחירה ידנית" : " · בדקו למי מיועדת ההזמנה"}
                            </p>
                          )}
                        {!blocked && row.normalizedPhones.length > 1 ? (
                          <label className="mt-2 block text-xs">
                            מספר להזמנה
                            <select
                              aria-label={`מספר להזמנה עבור ${row.fullName}`}
                              aria-describedby={mismatchId}
                              value={phones[index] ?? row.selectedPhone ?? ""}
                              onChange={(event) => changeContactPhone(index, event.target.value)}
                              disabled={saving || reading || readOnly || isSaved || isAttempted}
                              dir="ltr"
                              className="mt-1 block min-h-11 max-w-full rounded-lg border border-border bg-card px-2 text-sm"
                            >
                              <option value="" disabled>
                                בחרו מספר
                              </option>
                              {row.normalizedPhones.map((phone) =>
                                phoneOption(
                                  phone,
                                  row.preferredPhone,
                                  !!mismatchId && !!phoneQuery?.("", [phone]),
                                ),
                              )}
                            </select>
                          </label>
                        ) : (
                          displayedPhone &&
                          !matchingPhones.length && (
                            <bdi dir="ltr" className="text-xs tabular-nums text-muted-foreground">
                              {displayedPhone}
                            </bdi>
                          )
                        )}
                      </div>
                      {row.status === "ready" && !isSaved ? (
                        <select
                          aria-label={`החלטה עבור ${row.fullName}`}
                          aria-describedby={mismatchId}
                          data-contact-decision={index}
                          value={choices[index] ?? ""}
                          onChange={(event) =>
                            choose(index, event.target.value as ContactDecision | "")
                          }
                          disabled={saving || readOnly || isAttempted}
                          className="min-h-9 rounded-lg border border-border bg-card px-2 text-xs disabled:opacity-50"
                        >
                          <option value="">טרם נבחר</option>
                          {(Object.entries(DECISION_LABELS) as [ContactDecision, string][]).map(
                            ([value, label]) => (
                              <option key={value} value={value}>
                                {label}
                              </option>
                            ),
                          )}
                        </select>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {isSaved
                            ? "מוזמן נשמר"
                            : STATUS_LABEL[row.existingGuestId ? "existing_guest" : row.status]}
                        </span>
                      )}
                    </div>
                    {matchingPhones.map((phone, position) => {
                      const existing = existingByPhone.get(phone);
                      const option = optionsByPhone?.get(phone);
                      const phoneId = `contact-match-${index}-${position}`;
                      return (
                        <div key={phone} className="mt-1 border-t border-border pt-1">
                          <bdi
                            id={phoneId}
                            dir="ltr"
                            className="text-xs tabular-nums text-muted-foreground"
                          >
                            {phone}
                          </bdi>
                          {existing && (
                            <p className="break-words text-xs text-muted-foreground">
                              המספר משויך לקבוצה {existing.full_name} ·{" "}
                              {existing.group_category || "ללא קטגוריה"}
                            </p>
                          )}
                          {existing === null && (
                            <p className="text-xs text-muted-foreground">
                              המספר משויך לכמה קבוצות באירוע.
                            </p>
                          )}
                          {option && existing && (
                            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
                              <input
                                type="checkbox"
                                aria-label={`צירוף לטיוטה · ${existing.full_name}`}
                                aria-describedby={phoneId}
                                checked={selectedExisting.has(option.guestId)}
                                disabled={saving || reading || staleExisting}
                                onChange={(event) => toggleExisting([option], event.target.checked)}
                                className="size-4 shrink-0 accent-primary"
                              />
                              לצרף את הקבוצה לטיוטת ההודעה
                            </label>
                          )}
                        </div>
                      );
                    })}
                    {duplicateOptions.has(index) && !readOnly && (
                      <button
                        type="button"
                        disabled={saving || reading}
                        aria-label={`${replacementLabel} · ${row.fullName}`}
                        onClick={() => replaceDuplicate(index)}
                        className="mt-1 min-h-11 rounded-lg border border-border bg-card px-3 text-xs font-semibold text-primary-deep disabled:opacity-50"
                      >
                        {replacementLabel}
                      </button>
                    )}
                    {separation && !readOnly && (
                      <SeparateContact
                        key={`${separation.previous}:${separation.keep}`}
                        name={row.fullName}
                        first={rows[separation.previous].fullName}
                        keep={separation.keep}
                        alternatives={separation.alternatives}
                        disabled={saving || reading}
                        onSeparate={(number) => separateDuplicate(index, number)}
                      />
                    )}
                    {canCorrectContact(row) && !isSaved && !isAttempted && !readOnly && (
                      <ContactCorrectionForm
                        row={row}
                        correction={corrections[index]}
                        onEdit={(patch) => editCorrection(index, row, patch)}
                        disabled={saving || reading}
                        onApply={(name, phone) => correctRow(index, name, phone)}
                      />
                    )}
                    {row.status === "ready" && choices[index] === "invite" && (
                      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
                        <label className="min-w-0 text-xs">
                          כמות בקבוצה
                          <input
                            type="number"
                            min={1}
                            step={1}
                            value={groupSizes[index] ?? "1"}
                            onChange={(event) =>
                              setGroupSizes((previous) => ({
                                ...previous,
                                [index]: event.target.value,
                              }))
                            }
                            disabled={saving || readOnly || isSaved || isAttempted}
                            className="mt-1 min-h-9 w-full rounded-lg border border-border bg-card px-2"
                          />
                        </label>
                        <label className="min-w-0 text-xs">
                          קטגוריה
                          <select
                            data-contact-category={index}
                            value={categoryIds[index] ?? ""}
                            onChange={(event) =>
                              setCategoryIds((previous) => ({
                                ...previous,
                                [index]: event.target.value,
                              }))
                            }
                            disabled={saving || readOnly || isSaved || isAttempted}
                            className="mt-1 min-h-9 w-full rounded-lg border border-border bg-card px-2"
                          >
                            {categoryOptions(categoryIds[index])}
                          </select>
                        </label>
                        <label className="col-span-2 min-w-0 text-xs sm:col-span-1">
                          צד באירוע
                          <select
                            value={sides[index] ?? "משותף"}
                            onChange={(event) =>
                              setSides((previous) => ({
                                ...previous,
                                [index]: event.target.value as GuestSide,
                              }))
                            }
                            disabled={saving || readOnly || isSaved || isAttempted}
                            className="mt-1 min-h-9 w-full rounded-lg border border-border bg-card px-2"
                          >
                            {SIDES.map((side) => (
                              <option key={side} value={side}>
                                {side}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {reviewWindow.pages > 1 && (
              <nav
                aria-label="עמודי סקירת אנשי קשר"
                className="flex flex-wrap items-center justify-center gap-2 text-xs"
              >
                <button
                  type="button"
                  onClick={() => setReviewPage(reviewWindow.page - 1)}
                  disabled={reviewWindow.page === 0}
                  className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-40"
                >
                  הקודם
                </button>
                <label className="flex items-center gap-2">
                  עמוד
                  <input
                    key={reviewWindow.page}
                    type="number"
                    min={1}
                    max={reviewWindow.pages}
                    step={1}
                    defaultValue={reviewWindow.page + 1}
                    onBlur={(event) => {
                      const requested = Number(event.currentTarget.value);
                      if (Number.isSafeInteger(requested) && requested >= 1) {
                        const next = Math.min(requested, reviewWindow.pages);
                        setReviewPage(next - 1);
                        event.currentTarget.value = String(next);
                      } else {
                        event.currentTarget.value = String(reviewWindow.page + 1);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                    aria-label="מעבר לעמוד סקירת אנשי קשר"
                    className="min-h-10 w-16 rounded-lg border border-border bg-card px-2 text-center"
                  />
                  מתוך {reviewWindow.pages}
                </label>
                <button
                  type="button"
                  onClick={() => setReviewPage(reviewWindow.page + 1)}
                  disabled={reviewWindow.page === reviewWindow.pages - 1}
                  className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-40"
                >
                  הבא
                </button>
              </nav>
            )}

            <ContactGreetingReview
              onEditingChange={setEditingNames}
              rows={rows}
              indexes={reviewable}
              phones={phones}
              disabled={saving || reading || readOnly}
              onApply={applyGreetings}
            />
            {invitedByCategory.length > 0 && (
              <div
                className="rounded-xl border border-border bg-background p-3 text-sm"
                aria-label="קבוצות הזמנה לפי קטגוריה"
              >
                <h3 className="font-medium">קבוצות הזמנה לפי קטגוריה</h3>
                <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                  {invitedByCategory.map((category) => (
                    <li
                      key={category.categoryId ?? "unassigned"}
                      className="flex flex-wrap justify-between gap-2"
                    >
                      <span>{category.name}</span>
                      <span>
                        {category.count} קבוצות · {category.saved} נשמרו · {category.pending}{" "}
                        ממתינות לשמירה
                        {category.uncertain > 0 && ` · ${category.uncertain} ממתינות לאימות`}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {reviewable.length > 0 && (
              <section
                className="rounded-xl border border-border bg-background p-3 text-sm"
                aria-label="שיוך קטגוריה למספר קבוצות"
              >
                <h3 className="font-medium">שיוך קטגוריה לקבוצות שנבחרו</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  השיוך יחול על כל הקבוצות שסומנו להזמנה וזמינות לעריכה בטיוטה
                  {filtered ? ", גם מחוץ לתוצאות החיפוש והסינון." : "."}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <select
                    value={bulkCategoryId}
                    onChange={(event) => {
                      setBulkCategoryId(event.target.value);
                      setBulkMessage("");
                    }}
                    disabled={saving || readOnly}
                    aria-label="קטגוריה לשיוך קבוצתי"
                    className="min-h-10 min-w-40 flex-1 rounded-lg border border-border bg-card px-3 disabled:opacity-50"
                  >
                    <option value="">בחרו קטגוריה</option>
                    <option value={BULK_UNASSIGNED}>ללא קטגוריה (הסרת שיוך)</option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={bulkAssignCategory}
                    disabled={saving || readOnly || !bulkCategoryId}
                    className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
                  >
                    {reviewable.length === 1
                      ? "החל על קבוצה אחת"
                      : `החל על ${reviewable.length} קבוצות`}
                  </button>
                </div>
                {!bulkCategoryId && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    בחרו קטגוריה כדי לשייך אותה לכל הקבוצות הממתינות, או בחרו ״ללא קטגוריה״ להסרת
                    שיוך.
                  </p>
                )}
                {bulkMessage && (
                  <p role="status" className="mt-2 text-xs text-foreground">
                    {bulkMessage}
                  </p>
                )}
              </section>
            )}
            {filtered && pending.length > 0 && (
              <p className="rounded-xl bg-secondary/50 px-3 py-2 text-sm">
                השמירה כוללת את כל מי שסימנתם להזמנה, גם מחוץ לתוצאות החיפוש והסינון.
                <button
                  type="button"
                  onClick={resetReview}
                  className="ms-2 min-h-11 font-semibold underline underline-offset-4"
                >
                  הצגת הרשימה המלאה
                </button>
              </p>
            )}
            {invalidSelection && (
              <p role="alert" className="text-sm text-destructive">
                המספר שנבחר עבור {invalidSelection.fullName} לא תקין. בחרו מספר אחר לפני השמירה.
              </p>
            )}
            <footer className="flex flex-wrap items-center justify-end gap-2">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void discard()}
                  disabled={saving}
                  className="min-h-10 rounded-xl border border-border px-4 text-sm disabled:opacity-50"
                >
                  {draftEnabled ? "סגור ושמור טיוטה" : "סגור והשלך טיוטה"}
                </button>
                {(pending.length > 0 || saving) && (
                  <button
                    type="button"
                    onClick={() => void saveInvited()}
                    disabled={
                      !!invalidSelection ||
                      saving ||
                      reading ||
                      readOnly ||
                      categorySaving ||
                      (!categoriesAvailable &&
                        pending.some(
                          (index) => !!categoryIds[index] && !requests.current.has(index),
                        )) ||
                      !pending.length
                    }
                    className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-rose px-4 text-sm font-medium text-white disabled:opacity-50"
                  >
                    {saving && <Loader2 size={16} className="animate-spin" />}
                    {saving
                      ? "שמירת המוזמנים…"
                      : pending.length === 1
                        ? "שמור את המוזמן שנבחר"
                        : `שמור ${pending.length} מוזמנים שנבחרו`}
                  </button>
                )}
              </div>
            </footer>
            {resumedCount > 0 && canPrepare && (
              <p role="status" className="text-sm text-muted-foreground">
                {resumedCount === 1
                  ? "בטיוטה יש גם קבוצה אחת מהחלק הקודם של הייבוא."
                  : `בטיוטה יש גם ${resumedCount} קבוצות מהחלק הקודם של הייבוא.`}{" "}
                נבדוק שוב את מספרי הטלפון לפני הצגת ההודעה.
              </p>
            )}
            {showCampaignAction && (
              <section className="rounded-xl bg-secondary/50 p-3">
                <h3 className="text-sm font-semibold">אישורי הגעה ב־WhatsApp</h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  {campaignCount === 0
                    ? "בחרו למעלה אילו קבוצות קיימות לצרף לטיוטה."
                    : selectedExisting.size
                      ? `בטיוטה ייכללו ${campaignCount} קבוצות בסך הכול, מהן ${selectedExisting.size} שכבר היו באירוע.`
                      : receipts.length === 1
                        ? "הקבוצה שנשמרה בייבוא הזה תיבחר לטיוטה."
                        : `${receipts.length} הקבוצות שנשמרו בייבוא הזה ייבחרו לטיוטה.`}{" "}
                  תוכלו לבדוק את הפנייה האישית לכל קבוצה. שום הודעה לא תישלח.
                </p>
                <button
                  type="button"
                  ref={campaignTrigger}
                  disabled={reading || categorySaving || staleExisting || !campaignCount}
                  onClick={() => setPreparing([...receipts, ...selectedExisting.values()])}
                  className="mt-3 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
                >
                  <MessageSquareText size={16} aria-hidden="true" />
                  {receipts.length && !selectedExisting.size
                    ? "הכנת הודעה לקבוצות שנשמרו"
                    : "הכנת הודעה לקבוצות שנבחרו"}
                </button>
              </section>
            )}
            {summary.undecided > 0 && pending.length > 0 && (
              <p className="text-xs text-muted-foreground">
                אפשר לשמור את המוזמנים שנבחרו ולהמשיך לבדוק את השאר בחלון הזה. בחירות שלא נשמרו
                {draftEnabled
                  ? " יישמרו במכשיר אחרי סיום השמירה המקומית."
                  : " יימחקו אם תסגרו אותו."}
              </p>
            )}
            {saved.size > 0 && (
              <p className="text-xs text-muted-foreground">
                {resumedCount > 0
                  ? `בסבב הנוכחי נשמרו ${saved.size} קבוצות.`
                  : `${saved.size} מוזמנים כבר נשמרו במערכת ויישארו גם לאחר סגירה.`}{" "}
                יתר הבחירות
                {draftEnabled ? " יישמרו בטיוטה המקומית." : " יימחקו."}
                הקטגוריות שנוצרו באירוע יישארו זמינות.
              </p>
            )}
            {replayed && (
              <p role="status" className="text-sm text-muted-foreground">
                אומתה שמירה קודמת. פרטי הקבוצה ושמות הפנייה הקיימים נשמרו ללא שינוי. אפשר לבדוק את
                השמות בטיוטת אישורי ההגעה.
              </p>
            )}
            {notImported > 0 && (
              <p role="status" className="text-sm text-muted-foreground">
                {notImported === 1 ? "קבוצה אחת לא נוספה" : `${notImported} קבוצות לא נוספו`} כי
                המספר קיים או שהבקשה אינה זמינה. בדקו את הסימון ליד כל קבוצה.
              </p>
            )}
            {hasUnresolvedAttempt && !saving && (
              <p role="status" className="text-sm text-muted-foreground">
                ניסיון שמירה שלא אומת יישלח שוב עם אותו מזהה בקשה. פרטי השורה נעולים כדי למנוע שינוי
                בבקשה החוזרת.{" "}
                {draftEnabled
                  ? "מזהה הבקשה והפרטים המדויקים נשמרים במכשיר לפני השליחה. אם המספר כבר מופיע לאחר רענון, בדקו את רשימת המוזמנים לפני ניסיון חוזר."
                  : "רענון הדף או סגירת החלון יאבדו את מזהה הבקשה; לפני ייבוא מחדש בדקו אם המוזמן כבר מופיע ברשימה."}
              </p>
            )}
            {readOnly && !retryAction && (
              <p className="text-sm text-destructive">
                סביבת העבודה במצב צפייה בלבד. שמירת מוזמנים אינה זמינה.
              </p>
            )}
          </TabsContent>
        )}
      </Tabs>
    </ContactDialogFrame>
  );
}
