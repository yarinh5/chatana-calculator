import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DraftExitGuard, type DraftLeaveGuard } from "@/components/DraftExitGuard";
import { InvitationLinkNotice } from "@/components/InvitationLinkNotice";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { rsvpAudienceKey, rsvpReadOptions } from "@/hooks/useRsvp";
import { supabase } from "@/integrations/supabase/client";
import { normalizePhone, normalizeRecipientFirstName } from "@/lib/contact-import";
import { validPreviousInvitations } from "@/lib/campaign-review";
import { campaignReviewQA } from "@/lib/campaign-review-qa";
import { allOverviewRows } from "@/lib/dashboard-overview";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import { withRequestDeadline } from "@/lib/request-deadline";
import {
  CAMPAIGN_PROBLEM_LABELS,
  campaignNameChanges,
  campaignNameForPhone,
  manualCampaignKinds,
  manualFilterForKind,
  type ManualCampaignFilter,
  type StoredAudienceKind,
  matchesCampaignSelection,
  campaignEmptySelectionMessage,
  campaignTemplateTokens,
  campaignEditorTemplate,
  campaignVariableInsertion,
  campaignVariableOptions,
  containsPersonalRsvpLink,
  isCampaignDate,
  PERSONAL_LINK_ERROR,
  plannedCampaignInstant,
  matchesCurrentRsvpLink,
  nextCampaignLinkExpiryDelay,
  type PendingCampaignName,
  prepareCampaignPreview,
  reconcileCampaignDate,
  reconcileManualCampaignGuestIds,
  summarizeCampaignDraftRecipients,
  type CampaignCandidate,
  type CampaignNameEdit,
  type CampaignSelection,
  type IssuedRsvpLink,
} from "@/lib/rsvp-campaign";
import {
  isUnansweredRsvp,
  RSVP_LINK_CONFLICT,
  RSVP_DATE_CONFLICT,
  rsvpLinkChangePrompt,
  type RsvpRow,
} from "@/lib/rsvp";
import { RsvpCampaignRecipientList } from "./RsvpCampaignRecipientList";
import { CampaignRecipientNames } from "./CampaignRecipientNames";
import { CampaignReview } from "./CampaignReview";

type GuestMetadata = { category: string | null; side: string | null };
type RecipientName = CampaignNameEdit & { guest_id: string };

function matchesSavedName(saved: RecipientName | undefined, edit: PendingCampaignName) {
  return (
    saved?.phone_snapshot === edit.phone_snapshot &&
    saved.first_name === normalizeRecipientFirstName(edit.first_name)
  );
}

type SelectionKind = CampaignSelection["kind"];
const audienceLabels = {
  all: "כל קבוצות ההזמנה",
  not_sent: "הזמנה ראשונה בלבד",
  awaiting_only: "טרם השיבו בלבד",
  unanswered: "טרם השיבו או אישרו חלקית",
  manual: "בחירה ידנית",
  category: "לפי קטגוריה",
  side: "לפי צד",
} satisfies Record<SelectionKind, string>;

function isMainAudience(value: string): value is SelectionKind {
  return Object.hasOwn(audienceLabels, value);
}

const DEFAULT_TEMPLATE = "שלום, נשמח לראות אתכם בחתונה שלנו 💍\nנא לאשר הגעה כאן: $קישור";
const PERSONAL_TEMPLATE = "היי $שם_פרטי, נשמח לראות אותך בחתונה שלנו 💍\nנא לאשר הגעה כאן: $קישור";
const EMPTY_METADATA: Record<string, GuestMetadata> = {};
const EMPTY_RECIPIENT_NAMES: Record<string, RecipientName> = {};
type PersistedCampaignDraft = {
  selectionKind: StoredAudienceKind;
  category: string;
  side: "חתן" | "כלה" | "משותף";
  manualGuestIds: string[];
  template: string;
  senderSource: "central" | "couple";
  coupleNames: string;
  venueName: string;
  weddingDate: string;
  plannedSendLocal?: string;
};
function isPersistedCampaignDraft(value: unknown): value is PersistedCampaignDraft {
  if (!value || typeof value !== "object") return false;
  const draft = value as Record<string, unknown>;
  return (
    typeof draft.selectionKind === "string" &&
    (isMainAudience(draft.selectionKind) || !!manualFilterForKind(draft.selectionKind)) &&
    ["חתן", "כלה", "משותף"].includes(String(draft.side)) &&
    ["central", "couple"].includes(String(draft.senderSource)) &&
    Array.isArray(draft.manualGuestIds) &&
    draft.manualGuestIds.every((id: unknown) => typeof id === "string") &&
    ["category", "template", "coupleNames", "venueName", "weddingDate"].every(
      (key) => typeof draft[key] === "string" && !containsPersonalRsvpLink(draft[key]),
    ) &&
    (draft.plannedSendLocal === undefined ||
      draft.plannedSendLocal === "" ||
      (typeof draft.plannedSendLocal === "string" &&
        plannedCampaignInstant(draft.plannedSendLocal) !== null))
  );
}
function serializeCampaignDraft(draft: PersistedCampaignDraft): string {
  return JSON.stringify({
    selectionKind: draft.selectionKind,
    category: draft.category,
    side: draft.side,
    manualGuestIds: [...draft.manualGuestIds].sort(),
    template: draft.template,
    senderSource: draft.senderSource,
    coupleNames: draft.coupleNames,
    venueName: draft.venueName,
    weddingDate: draft.weddingDate,
    plannedSendLocal: draft.plannedSendLocal ?? "",
  });
}

async function readCampaignDraft(eventId: string) {
  const { data, error } = await withRequestDeadline((signal) =>
    supabase.rpc("get_workspace_rsvp_campaign_draft", { _event_id: eventId }).abortSignal(signal),
  );
  if (error || !Array.isArray(data) || data.length > 1) throw Error("Draft unavailable");
  if (!data.length) return null;
  const row = data[0];
  if (
    !row ||
    !Number.isSafeInteger(row.version) ||
    row.version < 1 ||
    !isPersistedCampaignDraft(row.draft)
  ) {
    throw Error("Invalid campaign draft");
  }
  return { version: row.version, draft: row.draft };
}

export function RsvpCampaignDraft({
  leaveGuard,
  importWarning,
  onRetrySubscription,
  eventId,
  initialAudience,
  reminderGuestIds,
  importedGuestIds,
  importReview,
  rowsWarning,
  rows,
  rowsSourceReady,
  rowsRefreshing = false,
  onRetryRows,
  canEdit,
  canViewGuests,
  weddingDate,
  replacingLink,
  onIssueLink,
  onClose,
}: {
  eventId: string;
  initialAudience: "all" | "awaiting_only";
  reminderGuestIds?: readonly string[];
  leaveGuard: DraftLeaveGuard;
  importWarning?: string | null;
  onRetrySubscription?: () => Promise<void>;
  importedGuestIds?: readonly string[];
  importReview?: {
    restricted: boolean;
    greetingHints?: ReadonlyMap<string, CampaignNameEdit>;
    conflict: { ids: readonly string[] } | null;
    keep: (ids: ReadonlySet<string> | null) => void;
  };
  rowsWarning?: string;
  rows: RsvpRow[];
  rowsSourceReady: boolean;
  rowsRefreshing?: boolean;
  onRetryRows: () => Promise<boolean>;
  canEdit: boolean;
  canViewGuests: boolean;
  weddingDate: string | null;
  replacingLink: { guestId: string; linkId: string } | null;
  onIssueLink: (guest: RsvpRow, eventWeddingDate?: string | null) => Promise<IssuedRsvpLink>;
  onClose: () => void;
}) {
  const { user } = useAuth();
  // A table filter may preselect a new draft, never overwrite saved or unsaved work.
  const defaultAudience = useRef(initialAudience);
  // Apply a contact selection once, even if the first draft fetch needs a retry.
  // Reloading the saved version explicitly must restore its own recipients.
  const importSelection = useRef(importedGuestIds);
  const reminderSelection = useRef(reminderGuestIds);
  const keepImported = importReview?.keep;
  const [selectionKind, setSelectionKind] = useState<SelectionKind>(defaultAudience.current);
  // Exploring another audience must not widen the checked selection when returning.
  const [lastManualFilter, setManualFilter] = useState<ManualCampaignFilter>("all");
  const manualFilter = selectionKind === "manual" ? lastManualFilter : "all";
  const audienceKind =
    selectionKind === "manual" ? manualCampaignKinds[manualFilter] : selectionKind;
  const retainedFilter: ManualCampaignFilter =
    selectionKind === "manual"
      ? manualFilter
      : selectionKind === "side" || selectionKind === "category"
        ? "all"
        : selectionKind;
  const [category, setCategory] = useState("");
  const [side, setSide] = useState<"חתן" | "כלה" | "משותף">("משותף");
  const [manualIds, setManualIds] = useState<ReadonlySet<string>>(new Set());
  const [templateText, setTemplate] = useState(DEFAULT_TEMPLATE);
  const editing = canEdit || !!onRetrySubscription;
  const template = editing ? campaignEditorTemplate(templateText) : templateText;
  const templateField = useRef<HTMLTextAreaElement>(null);
  const insertVariable = (token: (typeof campaignVariableOptions)[number]["token"]) => {
    const field = templateField.current;
    if (!field || !canEdit) return;
    const next = campaignVariableInsertion(
      field.value,
      field.selectionStart,
      field.selectionEnd,
      token,
    );
    setTemplate(next.value);
    field.focus();
    requestAnimationFrame(() => {
      if (templateField.current === field && field.value === next.value)
        field.setSelectionRange(next.cursor, next.cursor);
    });
  };
  const [firstNames, setFirstNames] = useState<Record<string, PendingCampaignName>>({});
  const [nameNotice, setNameNotice] = useState<string | null>(null);
  const [coupleNames, setCoupleNames] = useState("");
  const [venueName, setVenueName] = useState("");
  const [date, setDate] = useState(weddingDate ?? "");
  const dateField = useRef<HTMLInputElement>(null);
  const dateNoticeId = useId();
  const [partialDate, setPartialDate] = useState(false);
  const [acceptedDates, setAcceptedDates] = useState<string | null>(null);
  const invalidDate = partialDate || (date !== "" && !isCampaignDate(date));
  const eventDate = weddingDate && isCampaignDate(weddingDate) ? weddingDate : null;
  const needsWeddingDate = campaignTemplateTokens(template).includes("$תאריך_החתונה");
  const reviewedDate = needsWeddingDate ? eventDate : undefined;
  const dateChoice =
    !invalidDate && date && eventDate && date !== eventDate && needsWeddingDate
      ? `${eventId}:${eventDate}:${date}`
      : null;
  const datePending = dateChoice !== null && acceptedDates !== dateChoice;
  const dateBlock = invalidDate
    ? "תאריך החתונה אינו תקין. בחרו תאריך קיים או נקו את השדה."
    : datePending
      ? "בחרו באיזה תאריך להשתמש בהודעה לפני בדיקת העלות או הפקת קישור אישי."
      : null;
  // A choice applies only to this pair of dates in this editing session.
  useEffect(() => {
    setAcceptedDates(null);
  }, [dateChoice, canEdit]);
  const [plannedSendLocal, setPlannedSendLocal] = useState("");
  const scheduleField = useRef<HTMLInputElement>(null);
  const scheduleNoticeId = useId();
  const [partialSchedule, setPartialSchedule] = useState(false);
  const plannedInstant = useMemo(
    () => plannedCampaignInstant(plannedSendLocal),
    [plannedSendLocal],
  );
  const scheduleError = partialSchedule
    ? "השלימו את התאריך והשעה של השליחה או נקו את המועד."
    : plannedSendLocal && plannedInstant === null
      ? "בדקו שהתאריך והשעה מלאים ותקינים. במעבר שעון בחרו שעה שמופיעה פעם אחת בשעון ישראל."
      : null;
  // An empty native field can have a partial segment without emitting input.
  // Check it when typing and on blur, before actions outside the field.
  const checkSchedule = (event: React.SyntheticEvent<HTMLInputElement>) =>
    setPartialSchedule(event.currentTarget.validity.badInput);
  const checkDate = (event: React.SyntheticEvent<HTMLInputElement>) =>
    setPartialDate(event.currentTarget.validity.badInput);
  const [exampleGuestId, setExampleGuestId] = useState("");
  const [showLinkOptions, setShowLinkOptions] = useState(false);
  const linkOptionsId = useId();
  const [links, setLinks] = useState<Record<string, IssuedRsvpLink>>({});
  const [linkClock, setLinkClock] = useState(() => Date.now());
  const [issuingGuestId, setIssuingGuestId] = useState<string | null>(null);
  const [savingNames, setSavingNames] = useState(false);
  const nameSaveInFlight = useRef(false);
  const issuingRef = useRef(false);
  const lifecycleRef = useRef(0);
  const [senderSource, setSenderSource] = useState<"central" | "couple">("central");
  const [draftLoading, setDraftLoading] = useState(true);
  const [draftLoadError, setDraftLoadError] = useState(false);
  const [draftRequest, setDraftRequest] = useState<{ savedOnly: boolean } | null>(null);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);
  const [draftVersion, setDraftVersion] = useState<number | null>(null);
  const [savedDraftJson, setSavedDraftJson] = useState<string | null>(null);
  // Opening from an import can preselect different groups without editing the saved draft.
  const [initialDraftJson, setInitialDraftJson] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const draftSaveInFlight = useRef(false);
  const previousEventIdRef = useRef(eventId);
  const previousWeddingDateRef = useRef(weddingDate);
  const rowByGuest = useMemo(() => new Map(rows.map((row) => [row.guest_id, row])), [rows]);
  const currentGuestIds = useMemo(() => new Set(rowByGuest.keys()), [rowByGuest]);
  const effectiveManualIds = useMemo(
    () => reconcileManualCampaignGuestIds(manualIds, currentGuestIds, rowsSourceReady),
    [manualIds, currentGuestIds, rowsSourceReady],
  );
  const checkPrevious = retainedFilter === "not_sent";
  const audienceKey = rsvpAudienceKey(eventId, user?.id);
  const previousQuery = useQuery({
    queryKey: [...audienceKey, "previous"],
    enabled: checkPrevious && !!user?.id,
    ...rsvpReadOptions,
    gcTime: 0,
    refetchInterval: 60_000,
    queryFn: async ({ signal: parent }) => {
      // Include replies through retired links without inferring delivery from
      // a host-entered RSVP. The review service also checks prior dispatches.
      if (!campaignReviewQA) {
        const { data, error } = await withRequestDeadline(
          (signal) =>
            supabase
              .rpc("list_workspace_rsvp_link_reply_ids", { _event_id: eventId })
              .abortSignal(signal),
          parent,
        );
        if (error || !validPreviousInvitations(data)) throw Error("RSVP link history unavailable");
        return new Set(data);
      }
      const { data, error } = await withRequestDeadline(
        (signal) =>
          supabase.functions.invoke("rsvp-campaign-review", {
            body: { action: "previousInvitations", eventId },
            signal,
          }),
        parent,
      );
      if (error || !validPreviousInvitations(data?.excludedGuestIds))
        throw Error("Campaign invitation history unavailable");
      return new Set<string>(data.excludedGuestIds);
    },
  });
  const previousAvailable = !checkPrevious || (!!previousQuery.data && !previousQuery.error);
  const previousReady = previousAvailable && (!checkPrevious || !previousQuery.isFetching);
  const metadataQuery = useQuery<Record<string, GuestMetadata>, Error>({
    queryKey: [...audienceKey, "guest-metadata"],
    enabled: canViewGuests,
    ...rsvpReadOptions,
    refetchInterval: 60_000,
    queryFn: async ({ signal: parent }) => {
      const guests = await loadCompleteGuestRows<{
        id: string;
        group_category: string | null;
        side: string | null;
      }>((from, to) => {
        const query = supabase
          .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
          .select("id,group_category,side")
          .order("id")
          .range(from, to);
        return withRequestDeadline((signal) => query.abortSignal(signal), parent);
      });
      const values: Record<string, GuestMetadata> = {};
      for (const guest of guests) {
        values[guest.id] = {
          category: guest.group_category ?? null,
          side: guest.side ?? null,
        };
      }
      return values;
    },
  });
  const recipientNamesQuery = useQuery<Record<string, RecipientName>, Error>({
    queryKey: [...audienceKey, "recipient-names"],
    enabled: !!user?.id,
    ...rsvpReadOptions,
    refetchInterval: 60_000,
    queryFn: async ({ signal: parent }) => {
      const names = await allOverviewRows<RecipientName>((from, to) => {
        const query = supabase
          .rpc("list_workspace_guest_recipient_names", { _event_id: eventId }, { count: "exact" })
          .order("guest_id")
          .range(from, to);
        return withRequestDeadline((signal) => query.abortSignal(signal), parent);
      });
      const mapped: Record<string, RecipientName> = {};
      for (const name of names) {
        if (mapped[name.guest_id]) throw new Error("Duplicate recipient identity");
        mapped[name.guest_id] = name;
      }
      return mapped;
    },
  });

  useEffect(() => {
    const eventChanged = previousEventIdRef.current !== eventId;
    const previousDate = previousWeddingDateRef.current;
    previousEventIdRef.current = eventId;
    previousWeddingDateRef.current = weddingDate;
    if (eventChanged) {
      setSelectionKind("all");
      setManualFilter("all");
      setCategory("");
      setSide("משותף");
      setManualIds(new Set());
      setTemplate(DEFAULT_TEMPLATE);
      setFirstNames({});
      setNameNotice(null);
      setCoupleNames("");
      setVenueName("");
      setDate(weddingDate ?? "");
      setPartialDate(false);
      setPartialSchedule(false);
      setPlannedSendLocal("");
      setLinks({});
      setSavingNames(false);
      setSenderSource("central");
    } else if (previousDate !== weddingDate) {
      setDate((current) => reconcileCampaignDate(current, previousDate, weddingDate));
    }
  }, [eventId, weddingDate]);

  useLayoutEffect(() => {
    if (!replacingLink) return;
    const { guestId, linkId } = replacingLink;
    // An earlier issue can finish refreshing settings after the organizer
    // already started replacing its link in the separate dialog.
    if (links[guestId]?.linkId !== linkId) return;
    const next = { ...links };
    delete next[guestId];
    setLinks(next);
  }, [links, replacingLink]);

  useEffect(() => {
    const delay = nextCampaignLinkExpiryDelay(Object.values(links));
    const timer = delay === null ? null : window.setTimeout(() => setLinkClock(Date.now()), delay);
    const recheckOnFocus = () => setLinkClock(Date.now());
    const recheckOnVisibility = () => {
      if (document.visibilityState === "visible") recheckOnFocus();
    };
    window.addEventListener("focus", recheckOnFocus);
    document.addEventListener("visibilitychange", recheckOnVisibility);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener("focus", recheckOnFocus);
      document.removeEventListener("visibilitychange", recheckOnVisibility);
    };
  }, [links, linkClock]);

  useEffect(() => {
    const version = ++lifecycleRef.current;
    return () => {
      if (lifecycleRef.current === version) lifecycleRef.current += 1;
    };
  }, [eventId]);

  useEffect(() => {
    let cancelled = false;
    const lifecycle = lifecycleRef.current;
    setDraftLoading(true);
    setDraftLoadError(false);
    const imported = draftRequest?.savedOnly ? undefined : importSelection.current;
    const reminder = draftRequest?.savedOnly ? undefined : reminderSelection.current;
    void (async () => {
      const saved = await readCampaignDraft(eventId);
      if (cancelled || lifecycle !== lifecycleRef.current) return;
      // An explicit retry must also reload audience data that may have failed
      // alongside the draft, without discarding the imported selection.
      if (draftRequest || (saved && !imported) || reminder) {
        // A partner can add a group and save it while our list is open.
        // Never reconcile the new IDs against the list from before that save.
        // Each page has its own deadline so a large list can finish loading.
        const ready = await onRetryRows();
        if (cancelled || lifecycle !== lifecycleRef.current) return;
        if (!ready) throw Error("Campaign recipients unavailable");
      }
      if (draftRequest?.savedOnly) {
        // A missing row is valid on first open only. Never replace imported
        // recipients with the default event-wide audience on a failed reload.
        if (!saved) throw Error("No saved campaign draft");
        keepImported?.(null);
        setLinks({});
      }
      const stored = saved?.draft ?? null;
      const draft: PersistedCampaignDraft = stored
        ? { ...stored }
        : {
            selectionKind: defaultAudience.current,
            category: "",
            side: "משותף",
            manualGuestIds: [],
            template: imported ? PERSONAL_TEMPLATE : DEFAULT_TEMPLATE,
            senderSource: "central",
            coupleNames: "",
            venueName: "",
            weddingDate: previousWeddingDateRef.current ?? "",
          };
      const selected = reminder ?? imported;
      if (selected) {
        draft.selectionKind = reminder ? manualCampaignKinds.awaiting_only : "manual";
        draft.category = "";
        draft.manualGuestIds = [...selected];
        if (reminder) draft.plannedSendLocal = "";
      }
      setSelectionKind(isMainAudience(draft.selectionKind) ? draft.selectionKind : "manual");
      setManualFilter(manualFilterForKind(draft.selectionKind) ?? "all");
      setCategory(draft.category);
      setSide(draft.side);
      setManualIds(new Set(draft.manualGuestIds));
      setTemplate(draft.template);
      setSenderSource(draft.senderSource);
      setCoupleNames(draft.coupleNames);
      setVenueName(draft.venueName);
      setDate(draft.weddingDate);
      setPartialDate(false);
      setAcceptedDates(null);
      setPartialSchedule(false);
      setPlannedSendLocal(draft.plannedSendLocal ?? "");
      setDraftVersion(saved?.version ?? null);
      setSavedDraftJson(stored ? serializeCampaignDraft(stored) : null);
      setInitialDraftJson(serializeCampaignDraft(draft));
      setDraftNotice(null);
      setDraftLoading(false);
    })().catch(() => {
      if (!cancelled && lifecycle === lifecycleRef.current) {
        if (draftRequest?.savedOnly) {
          setDraftNotice(
            "לא הצלחנו לטעון את הגרסה השמורה. הנוסח והנמענים שבחרתם נשארו כאן. נסו לטעון שוב.",
          );
        } else setDraftLoadError(true);
        setDraftLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [eventId, draftRequest, keepImported, onRetryRows]);

  const draftToSave: PersistedCampaignDraft = {
    selectionKind: audienceKind,
    category: selectionKind === "category" ? category : "",
    side,
    manualGuestIds: [...effectiveManualIds].sort(),
    template,
    senderSource,
    coupleNames,
    venueName,
    weddingDate: date,
    plannedSendLocal,
  };
  const currentDraftJson = serializeCampaignDraft(draftToSave);
  const partialInput = partialDate || partialSchedule;
  const planSaved = !partialInput && savedDraftJson === currentDraftJson;
  const recipientNames = recipientNamesQuery.data ?? EMPTY_RECIPIENT_NAMES;
  const hasNameEdits = Object.entries(firstNames).some(
    ([id, edit]) => !matchesSavedName(recipientNames[id], edit),
  );
  const hasPlanEdits =
    initialDraftJson !== null &&
    (partialInput || (currentDraftJson !== initialDraftJson && !planSaved));
  const hasUnsavedEdits = editing && (hasPlanEdits || hasNameEdits);

  const draftWarning =
    savingDraft || savingNames
      ? "השמירה עדיין מתבצעת. ייתכן שהשינויים יישמרו גם לאחר היציאה."
      : hasUnsavedEdits
        ? "השינויים שלא שמרתם בטיוטה או בשמות הפנייה יאבדו."
        : null;
  // Leaving the page closes both editors. Closing the campaign returns to the import.
  const exitWarning = [draftWarning, importWarning].filter(Boolean).join("\n");
  const exitGuard = (
    <DraftExitGuard
      message={exitWarning ? exitWarning + "\nלצאת בכל זאת?" : null}
      leaveGuard={leaveGuard}
    />
  );

  const closeDraft = () => {
    if (draftSaveInFlight.current || nameSaveInFlight.current) return;
    if (draftWarning && !window.confirm(draftWarning + " לסגור בכל זאת?")) return;
    onClose();
  };

  const reloadSavedDraft = () => {
    if (savingDraft || savingNames || issuingRef.current) return;
    if (importedGuestIds || draftNotice || !planSaved) {
      const warning = [
        "הגרסה השמורה תחליף את הנוסח, הנמענים והגדרות הטיוטה בחלון הזה.",
        importedGuestIds && "ייתכן שהיא כוללת קבוצות מחוץ לייבוא הנוכחי.",
        reminderGuestIds && "הגרסה השמורה עשויה לכלול גם קבוצות שכבר השיבו או שלא השתתפו בקמפיין.",
        importReview?.restricted && "הצמצום לקבוצות המאומתות יבוטל והרשימה תיבדק מחדש.",
        "לטעון את הגרסה השמורה?",
      ]
        .filter(Boolean)
        .join("\n");
      if (!window.confirm(warning)) return;
    }
    setDraftRequest({ savedOnly: true });
  };

  // Do not reselect groups that the host already unchecked, even after
  // restoring a previously saved draft or a second change of destination.
  const recoverableIds =
    selectionKind === "manual"
      ? importReview?.conflict?.ids.filter((id) => manualIds.has(id))
      : undefined;
  const recoverLabel =
    recoverableIds?.length === 1
      ? "המשך עם קבוצה מאומתת אחת"
      : `המשך עם ${recoverableIds?.length ?? 0} קבוצות מאומתות`;
  const keepVerified = () => {
    if (
      !importReview ||
      !recoverableIds?.length ||
      !canEdit ||
      rowsSourceReady ||
      draftSaveInFlight.current ||
      nameSaveInFlight.current ||
      issuingRef.current
    )
      return;
    const next = new Set(recoverableIds);
    const losingNames = Object.keys(firstNames).some((id) => !next.has(id));
    if (
      !window.confirm(
        [
          `להמשיך רק עם הקבוצות שנבחרו מהייבוא ואומתו כעת (${next.size})?`,
          "שאר הקבוצות לא ייכללו בטיוטה. רשימת המוזמנים לא תשתנה.",
          losingNames ? "עריכות שם שלא נשמרו לקבוצות שיוסרו יאבדו." : "",
          "הנוסח יישמר בחלון הזה. הטיוטה המשותפת תתעדכן רק בלחיצה על שמירה. לא תישלח הודעה.",
        ]
          .filter(Boolean)
          .join("\n"),
      )
    )
      return;
    setManualIds(next);
    setLinks({});
    importReview.keep(next);
  };
  const saveDraft = async () => {
    if (!canEdit || draftSaveInFlight.current || draftLoading || draftLoadError) return;
    if (rowsRefreshing) return;
    if (!rowsSourceReady) {
      toast.error("רעננו את קבוצות ההזמנה לפני שמירת בחירת הנמענים.");
      return;
    }
    if (!previousReady) {
      toast.error("המתינו לבדיקת הזמנות קודמות לפני השמירה.");
      return;
    }
    if (planningError) {
      toast.error(planningError);
      return;
    }
    if (!campaignTemplateTokens(template).includes("$קישור")) {
      toast.error("נוסח ההודעה חייב לכלול $קישור.");
      return;
    }
    draftSaveInFlight.current = true;
    setSavingDraft(true);
    const lifecycle = lifecycleRef.current;
    const submittedJson = currentDraftJson;
    const nextVersion = (draftVersion ?? 0) + 1;
    const acceptSave = () => {
      setDraftVersion(nextVersion);
      setSavedDraftJson(submittedJson);
      setInitialDraftJson(submittedJson);
      setDraftNotice(null);
      toast.success("טיוטת הקמפיין נשמרה לאירוע.");
    };
    try {
      const { data, error, status } = await withRequestDeadline((signal) =>
        supabase
          .rpc("save_workspace_rsvp_campaign_draft", {
            _event_id: eventId,
            _expected_version: draftVersion as number,
            _draft: draftToSave,
          })
          .abortSignal(signal),
      );
      if (lifecycle !== lifecycleRef.current) return;
      if (error?.code === "PT409") {
        setDraftNotice(
          "הטיוטה השתנתה במקום אחר. העריכות שלכם נשארו כאן. בחרו ״טען גרסה שמורה״ לבדיקת הגרסה המשותפת לפני שמירה נוספת.",
        );
        return;
      }
      if (error && status >= 400 && status < 500) {
        toast.error(
          error.message === "RSVP_CAMPAIGN_CATEGORY_UNAVAILABLE"
            ? "הקטגוריה אינה זמינה. רעננו את הנמענים ובחרו קטגוריה אחרת."
            : error.message === "RSVP_CAMPAIGN_INVALID_TIME"
              ? "המועד אינו חד־משמעי בשעון ישראל. בחרו שעה אחרת."
              : "שמירת הטיוטה נכשלה. הפרטים שהזנתם נשארו במסך.",
        );
        return;
      }
      if (error || data?.length !== 1 || data[0]?.version !== nextVersion)
        throw Error("Draft save was not acknowledged");
      acceptSave();
    } catch {
      if (lifecycle !== lifecycleRef.current) return;
      // A lost response may follow a committed write. Read once, never replay it.
      // Confirm only the exact submitted plan and leave edits made in flight intact.
      const saved = await readCampaignDraft(eventId).catch(() => null);
      if (lifecycle !== lifecycleRef.current) return;
      if (saved?.version === nextVersion && serializeCampaignDraft(saved.draft) === submittedJson) {
        acceptSave();
      } else {
        setDraftNotice(
          "לא ניתן לאמת את שמירת הטיוטה. הנוסח והנמענים נשארו כאן. אפשר לנסות לטעון את הגרסה השמורה.",
        );
      }
    } finally {
      draftSaveInFlight.current = false;
      if (lifecycle === lifecycleRef.current) setSavingDraft(false);
    }
  };

  const issueLinkForPreview = async (guestId: string) => {
    if (dateBlock || !canEdit || !previewableIds.has(guestId)) return;
    const row = rowByGuest.get(guestId);
    if (!selectionSourceReady || !row) {
      toast.error("נתוני הנמענים אינם מעודכנים. נסו לרענן לפני הפקת קישור.");
      return;
    }
    if (issuingRef.current) return;
    if (row.link_active && !window.confirm(rsvpLinkChangePrompt(row, "issue"))) return;
    issuingRef.current = true;
    setIssuingGuestId(guestId);
    const version = lifecycleRef.current;
    try {
      const issued = await onIssueLink(row, reviewedDate);
      if (version !== lifecycleRef.current) return;
      setLinks((current) => ({ ...current, [guestId]: issued }));
    } catch (cause) {
      if (version === lifecycleRef.current) {
        if (cause instanceof Error && cause.message === RSVP_DATE_CONFLICT) {
          toast.error(RSVP_DATE_CONFLICT);
          void onRetryRows();
          return;
        }
        toast.error(
          cause instanceof Error && cause.message === RSVP_LINK_CONFLICT
            ? RSVP_LINK_CONFLICT
            : "לא ניתן לאמת את יצירת הקישור. בדקו את מצב הקבוצה לפני ניסיון נוסף.",
        );
      }
    } finally {
      issuingRef.current = false;
      if (version === lifecycleRef.current) setIssuingGuestId(null);
    }
  };

  const metadata = canViewGuests ? (metadataQuery.data ?? EMPTY_METADATA) : EMPTY_METADATA;
  const metadataAvailable = canViewGuests && !!metadataQuery.data && !metadataQuery.error;
  const metadataReady = metadataAvailable && !metadataQuery.isFetching;
  const metadataSelection = selectionKind === "category" || selectionKind === "side";
  const needsFirstName = campaignTemplateTokens(template).includes("$שם_פרטי");
  const namesAvailable = !!recipientNamesQuery.data && !recipientNamesQuery.error;
  const namesReady =
    namesAvailable &&
    recipientNamesQuery.isFetchedAfterMount &&
    recipientNamesQuery.fetchStatus === "idle";
  const nameSearch = {
    ready: namesReady,
    retry:
      recipientNamesQuery.error && !recipientNamesQuery.isFetching
        ? () => void recipientNamesQuery.refetch()
        : undefined,
  };
  const refreshSources = () => void onRetryRows();
  const categories = useMemo(
    () =>
      [
        ...new Set(
          Object.values(metadata)
            .map((item) => item.category)
            .filter((value): value is string => !!value),
        ),
      ].sort((a, b) => a.localeCompare(b, "he")),
    [metadata],
  );
  const unavailableCategory = selectionKind === "category" && !categories.includes(category);
  const filterError =
    metadataSelection && !canViewGuests
      ? "אין גישה למסנן שנשמר. בחרו נמענים מחדש."
      : unavailableCategory && metadataAvailable
        ? category
          ? "אין עוד קבוצות בקטגוריה השמורה. בחרו קטגוריה או מסנן אחר."
          : "בחרו קטגוריה כדי לשמור את הטיוטה."
        : null;
  // Keep the search and page through background refresh, but require fresh data for actions.
  const reviewAvailable =
    rowsSourceReady &&
    previousAvailable &&
    !filterError &&
    (!metadataSelection || metadataAvailable) &&
    (!needsFirstName || namesAvailable);
  const selectionSourceReady =
    reviewAvailable &&
    !rowsRefreshing &&
    previousReady &&
    (!metadataSelection || metadataReady) &&
    (!needsFirstName || namesReady);
  const planningError = invalidDate
    ? dateBlock
    : containsPersonalRsvpLink(template, coupleNames, venueName, draftToSave.category)
      ? PERSONAL_LINK_ERROR
      : (scheduleError ??
        filterError ??
        (metadataSelection && !metadataReady ? "יש לרענן את נתוני המסנן לפני השמירה." : null));
  const currentLinks = useMemo(() => {
    const nowMs = Math.max(linkClock, Date.now());
    return Object.fromEntries(
      Object.entries(links).filter(([guestId, link]) =>
        matchesCurrentRsvpLink(link, rowByGuest.get(guestId), nowMs),
      ),
    ) as typeof links;
  }, [links, rowByGuest, linkClock]);
  const candidates = useMemo<CampaignCandidate[]>(
    () =>
      rows.map((row) => ({
        guestId: row.guest_id,
        firstName:
          campaignNameForPhone(row.guest_phone, firstNames[row.guest_id]) ??
          campaignNameForPhone(row.guest_phone, recipientNames[row.guest_id]),
        fullName: row.guest_name ?? "",
        phone: row.guest_phone ?? null,
        category: metadata[row.guest_id]?.category ?? null,
        side: metadata[row.guest_id]?.side ?? null,
        rsvpStatus:
          row.status === "confirmed"
            ? "confirmed"
            : row.status === "declined"
              ? "declined"
              : row.status === "partially_confirmed"
                ? "partial"
                : row.status === "not_sent"
                  ? null
                  : isUnansweredRsvp(row.status)
                    ? "awaiting"
                    : "unknown",
        lastInvitationSentAt: row.sent_at ?? null,
        rsvpLink: currentLinks[row.guest_id] ?? null,
      })),
    [currentLinks, firstNames, metadata, recipientNames, rows],
  );

  useEffect(() => {
    if (!rowsSourceReady) return;
    setFirstNames((current) => {
      const retained = Object.entries(current).filter(([id, edit]) => {
        if (campaignNameForPhone(rowByGuest.get(id)?.guest_phone ?? null, edit) === null)
          return false;
        // A later refresh may be the first confirmation of a lost response.
        // Keep whitespace while typing an additional word after the original name.
        const name = recipientNames[id];
        return (
          !namesReady || edit.expected_name === name?.first_name || !matchesSavedName(name, edit)
        );
      });
      return retained.length === Object.keys(current).length
        ? current
        : Object.fromEntries(retained);
    });
  }, [rowByGuest, rowsSourceReady, namesReady, recipientNames]);

  useEffect(() => {
    if (!rowsSourceReady) return;
    setManualIds((current) =>
      reconcileManualCampaignGuestIds(current, currentGuestIds, rowsSourceReady),
    );
  }, [currentGuestIds, rowsSourceReady]);

  const selection = useMemo<CampaignSelection>(() => {
    if (selectionKind === "category") return { kind: selectionKind, value: category };
    if (selectionKind === "side") return { kind: selectionKind, value: side };
    // Keep all unverified numbers out of both the preview and the name editor.
    const filter =
      retainedFilter === "not_sent"
        ? ({
            kind: retainedFilter,
            previousInvitations: previousAvailable ? previousQuery.data : currentGuestIds,
          } as const)
        : { kind: retainedFilter };
    return selectionKind === "manual"
      ? { kind: "manual", guestIds: effectiveManualIds, filter }
      : filter;
  }, [
    category,
    effectiveManualIds,
    retainedFilter,
    selectionKind,
    side,
    previousAvailable,
    previousQuery.data,
    currentGuestIds,
  ]);

  const selectedCandidates = candidates.filter((candidate) =>
    matchesCampaignSelection(candidate, selection),
  );
  const nameReview = campaignNameChanges(selectedCandidates, firstNames, recipientNames);
  const suggestions = new Map<string, PendingCampaignName>();
  if (
    needsFirstName &&
    selectionSourceReady &&
    namesReady &&
    !draftRequest?.savedOnly &&
    importReview?.greetingHints
  ) {
    for (const { guestId, phone } of selectedCandidates) {
      if (!phone || recipientNames[guestId] || firstNames[guestId]) continue;
      const name = campaignNameForPhone(phone, importReview.greetingHints.get(guestId));
      // Preserve the current raw phone for the same optimistic check as a typed edit.
      if (name)
        suggestions.set(guestId, { phone_snapshot: phone, first_name: name, expected_name: null });
    }
  }
  const fillSuggestions = (ids: string[]) => {
    if (!canEdit || !selectionSourceReady || !namesReady || nameSaveInFlight.current) return;
    setNameNotice(null);
    setFirstNames((current) => {
      const next = { ...current };
      for (const id of ids) {
        const hint = suggestions.get(id);
        if (hint && !next[id]) next[id] = hint;
      }
      return next;
    });
  };
  const editName = (candidate: CampaignCandidate, value: string | null) => {
    if (!canEdit || !selectionSourceReady || nameSaveInFlight.current) return;
    const { guestId, phone } = candidate;
    if (!phone || !normalizePhone(phone)) return;
    const saved = campaignNameForPhone(phone, recipientNames[guestId]);
    setNameNotice(null);
    setFirstNames((current) => {
      const next = { ...current };
      if (value === null || value === (saved ?? "")) delete next[guestId];
      else
        next[guestId] = {
          phone_snapshot: phone,
          first_name: value,
          expected_name:
            current[guestId] && !nameReview.conflicts.has(guestId)
              ? current[guestId].expected_name
              : saved,
        };
      return next;
    });
  };

  const saveNames = async (oneId?: string) => {
    if (!canEdit || !selectionSourceReady || !namesReady || nameSaveInFlight.current) return;
    if (!oneId && (nameReview.conflicts.size || nameReview.invalid.size)) return;
    const changes = oneId
      ? nameReview.changes.filter((item) => item.guest_id === oneId)
      : nameReview.changes;
    if (!changes.length) return;
    nameSaveInFlight.current = true;
    setSavingNames(true);
    setNameNotice(null);
    const version = lifecycleRef.current;
    try {
      const reply = await withRequestDeadline((signal) =>
        supabase
          .rpc("save_workspace_recipient_names", {
            _event_id: eventId,
            _changes: changes,
          })
          .abortSignal(signal),
      ).catch(() => null);
      if (version !== lifecycleRef.current) return;
      const error = reply?.error;
      if (error?.code === "PT409") {
        setNameNotice(
          "הפרטים השתנו. השמות לא נשמרו. השוו את העריכות למידע המעודכן לפני שמירה נוספת.",
        );
        // Keep the conflict message even if reloading the workspace stalls.
        await onRetryRows().catch(() => false);
        return;
      }
      if (error && reply && reply.status >= 400 && reply.status < 500) {
        setNameNotice(
          error?.code === "42501"
            ? "אין הרשאה לשמור שמות באירוע הזה."
            : "לא ניתן לאמת את שמירת השמות. רעננו את נתוני הנמענים לפני ניסיון נוסף.",
        );
        return;
      }
      // Verify the desired state once even if the write acknowledgement was
      // lost. Never repeat a batch against potentially changed recipients.
      const acknowledged = !error && reply?.data === changes.length;
      const refreshed = await recipientNamesQuery.refetch();
      if (version !== lifecycleRef.current) return;
      if (
        !refreshed.isSuccess ||
        refreshed.fetchStatus !== "idle" ||
        !changes.every((change) => {
          const current = refreshed.data?.[change.guest_id];
          return (
            current?.first_name === change.first_name &&
            current.phone_snapshot === change.expected_phone
          );
        })
      ) {
        setNameNotice(
          acknowledged
            ? "השרת אישר את השמירה, אך לא ניתן לאמת את הנתונים העדכניים. רעננו את הנמענים."
            : "לא ניתן לאמת את שמירת השמות. רעננו את נתוני הנמענים לפני ניסיון נוסף.",
        );
        return;
      }
      setFirstNames((current) => {
        const next = { ...current };
        for (const { guest_id } of changes) {
          if (current[guest_id] === firstNames[guest_id]) delete next[guest_id];
        }
        return next;
      });
      toast.success(
        !acknowledged
          ? "בדקנו את שמות הפנייה באירוע. כל השינויים שביקשתם מופיעים ברשימה."
          : changes.length === 1
            ? "שם הפנייה נשמר לאירוע הזה."
            : `נשמרו ${changes.length} שמות פנייה לאירוע.`,
      );
    } catch {
      if (version === lifecycleRef.current)
        setNameNotice("לא ניתן לאמת את שמירת השמות. רעננו את נתוני הנמענים לפני ניסיון נוסף.");
    } finally {
      nameSaveInFlight.current = false;
      if (version === lifecycleRef.current) setSavingNames(false);
    }
  };

  const result = useMemo(() => {
    try {
      if (!campaignTemplateTokens(template).includes("$קישור")) {
        throw new Error("הודעת אישורי הגעה חייבת לכלול את המשתנה $קישור");
      }
      const variables = {
        coupleNames,
        weddingDate: date ? date.split("-").reverse().join("/") : "",
        venueName,
      };
      const preflight = prepareCampaignPreview(candidates, selection, template, variables, {
        linkMode: "placeholder",
      });
      const preview =
        !dateBlock && candidates.some((row) => row.rsvpLink)
          ? prepareCampaignPreview(candidates, selection, template, variables)
          : [];
      return { preflight, preview, error: null as string | null };
    } catch (error) {
      return {
        preflight: [],
        preview: [],
        error: error instanceof Error ? error.message : "לא ניתן להכין תצוגה מקדימה",
      };
    }
  }, [candidates, selection, template, coupleNames, date, venueName, dateBlock]);

  const issuedPreviews = result.preview.filter((recipient) => currentLinks[recipient.guestId]);
  const draftSummary = summarizeCampaignDraftRecipients(result.preflight);
  const reviewBlock = draftNotice
    ? "טענו את הגרסה השמורה או שמרו את הטיוטה לפני קבלת הצעה."
    : !reviewAvailable || savingDraft || savingNames || issuingGuestId
      ? "המתינו להשלמת העדכון של נתוני הקמפיין."
      : planningError || result.error
        ? "בדקו את פרטי הטיוטה לפני קבלת הצעה."
        : draftSummary.state !== "all_valid"
          ? "בחרו לפחות קבוצה אחת ותקנו את הפרטים החסרים."
          : needsFirstName &&
              (nameReview.changes.length || nameReview.conflicts.size || nameReview.invalid.size)
            ? "שמרו את שמות הפנייה שבחרתם לפני קבלת הצעה."
            : !planSaved || draftVersion === null
              ? "שמרו את הטיוטה כדי לשמור את בחירת הנמענים ואת הנוסח."
              : null;
  const examples = result.preflight.filter((recipient) => recipient.problems.length === 0);
  // Replacing a link invalidates the active one. Require a usable preview for this group.
  const previewableIds = new Set(examples.map((recipient) => recipient.guestId));
  const draftExample =
    examples.find((recipient) => recipient.guestId === exampleGuestId) ?? examples[0];

  if (draftLoading || draftLoadError || onRetrySubscription) {
    return (
      <section dir="rtl" className="rounded-2xl border border-gold/40 bg-card p-5 text-sm">
        {exitGuard}
        <h2 className="font-display text-xl">טיוטת הודעה לאישורי הגעה</h2>
        <p role={draftLoadError || onRetrySubscription ? "alert" : "status"} className="my-3">
          {onRetrySubscription
            ? "לא הצלחנו לאמת את המנוי. העריכה נעצרה. השינויים שלא שמרתם זמינים בחלון הזה עד ליציאה."
            : draftLoadError
              ? "לא ניתן לטעון את הטיוטה השמורה. נסו לטעון אותה מחדש."
              : "טוענים את הטיוטה השמורה…"}
        </p>
        {onRetrySubscription ? (
          <button
            type="button"
            onClick={() => void onRetrySubscription()}
            className="rounded-lg border border-border px-3 py-2"
          >
            בדיקה חוזרת של המנוי
          </button>
        ) : (
          draftLoadError && (
            <button
              type="button"
              onClick={() => setDraftRequest({ savedOnly: false })}
              className="rounded-lg border border-border px-3 py-2"
            >
              נסו שוב
            </button>
          )
        )}
        <button
          type="button"
          onClick={closeDraft}
          className="ms-2 rounded-lg border border-border px-3 py-2"
        >
          סגור
        </button>
      </section>
    );
  }

  const previousNotice =
    checkPrevious &&
    (previousQuery.error ? (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 text-sm text-destructive"
      >
        <span>לא הצלחנו לבדוק הזמנות קודמות. בחירת הנמענים ממתינה לבדיקה.</span>
        <button
          type="button"
          className="min-h-11 underline"
          disabled={previousQuery.isFetching}
          onClick={() => void previousQuery.refetch()}
        >
          בדקו שוב הזמנות קודמות
        </button>
      </div>
    ) : !previousReady ? (
      <p role="status" className="text-sm text-muted-foreground">
        בודקים הזמנות קודמות…
      </p>
    ) : rowsSourceReady ? (
      <p role="status" className="rounded-xl bg-secondary/60 p-3 text-sm">
        קבוצות שהוצאו מהבחירה ·{" "}
        {(selectionKind === "manual" ? effectiveManualIds.size : candidates.length) -
          selectedCandidates.length}
        . המסנן מדלג על קבוצות שסומנו כנשלחו או שהשיבו דרך קישור אישי, גם אם הקישור הוחלף.
        {campaignReviewQA && " גם הזמנות שנשלחו בקמפיין או ששליחתן עדיין בבירור אינן נכללות."}
      </p>
    ) : null);

  const dateNotice = (invalidDate || dateChoice) && (
    <div className="space-y-2 rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm">
      <p id={dateNoticeId} role={dateBlock ? "alert" : "status"}>
        {invalidDate ? (
          canEdit ? (
            dateBlock
          ) : (
            "תאריך החתונה שבטיוטה אינו תקין."
          )
        ) : (
          <>
            התאריך בטיוטה <bdi>{date.split("-").reverse().join("/")}</bdi> שונה מתאריך האירוע{" "}
            <bdi>{eventDate?.split("-").reverse().join("/")}</bdi>.{" "}
            {canEdit && (dateBlock ?? "בחרתם להשתמש בתאריך שבטיוטה.")}
          </>
        )}
      </p>
      {canEdit && (
        <div className="flex flex-wrap gap-2">
          {eventDate && (
            <button
              type="button"
              className="min-h-11 rounded-lg border border-border bg-card px-3"
              onClick={() => {
                setPartialDate(false);
                setDate(eventDate);
              }}
            >
              עדכון לתאריך האירוע
            </button>
          )}
          {datePending && (
            <button
              type="button"
              className="min-h-11 rounded-lg border border-border bg-card px-3"
              onClick={() => setAcceptedDates(dateChoice)}
            >
              שימוש בתאריך שבטיוטה
            </button>
          )}
          {invalidDate && (
            <button
              type="button"
              className="min-h-11 rounded-lg border border-border bg-card px-3"
              onClick={() => {
                // A native date input can have a partial edit even with value="".
                if (dateField.current) dateField.current.value = "";
                setPartialDate(false);
                setDate("");
              }}
            >
              ניקוי תאריך החתונה
            </button>
          )}
        </div>
      )}
    </div>
  );

  if (!canEdit) {
    const selectionLabel = {
      ...audienceLabels,
      manual: `בחירה ידנית · ${effectiveManualIds.size} קבוצות${manualFilter !== "all" ? " · " + audienceLabels[manualFilter] : ""}`,
      category: `קטגוריה · ${category}`,
      side: `צד · ${side}`,
    }[selectionKind];
    return (
      <section dir="rtl" className="space-y-4 rounded-2xl border border-gold/40 bg-card p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-display text-xl">טיוטת הודעה לאישורי הגעה</h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border px-3 py-2 text-sm"
          >
            סגור
          </button>
        </div>
        {draftVersion === null ? (
          <p className="text-sm text-muted-foreground">עדיין אין טיוטה שמורה לאירוע הזה.</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              הטיוטה זמינה לצפייה. עריכה דורשת הרשאה ומנוי פעיל.
            </p>
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">נמענים</dt>
                <dd>{selectionLabel}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">מקור שליחה מתוכנן</dt>
                <dd>{senderSource === "central" ? "מספר מרכזי" : "מספר הזוג"}</dd>
              </div>
              {plannedSendLocal && (
                <div>
                  <dt className="text-muted-foreground">מועד מוצע לפי שעון ישראל</dt>
                  <dd>
                    <bdi>{plannedSendLocal.replace("T", " ")}</bdi> · טרם תוזמנה שליחה
                  </dd>
                </div>
              )}
              <div>
                <dt className="text-muted-foreground">שמות הזוג</dt>
                <dd>{coupleNames || "לא הוגדרו"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">תאריך החתונה</dt>
                <dd>{date || "לא הוגדר"}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">שם האולם</dt>
                <dd>{venueName || "לא הוגדר"}</dd>
              </div>
              {selectionSourceReady && (
                <div>
                  <dt className="text-muted-foreground">קבוצות תואמות כעת</dt>
                  <dd>{selectedCandidates.length}</dd>
                </div>
              )}
            </dl>
            {dateNotice}
            <div>
              <h3 className="text-sm font-medium">נוסח ההודעה</h3>
              <pre className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-secondary/40 p-3 font-sans text-sm">
                {template}
              </pre>
            </div>
            {previousNotice}
            <p className="text-xs text-muted-foreground">המסך אינו שולח הודעות WhatsApp.</p>
          </>
        )}
      </section>
    );
  }

  return (
    <section dir="rtl" className="space-y-5 rounded-2xl border border-gold/40 bg-card p-4 sm:p-5">
      {exitGuard}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="font-display text-xl">טיוטת הודעה לאישורי הגעה</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            הכינו נוסח משותף ובדקו איך תיראה ההודעה לכל קבוצה. שמירת הטיוטה אינה שולחת הודעות.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={
              savingDraft ||
              !!planningError ||
              !previousReady ||
              !rowsSourceReady ||
              rowsRefreshing ||
              planSaved
            }
            onClick={() => void saveDraft()}
            className="rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
          >
            {savingDraft ? "שומרים…" : "שמור טיוטה"}
          </button>
          <button
            type="button"
            disabled={
              savingDraft ||
              savingNames ||
              !!issuingGuestId ||
              (!!importedGuestIds && draftVersion === null && !draftNotice)
            }
            onClick={reloadSavedDraft}
            className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50"
          >
            טען גרסה שמורה
          </button>
          <button
            type="button"
            disabled={savingDraft || savingNames}
            onClick={closeDraft}
            className="rounded-lg border border-border px-3 py-2 text-sm"
          >
            סגירת הטיוטה
          </button>
        </div>
      </div>
      {draftNotice && (
        <p role="alert" className="rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm">
          {draftNotice}
        </p>
      )}
      <p role="status" className="text-xs text-muted-foreground">
        {!draftNotice &&
          (savedDraftJson === null
            ? "הטיוטה עדיין לא נשמרה."
            : planSaved
              ? "כל שינויי התכנון נשמרו."
              : "יש שינויי תכנון שלא נשמרו.")}
        {hasNameEdits && " עריכות לשמות פנייה נשמרות בנפרד. בדקו אותן לפני סגירה."}
      </p>
      {reminderGuestIds && !draftRequest?.savedOnly && !planSaved && (
        <p className="rounded-xl bg-secondary/60 p-3 text-sm">
          טיוטת תזכורת · הבחירה התחילה מהקבוצות שסוננו במעקב הקמפיין. בדקו את הנוסח ואת המספרים
          העדכניים לפני שמירה. שמירה תעדכן את הטיוטה המשותפת לאירוע.
        </p>
      )}
      {importedGuestIds && !planSaved && (
        <p className="rounded-xl bg-secondary/60 p-3 text-sm">
          {selectionKind === "manual" &&
          effectiveManualIds.size === importedGuestIds.length &&
          importedGuestIds.every((id) => effectiveManualIds.has(id))
            ? `נבחרו רק הקבוצות מהייבוא הנוכחי (${importedGuestIds.length}).`
            : "בחירת הנמענים שונה מהקבוצות שבייבוא. בדקו את הרשימה לפני השמירה."}{" "}
          {draftVersion !== null && "שמירה תעדכן את הטיוטה המשותפת לאירוע, כולל רשימת הנמענים."}
        </p>
      )}
      <p role="note" className="rounded-xl bg-gold/10 p-3 text-sm text-foreground">
        לחיצה על ״שמור טיוטה״ שומרת את הנוסח, הנמענים שנבחרו ומקור השליחה לאירוע. קישורי RSVP אישיים
        שהופקו כאן נשארים בזיכרון המסך בלבד ונמחקים בסגירה, רענון או מעבר סביבת עבודה. שינוי קישור
        מחוץ לטיוטה ינקה גם הוא את הקישורים שהופקו כאן.
      </p>
      {rowsRefreshing && (
        <p role="status" className="text-sm text-muted-foreground">
          מרעננים את רשימת הנמענים. אפשר להמשיך לערוך את ההודעה בזמן ההמתנה.
        </p>
      )}
      {!rowsSourceReady && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <span>
            {rowsWarning ??
              "רשימת אישורי ההגעה לא התרעננה. השינויים נשארו במסך. תצוגת הנמענים והפקת קישורים חסומות עד לטעינה מוצלחת."}
          </span>
          <button
            type="button"
            onClick={refreshSources}
            className="min-h-11 rounded-full bg-card px-3 py-1 text-xs font-semibold text-foreground ring-1 ring-border hover:bg-secondary"
          >
            רענון רשימת הנמענים
          </button>
          {!!recoverableIds?.length && (
            <button
              type="button"
              onClick={keepVerified}
              disabled={savingDraft || savingNames || !!issuingGuestId}
              className="min-h-11 rounded-xl bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {recoverLabel}
            </button>
          )}
        </div>
      )}
      {importReview?.restricted && (
        <p role="status" className="rounded-xl bg-secondary/60 p-3 text-sm">
          הבחירה מוגבלת לקבוצות שאימתם. לבחירה מחדש מכל האירוע, פתחו את הטיוטה במסך אישורי ההגעה.
        </p>
      )}

      <fieldset className="rounded-xl border border-border p-3">
        <legend className="px-1 text-sm font-semibold">מקור השליחה המתוכנן</legend>
        <div className="flex flex-col gap-2 text-sm sm:flex-row sm:gap-6">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="campaign-sender-source"
              checked={senderSource === "central"}
              onChange={() => setSenderSource("central")}
            />
            מספר WhatsApp Business מרכזי של Wedding Budget IL
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="campaign-sender-source"
              checked={senderSource === "couple"}
              onChange={() => setSenderSource("couple")}
            />
            מספר WhatsApp Business של הזוג, לאחר חיבור מאושר
          </label>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          חיבור מספרי WhatsApp עדיין אינו זמין. הבחירה נשמרת לצורך התכנון.
        </p>
        <div className="mt-4 border-t border-border pt-3">
          <label className="block text-sm font-medium">
            מועד שליחה מוצע לפי שעון ישראל (לא חובה)
            <input
              ref={scheduleField}
              type="datetime-local"
              dir="ltr"
              className="mt-1 block min-h-11 min-w-0 w-full max-w-sm rounded-xl border border-input bg-background px-3"
              value={plannedSendLocal}
              aria-invalid={!!scheduleError}
              aria-describedby={scheduleError ? scheduleNoticeId : undefined}
              onInput={checkSchedule}
              onKeyUp={checkSchedule}
              onBlur={checkSchedule}
              onChange={(event) => setPlannedSendLocal(event.target.value)}
            />
          </label>
          {scheduleError && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <p id={scheduleNoticeId} role="alert" className="text-sm text-destructive">
                {scheduleError}
              </p>
              <button
                type="button"
                className="min-h-11 rounded-lg border border-border bg-card px-3"
                onClick={() => {
                  if (scheduleField.current) scheduleField.current.value = "";
                  setPartialSchedule(false);
                  setPlannedSendLocal("");
                }}
              >
                ניקוי מועד השליחה
              </button>
            </div>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            {plannedInstant !== null && plannedInstant <= Date.now() ? "המועד המוצע עבר. " : ""}
            המועד נשמר בטיוטה בלבד. לא תופעל שליחה אוטומטית.
          </p>
        </div>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm font-medium">
          בחרו נמענים
          <select
            value={selectionKind}
            disabled={importReview?.restricted}
            onChange={(event) => setSelectionKind(event.target.value as SelectionKind)}
            className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
          >
            {(["all", "not_sent", "awaiting_only", "unanswered", "manual"] as const).map((kind) => (
              <option key={kind} value={kind}>
                {audienceLabels[kind]}
              </option>
            ))}
            {((canViewGuests && categories.length > 0) || selectionKind === "category") && (
              <option value="category" disabled={!canViewGuests || !categories.length}>
                {audienceLabels.category}
              </option>
            )}
            {(canViewGuests || selectionKind === "side") && (
              <option value="side" disabled={!canViewGuests}>
                {audienceLabels.side}
              </option>
            )}
          </select>
        </label>
        {selectionKind === "manual" && (
          <label className="text-sm font-medium">
            סינון בתוך הבחירה הידנית
            <select
              value={manualFilter}
              onChange={(event) => setManualFilter(event.target.value as ManualCampaignFilter)}
              disabled={savingDraft || savingNames || !!issuingGuestId}
              className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
            >
              <option value="all">כל הקבוצות שבחרתי</option>
              {(["not_sent", "awaiting_only", "unanswered"] as const).map((kind) => (
                <option key={kind} value={kind}>
                  {audienceLabels[kind]}
                </option>
              ))}
            </select>
          </label>
        )}
        {selectionKind === "category" && (
          <label className="text-sm font-medium">
            קטגוריה
            <select
              value={category}
              onChange={(event) => setCategory(event.target.value)}
              className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
            >
              <option value="">בחרו קטגוריה</option>
              {category && unavailableCategory && (
                <option value={category} disabled>
                  {category} · {metadataReady ? "לא זמינה" : "טרם אומתה"}
                </option>
              )}
              {categories.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
        )}
        {selectionKind === "side" && (
          <label className="text-sm font-medium">
            צד
            <select
              value={side}
              onChange={(event) => setSide(event.target.value as typeof side)}
              className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
            >
              <option value="משותף">משותף</option>
              <option value="חתן">חתן</option>
              <option value="כלה">כלה</option>
            </select>
          </label>
        )}
      </div>
      {previousNotice}
      {manualFilter !== "all" && selectionSourceReady && (
        <p role="status" className="rounded-xl bg-secondary/60 p-3 text-sm">
          מתאימות כעת {selectedCandidates.length} מתוך {effectiveManualIds.size} קבוצות שבחרתם.
          הבחירה נשמרת גם כשהתשובות משתנות.
          {manualFilter === "awaiting_only" && " אישור חלקי נחשב לתשובה."}
        </p>
      )}
      {selectionKind === "awaiting_only" ? (
        <p className="text-sm text-muted-foreground">
          נבחרות כל הקבוצות באירוע שטרם השיבו, גם אם כבר קיבלו הזמנה. אישור חלקי נחשב לתשובה. החיפוש
          ברשימה אינו מצמצם את הקמפיין.
        </p>
      ) : initialAudience === "awaiting_only" && manualFilter !== "awaiting_only" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>בחירת הנמענים בטיוטה שונה מהסינון ברשימת אישורי ההגעה.</span>
          <button
            type="button"
            className="min-h-11 rounded-lg px-2 font-semibold underline focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() =>
              selectionKind === "manual"
                ? setManualFilter("awaiting_only")
                : setSelectionKind("awaiting_only")
            }
          >
            {selectionKind === "manual"
              ? "רק מי שטרם השיבו מתוך הבחירה"
              : "בחרו רק קבוצות שטרם השיבו"}
          </button>
        </div>
      ) : null}
      {!invalidDate &&
        planningError &&
        planningError !== scheduleError &&
        (!reviewAvailable || planningError !== result.error) && (
          <p role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
            {planningError}
          </p>
        )}
      {canViewGuests && !metadataReady && !metadataQuery.error && (
        <p role="status" className="text-sm text-muted-foreground">
          מרעננים קטגוריות וצדדים של כל קבוצות ההזמנה...
        </p>
      )}
      {canViewGuests && metadataQuery.error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 text-sm text-destructive"
        >
          <span>קטגוריות וצדדים לא התרעננו. הסינון לפיהם חסום עד לטעינה מוצלחת.</span>
          <button type="button" onClick={() => void metadataQuery.refetch()} className="underline">
            רענון קטגוריות וצדדים
          </button>
        </div>
      )}
      {!canViewGuests && (
        <p className="text-xs text-muted-foreground">
          סינון לפי קטגוריה או צד דורש הרשאת צפייה ברשימת המוזמנים.
        </p>
      )}
      {selectionKind === "manual" && (
        <RsvpCampaignRecipientList
          mode="manual"
          nameSearch={nameSearch}
          candidates={candidates}
          selected={effectiveManualIds}
          importedGuestIds={importedGuestIds}
          retainedFilterLabel={manualFilter === "all" ? undefined : audienceLabels[manualFilter]}
          disabled={
            !rowsSourceReady || rowsRefreshing || savingDraft || savingNames || !!issuingGuestId
          }
          onToggle={(guestIds, checked) => {
            setManualIds((current) => {
              const next = new Set(
                reconcileManualCampaignGuestIds(current, currentGuestIds, rowsSourceReady),
              );
              for (const guestId of guestIds) {
                if (checked) next.add(guestId);
                else next.delete(guestId);
              }
              return next;
            });
          }}
        />
      )}

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm font-medium">
          שמות הזוג
          <input
            value={coupleNames}
            onChange={(event) => setCoupleNames(event.target.value)}
            className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
          />
        </label>
        <label className="text-sm font-medium">
          תאריך החתונה
          <input
            ref={dateField}
            type="date"
            value={invalidDate ? "" : date}
            aria-invalid={invalidDate}
            aria-describedby={dateNotice ? dateNoticeId : undefined}
            onInput={checkDate}
            onKeyUp={checkDate}
            onBlur={checkDate}
            onChange={(event) => setDate(event.target.value)}
            className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
          />
        </label>
        <label className="text-sm font-medium">
          שם האולם
          <input
            value={venueName}
            onChange={(event) => setVenueName(event.target.value)}
            className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
          />
        </label>
      </div>
      {dateNotice}
      <label className="block text-sm font-medium">
        נוסח ההודעה
        <textarea
          ref={templateField}
          value={templateText}
          onChange={(event) => setTemplate(event.target.value)}
          rows={4}
          className="mt-1 w-full rounded-xl border border-input bg-background p-3 text-sm"
        />
      </label>
      <fieldset className="min-w-0">
        <legend className="mb-2 text-sm font-medium">הוספת פרטים במקום הסמן</legend>
        <div className="flex flex-wrap gap-2">
          {campaignVariableOptions.map(({ token, label }) => (
            <button
              type="button"
              key={token}
              aria-label={`הוספת ${label}`}
              onClick={() => insertVariable(token)}
              className="inline-flex min-h-11 items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-3 text-sm font-medium text-accent-foreground hover:bg-primary/10"
            >
              <span aria-hidden="true">+</span>
              {label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          אפשר גם להקליד ״$שם פרטי״ או ״$שם_פרטי״. הוסיפו ״$קישור״ כדי שכל קבוצה תקבל קישור משלה.
        </p>
      </fieldset>
      <div className="flex flex-wrap gap-2 text-xs">
        <button
          type="button"
          onClick={() => setTemplate(DEFAULT_TEMPLATE)}
          className="rounded-full border border-border px-3 py-1.5 hover:bg-secondary"
        >
          נוסח כללי
        </button>
        <button
          type="button"
          onClick={() => setTemplate(PERSONAL_TEMPLATE)}
          className="rounded-full border border-border px-3 py-1.5 hover:bg-secondary"
        >
          נוסח עם שם פרטי
        </button>
      </div>
      {reviewAvailable &&
        !result.error &&
        (draftExample ? (
          <div className="min-w-0 rounded-xl border border-border bg-secondary/30 p-3 text-sm">
            <label className="font-medium">
              תצוגה מקדימה לפי קבוצת הזמנה
              <select
                className="mt-1 min-h-11 w-full min-w-0 max-w-full rounded-xl border border-input bg-background px-3"
                value={draftExample.guestId}
                onChange={(event) => setExampleGuestId(event.target.value)}
              >
                {examples.map((recipient) => (
                  <option key={recipient.guestId} value={recipient.guestId}>
                    {recipient.fullName || "ללא שם"} · {"\u2066"}
                    {recipient.normalizedPhone}
                    {"\u2069"}
                  </option>
                ))}
              </select>
            </label>
            <pre className="mt-2 whitespace-pre-wrap break-words font-sans" dir="rtl">
              {draftExample.message}
            </pre>
            <p className="mt-2 text-xs text-muted-foreground">
              הקישור בדוגמה הוא להמחשה בלבד. לא נשלחה הודעה.
            </p>
          </div>
        ) : draftSummary.state !== "empty" && draftSummary.state !== "all_blocked" ? (
          <p className="text-sm text-muted-foreground">
            אין כרגע נמען עם פרטים תקינים להצגת נוסח לדוגמה.
          </p>
        ) : null)}
      {needsFirstName && (
        <CampaignRecipientNames
          recipients={selectedCandidates}
          suggestions={suggestions}
          onFill={fillSuggestions}
          saved={recipientNames}
          review={nameReview}
          ready={selectionSourceReady && namesReady}
          saving={savingNames}
          notice={hasNameEdits ? nameNotice : null}
          onEdit={editName}
          onSave={(id) => void saveNames(id)}
        />
      )}

      {reviewAvailable ? (
        <section
          aria-busy={!selectionSourceReady}
          className="space-y-3 rounded-xl border border-border bg-secondary/30 p-3"
        >
          <h3 className="font-semibold">בדיקת טיוטה לכל הנמענים שנבחרו</h3>
          <p className="text-xs text-muted-foreground">
            אפשר לבדוק את הנוסח ואת פרטי הקבוצות יחד, בלי להפיק קישור לכל אחת. מציין המקום של הקישור
            בדוגמה אינו קישור אמיתי. הסכמה, עלות, הרשאות ושליחה ייבדקו רק בתהליך שרת מרוכז שטרם
            חובר.
          </p>
          {result.error ? (
            <p role="alert" className="text-sm text-destructive">
              {result.error}
            </p>
          ) : (
            <>
              <div className="grid gap-2 text-sm sm:grid-cols-3">
                <p className="rounded-xl bg-card p-3">
                  נבחרו: <strong>{draftSummary.selectedCount}</strong>
                </p>
                <p className="rounded-xl bg-success/10 p-3">
                  פרטים תקינים לטיוטה: <strong>{draftSummary.eligibleCount}</strong>
                </p>
                <p className="rounded-xl bg-destructive/10 p-3">
                  דורשים תיקון פרטים: <strong>{draftSummary.blockedCount}</strong>
                </p>
              </div>
              {draftSummary.state === "empty" && (
                <p role="status" className="text-sm text-muted-foreground">
                  {campaignEmptySelectionMessage(selection, candidates.length)}
                </p>
              )}
              {draftSummary.state === "all_blocked" && (
                <p role="alert" className="text-sm text-destructive">
                  כל הנמענים שנבחרו דורשים תיקון פרטים. אין כרגע נמען תקין לטיוטת ההודעה.
                </p>
              )}
              {draftSummary.state === "partially_valid" && (
                <p role="status" className="text-sm text-muted-foreground">
                  חלק מהנמענים דורשים תיקון פרטים. הטיוטה מציגה דוגמה בלבד ואינה שולחת הודעות.
                </p>
              )}
              {draftSummary.blockedCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  טלפונים לא תקינים:{" "}
                  {result.preflight.filter((row) => row.problems.includes("invalid_phone")).length}
                  {" · "}מספרים כפולים:{" "}
                  {
                    new Set(
                      result.preflight
                        .filter((row) => row.problems.includes("duplicate_phone"))
                        .map((row) => row.normalizedPhone),
                    ).size
                  }
                  {" · "}שמות חסרים:{" "}
                  {result.preflight.filter((row) => row.problems.includes("missing_name")).length}
                  {" · "}פרטים חסרים בתבנית:{" "}
                  {
                    result.preflight.filter((row) => row.problems.includes("missing_variable"))
                      .length
                  }
                </p>
              )}
              {draftSummary.selectedCount > 0 && (
                <RsvpCampaignRecipientList
                  mode="review"
                  nameSearch={nameSearch}
                  candidates={candidates}
                  preflight={result.preflight}
                  manualSelection={selectionKind === "manual" ? effectiveManualIds : undefined}
                  retainedFilterLabel={
                    retainedFilter === "all" ? undefined : audienceLabels[retainedFilter]
                  }
                  disabled={savingDraft || savingNames || !!issuingGuestId || !selectionSourceReady}
                  onSelectGroups={(ids) => {
                    setManualIds(new Set(ids));
                    setManualFilter(retainedFilter);
                    setSelectionKind("manual");
                    toast.info(
                      `נבחרו ${ids.length} קבוצות לטיוטה. אפשר לערוך את הבחירה הידנית למעלה.`,
                    );
                  }}
                />
              )}
            </>
          )}
        </section>
      ) : metadataSelection && !filterError && rowsSourceReady ? (
        <p role="status" className="rounded-xl bg-secondary p-3 text-sm text-muted-foreground">
          בדיקת הטיוטה לפי קטגוריה או צד ממתינה לנתוני מוזמנים מעודכנים.
        </p>
      ) : null}
      <CampaignReview
        key={JSON.stringify([user?.id, eventId, draftVersion])}
        eventId={eventId}
        eventWeddingDate={reviewedDate}
        draftVersion={draftVersion}
        senderSource={senderSource}
        plannedInstant={plannedInstant}
        invalidSchedule={!!scheduleError}
        recipients={result.preflight}
        countAvailable={reviewAvailable && !result.error}
        refreshing={reviewAvailable && !selectionSourceReady}
        rows={rowByGuest}
        onRefreshRows={onRetryRows}
        blocked={dateBlock ?? reviewBlock}
      />
      {rowsSourceReady && (
        <button type="button" onClick={refreshSources} className="text-xs underline">
          {canViewGuests
            ? "רענן נמענים וקטגוריות לפני בדיקת הקמפיין"
            : "רענן נמענים לפני בדיקת הקמפיין"}
        </button>
      )}

      <details
        className="rounded-xl border border-border p-3"
        onToggle={(event) => setShowLinkOptions(event.currentTarget.open)}
      >
        <summary className="cursor-pointer font-semibold">
          בדיקת קישור אמיתי לקבוצה מסוימת · אופציונלי
        </summary>
        <InvitationLinkNotice />
        <p className="mt-1 text-xs text-muted-foreground">
          כדי למנוע שיוך קישור לקבוצת הזמנה שגויה, אפשר להשתמש רק בקישור שמופק כאן עבור אותה קבוצה.
          בדקו את שם הקבוצה ומספר הטלפון לפני ההפקה. הפקת קישור חדש מבטלת את הקישור הפעיל הקודם.
          אפשר לבדוק את הטיוטה המרוכזת גם בלי להפיק קישורים. לא תישלח הודעת WhatsApp.
        </p>
        <div className="mt-3 max-h-56 space-y-3 overflow-y-auto">
          {showLinkOptions &&
            selectionSourceReady &&
            selectedCandidates.map((candidate) => {
              const row = rowByGuest.get(candidate.guestId);
              const canPreview = previewableIds.has(candidate.guestId);
              const recipientId = `${linkOptionsId}-${candidate.guestId}`;
              const phone = normalizePhone(candidate.phone ?? "");
              return (
                <div
                  key={candidate.guestId}
                  role="group"
                  aria-labelledby={recipientId}
                  className="flex flex-wrap items-center gap-2 text-sm"
                >
                  <span className="min-w-0 flex-1">
                    <span id={recipientId} className="[overflow-wrap:anywhere]">
                      <bdi>{candidate.fullName || "ללא שם"}</bdi>
                      {" · "}
                      {phone ? (
                        <bdi dir="ltr" className="inline-block tabular-nums">
                          {phone}
                        </bdi>
                      ) : (
                        "ללא טלפון תקין"
                      )}
                    </span>
                    {!row?.link_active && !currentLinks[candidate.guestId]
                      ? " · אין קישור פעיל"
                      : ""}
                    {!canPreview && (
                      <span className="block text-xs text-destructive">
                        {needsWeddingDate && !date
                          ? "השלימו את תאריך החתונה בהודעה לפני הפקת קישור."
                          : "בדקו את נוסח ההודעה ופרטי הקבוצה לפני הפקת קישור."}
                      </span>
                    )}
                  </span>
                  {currentLinks[candidate.guestId] ? (
                    <span className="text-xs text-success">קישור הופק לקבוצה זו</span>
                  ) : null}
                  <button
                    type="button"
                    disabled={
                      !canEdit ||
                      !canPreview ||
                      !!dateBlock ||
                      !selectionSourceReady ||
                      !!issuingGuestId
                    }
                    aria-describedby={recipientId}
                    onClick={() => void issueLinkForPreview(candidate.guestId)}
                    className="min-h-10 rounded-lg border border-border bg-background px-3 text-xs hover:bg-secondary disabled:opacity-50"
                  >
                    {issuingGuestId === candidate.guestId
                      ? "מפיקים קישור..."
                      : row?.link_active || currentLinks[candidate.guestId]
                        ? "הפקת קישור חדש"
                        : "הפקת קישור אישי"}
                  </button>
                </div>
              );
            })}
        </div>
      </details>

      <details className="rounded-xl border border-border p-3">
        <summary className="cursor-pointer font-semibold">הודעות עם קישורים אמיתיים שהופקו</summary>
        {issuedPreviews.length > 0 && <InvitationLinkNotice />}
        {dateBlock ? (
          <p className="mt-2 text-sm text-muted-foreground">{dateBlock}</p>
        ) : selectionSourceReady ? (
          <>
            <div className="max-h-80 space-y-3 overflow-y-auto" aria-live="polite">
              {issuedPreviews.map((recipient) => (
                <article
                  key={recipient.guestId}
                  className="rounded-xl border border-border p-3 text-sm"
                >
                  <h4 className="font-semibold">
                    {recipient.fullName || "ללא שם"} ·{" "}
                    {recipient.normalizedPhone ? (
                      <bdi dir="ltr">{recipient.normalizedPhone}</bdi>
                    ) : (
                      "ללא טלפון תקין"
                    )}
                  </h4>
                  {recipient.problems.length ? (
                    <p className="mt-1 text-destructive">
                      חסום:{" "}
                      {recipient.problems
                        .map((problem) => CAMPAIGN_PROBLEM_LABELS[problem])
                        .join(" · ")}
                    </p>
                  ) : (
                    <pre className="mt-2 whitespace-pre-wrap break-words font-sans" dir="rtl">
                      {recipient.message}
                    </pre>
                  )}
                </article>
              ))}
              {issuedPreviews.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {result.error
                    ? "תקנו את נוסח ההודעה כדי לצפות בהודעות."
                    : "אין קישורים פעילים שהופקו כאן עבור הנמענים שנבחרו."}
                </p>
              )}
            </div>
          </>
        ) : (
          <p role="status" className="rounded-xl bg-secondary p-3 text-sm text-muted-foreground">
            תצוגת הנמענים אינה זמינה עד לרענון מוצלח של רשימת אישורי ההגעה.
          </p>
        )}
      </details>
      <p className="text-xs font-medium text-muted-foreground">
        לא בוצעה שליחה לאף נמען. התצוגה אינה מסמנת יצירת קשר, תזכורת או שליחה.
      </p>
    </section>
  );
}
