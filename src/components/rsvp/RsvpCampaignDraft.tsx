import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAuth } from "@/hooks/use-auth";
import { supabase } from "@/integrations/supabase/client";
import { normalizePhone } from "@/lib/contact-import";
import { allOverviewRows } from "@/lib/dashboard-overview";
import { loadCompleteGuestRows } from "@/lib/guest-pagination";
import {
  CAMPAIGN_PROBLEM_LABELS,
  campaignNameForPhone,
  matchesCampaignSelection,
  campaignEmptySelectionMessage,
  campaignTemplateTokens,
  containsPersonalRsvpLink,
  PERSONAL_LINK_ERROR,
  plannedCampaignInstant,
  matchesCurrentRsvpLink,
  nextCampaignLinkExpiryDelay,
  normalizeCampaignFirstName,
  prepareCampaignPreview,
  reconcileCampaignDate,
  reconcileManualCampaignGuestIds,
  summarizeCampaignDraftRecipients,
  type CampaignCandidate,
  type CampaignNameEdit,
  type CampaignSelection,
} from "@/lib/rsvp-campaign";
import type { RsvpRow } from "@/lib/rsvp";
import { RsvpCampaignRecipientList } from "./RsvpCampaignRecipientList";

type GuestMetadata = { category: string | null; side: string | null };
type RecipientName = CampaignNameEdit & { guest_id: string };
type SelectionKind = "all" | "not_sent" | "unanswered" | "manual" | "category" | "side";

const DEFAULT_TEMPLATE = "שלום, נשמח לראות אתכם בחתונה שלנו 💍\nנא לאשר הגעה כאן: $קישור";
const PERSONAL_TEMPLATE = "היי $שם_פרטי, נשמח לראות אותך בחתונה שלנו 💍\nנא לאשר הגעה כאן: $קישור";
const NAME_PAGE_SIZE = 50;
const EMPTY_METADATA: Record<string, GuestMetadata> = {};
const EMPTY_RECIPIENT_NAMES: Record<string, RecipientName> = {};
type PersistedCampaignDraft = {
  selectionKind: SelectionKind;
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
    ["all", "not_sent", "unanswered", "manual", "category", "side"].includes(
      String(draft.selectionKind),
    ) &&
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

export function RsvpCampaignDraft({
  eventId,
  rows,
  rowsSourceReady,
  onRetryRows,
  canEdit,
  canViewGuests,
  weddingDate,
  linkMutationVersion,
  onIssueLink,
  onClose,
}: {
  eventId: string;
  rows: RsvpRow[];
  rowsSourceReady: boolean;
  onRetryRows: () => void;
  canEdit: boolean;
  canViewGuests: boolean;
  weddingDate: string | null;
  linkMutationVersion: number;
  onIssueLink: (guestId: string) => Promise<{ token: string; expires_at: string } | null>;
  onClose: () => void;
}) {
  const { user } = useAuth();
  const [selectionKind, setSelectionKind] = useState<SelectionKind>("all");
  const [category, setCategory] = useState("");
  const [side, setSide] = useState<"חתן" | "כלה" | "משותף">("משותף");
  const [manualIds, setManualIds] = useState<ReadonlySet<string>>(new Set());
  const [template, setTemplate] = useState(DEFAULT_TEMPLATE);
  const [firstNames, setFirstNames] = useState<Record<string, CampaignNameEdit>>({});
  const [namePage, setNamePage] = useState(0);
  const [coupleNames, setCoupleNames] = useState("");
  const [venueName, setVenueName] = useState("");
  const [date, setDate] = useState(weddingDate ?? "");
  const [plannedSendLocal, setPlannedSendLocal] = useState("");
  const plannedInstant = useMemo(
    () => plannedCampaignInstant(plannedSendLocal),
    [plannedSendLocal],
  );
  const [exampleGuestId, setExampleGuestId] = useState("");
  const [showLinkOptions, setShowLinkOptions] = useState(false);
  const [links, setLinks] = useState<
    Record<string, NonNullable<CampaignCandidate["rsvpLink"]> & { expiresAt: string }>
  >({});
  const [linkClock, setLinkClock] = useState(() => Date.now());
  const [issuingGuestId, setIssuingGuestId] = useState<string | null>(null);
  const [savingNameGuestId, setSavingNameGuestId] = useState<string | null>(null);
  const nameSaveInFlight = useRef(false);
  const issuingRef = useRef(false);
  const lifecycleRef = useRef(0);
  const [senderSource, setSenderSource] = useState<"central" | "couple">("central");
  const [draftLoading, setDraftLoading] = useState(true);
  const [draftLoadError, setDraftLoadError] = useState(false);
  const [draftRetry, setDraftRetry] = useState(0);
  const [draftVersion, setDraftVersion] = useState<number | null>(null);
  const [savedDraftJson, setSavedDraftJson] = useState<string | null>(null);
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
  const metadataQuery = useQuery<Record<string, GuestMetadata>, Error>({
    queryKey: ["rsvp-campaign-guest-metadata", user?.id, eventId],
    enabled: canViewGuests,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      const guests = await loadCompleteGuestRows<{
        id: string;
        group_category: string | null;
        side: string | null;
      }>((from, to) =>
        supabase
          .rpc("list_workspace_guests", { _event_id: eventId }, { count: "exact" })
          .select("id,group_category,side")
          .order("id")
          .range(from, to),
      );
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
    queryKey: ["rsvp-campaign-recipient-names", user?.id, eventId],
    enabled: !!user?.id,
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    queryFn: async () => {
      const names = await allOverviewRows<RecipientName>((from, to) =>
        supabase
          .rpc("list_workspace_guest_recipient_names", { _event_id: eventId }, { count: "exact" })
          .order("guest_id")
          .range(from, to),
      );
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
      setCategory("");
      setSide("משותף");
      setManualIds(new Set());
      setTemplate(DEFAULT_TEMPLATE);
      setFirstNames({});
      setNamePage(0);
      setCoupleNames("");
      setVenueName("");
      setDate(weddingDate ?? "");
      setPlannedSendLocal("");
      setLinks({});
      setSavingNameGuestId(null);
      setSenderSource("central");
    } else if (previousDate !== weddingDate) {
      setDate((current) => reconcileCampaignDate(current, previousDate, weddingDate));
    }
  }, [eventId, weddingDate]);

  useEffect(() => {
    setLinks({});
  }, [linkMutationVersion]);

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
    void (async () => {
      const { data, error } = await supabase.rpc("get_workspace_rsvp_campaign_draft", {
        _event_id: eventId,
      });
      if (cancelled || lifecycle !== lifecycleRef.current) return;
      const saved = data?.[0];
      if (
        error ||
        !Array.isArray(data) ||
        data.length > 1 ||
        (saved && !isPersistedCampaignDraft(saved.draft))
      ) {
        setDraftLoadError(true);
        setDraftLoading(false);
        return;
      }
      if (saved) {
        const draft = saved.draft as PersistedCampaignDraft;
        setSelectionKind(draft.selectionKind);
        setCategory(draft.category);
        setSide(draft.side);
        setManualIds(new Set(draft.manualGuestIds));
        setTemplate(draft.template);
        setSenderSource(draft.senderSource);
        setCoupleNames(draft.coupleNames);
        setVenueName(draft.venueName);
        setDate(draft.weddingDate);
        setPlannedSendLocal(draft.plannedSendLocal ?? "");
        setDraftVersion(saved.version);
        setSavedDraftJson(serializeCampaignDraft(draft));
      } else {
        setSelectionKind("all");
        setCategory("");
        setSide("משותף");
        setManualIds(new Set());
        setTemplate(DEFAULT_TEMPLATE);
        setSenderSource("central");
        setCoupleNames("");
        setVenueName("");
        setDate(previousWeddingDateRef.current ?? "");
        setPlannedSendLocal("");
        setDraftVersion(null);
        setSavedDraftJson(null);
      }
      setDraftLoading(false);
    })().catch(() => {
      if (!cancelled && lifecycle === lifecycleRef.current) {
        setDraftLoadError(true);
        setDraftLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [eventId, draftRetry]);

  const draftToSave: PersistedCampaignDraft = {
    selectionKind,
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
  const reloadSavedDraft = () => {
    if (savingDraft) return;
    if (
      savedDraftJson !== currentDraftJson &&
      !window.confirm("טעינת הגרסה השמורה תמחק שינויי תכנון שעדיין לא נשמרו. להמשיך?")
    ) {
      return;
    }
    setDraftRetry((current) => current + 1);
  };
  const saveDraft = async () => {
    if (!canEdit || draftSaveInFlight.current || draftLoading || draftLoadError) return;
    if (!rowsSourceReady) {
      toast.error("רעננו את קבוצות ההזמנה לפני שמירת בחירת הנמענים.");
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
    try {
      const { data, error } = await supabase.rpc("save_workspace_rsvp_campaign_draft", {
        _event_id: eventId,
        _expected_version: draftVersion as number,
        _draft: draftToSave,
      });
      if (lifecycle !== lifecycleRef.current) return;
      if (error || data?.length !== 1) {
        toast.error(
          error?.code === "PT409"
            ? "הטיוטה השתנתה במקום אחר. טענו את הגרסה השמורה לפני ניסיון נוסף."
            : error?.message === "RSVP_CAMPAIGN_CATEGORY_UNAVAILABLE"
              ? "הקטגוריה אינה זמינה. רעננו את הנמענים ובחרו קטגוריה אחרת."
              : error?.message === "RSVP_CAMPAIGN_INVALID_TIME"
                ? "המועד אינו חד־משמעי בשעון ישראל. בחרו שעה אחרת."
                : "שמירת הטיוטה נכשלה. הפרטים שהזנתם נשארו במסך.",
        );
        return;
      }
      setDraftVersion(data[0].version);
      setSavedDraftJson(submittedJson);
      toast.success("טיוטת הקמפיין נשמרה לאירוע.");
    } catch {
      if (lifecycle === lifecycleRef.current)
        toast.error("לא ניתן לאמת את שמירת הטיוטה. בדקו שוב לפני ניסיון נוסף.");
    } finally {
      draftSaveInFlight.current = false;
      if (lifecycle === lifecycleRef.current) setSavingDraft(false);
    }
  };

  const issueLinkForPreview = async (guestId: string, hasActiveLink: boolean) => {
    if (!selectionSourceReady) {
      toast.error("נתוני הנמענים אינם מעודכנים. נסו לרענן לפני הפקת קישור.");
      return;
    }
    if (issuingRef.current) return;
    if (hasActiveLink && !window.confirm("יצירת קישור חדש תבטל את הקישור הפעיל הקיים. להמשיך?"))
      return;
    issuingRef.current = true;
    setIssuingGuestId(guestId);
    const version = lifecycleRef.current;
    try {
      const issued = await onIssueLink(guestId);
      if (version !== lifecycleRef.current || !issued?.token) return;
      setLinks((current) => ({
        ...current,
        [guestId]: {
          issuedForGuestId: guestId,
          url: `${window.location.origin}/rsvp/${encodeURIComponent(issued.token)}`,
          expiresAt: issued.expires_at,
        },
      }));
    } catch {
      if (version === lifecycleRef.current) {
        toast.error("לא ניתן לאמת את יצירת הקישור. בדקו את מצב הקבוצה לפני ניסיון נוסף.");
      }
    } finally {
      issuingRef.current = false;
      if (version === lifecycleRef.current) setIssuingGuestId(null);
    }
  };

  const saveRecipientName = async (candidate: CampaignCandidate) => {
    if (!rowsSourceReady || !namesReady || nameSaveInFlight.current) return;
    const currentPhone = candidate.phone;
    const edit = firstNames[candidate.guestId];
    const firstName = normalizeCampaignFirstName(candidate.firstName);
    if (!currentPhone || !normalizePhone(currentPhone) || !firstName) {
      toast.error("בחרו קבוצה עם מספר תקין והזינו שם פנייה תקין לפני השמירה.");
      return;
    }
    nameSaveInFlight.current = true;
    setSavingNameGuestId(candidate.guestId);
    const version = lifecycleRef.current;
    try {
      const { data, error } = await supabase.rpc("set_workspace_guest_recipient_name", {
        _event_id: eventId,
        _guest_id: candidate.guestId,
        _expected_phone: currentPhone,
        _first_name: firstName,
      });
      if (version !== lifecycleRef.current) return;
      if (
        error ||
        data?.length !== 1 ||
        data[0].guest_id !== candidate.guestId ||
        data[0].first_name !== firstName ||
        data[0].phone_snapshot !== currentPhone
      ) {
        toast.error("שם הפנייה לא אומת. בדקו את מספר הטלפון ורעננו לפני ניסיון נוסף.");
        return;
      }
      const refreshed = await recipientNamesQuery.refetch();
      if (version !== lifecycleRef.current) return;
      if (
        refreshed.error ||
        refreshed.data?.[candidate.guestId]?.first_name !== firstName ||
        refreshed.data[candidate.guestId].phone_snapshot !== currentPhone
      ) {
        toast.warning("שם הפנייה נשמר, אך הטעינה החוזרת נכשלה. רעננו לפני הכנת קמפיין.");
        return;
      }
      setFirstNames((current) => {
        if (!edit || current[candidate.guestId] !== edit) return current;
        const next = { ...current };
        delete next[candidate.guestId];
        return next;
      });
      toast.success("שם הפנייה נשמר לאירוע הזה.");
    } catch {
      if (version === lifecycleRef.current)
        toast.error("לא ניתן לאמת את שמירת שם הפנייה. נסו לרענן ולבדוק שוב.");
    } finally {
      nameSaveInFlight.current = false;
      if (version === lifecycleRef.current) setSavingNameGuestId(null);
    }
  };

  const metadata = canViewGuests ? (metadataQuery.data ?? EMPTY_METADATA) : EMPTY_METADATA;
  const recipientNames = recipientNamesQuery.data ?? EMPTY_RECIPIENT_NAMES;
  const metadataAvailable = canViewGuests && !!metadataQuery.data && !metadataQuery.error;
  const metadataReady = metadataAvailable && !metadataQuery.isFetching;
  const metadataSelection = selectionKind === "category" || selectionKind === "side";
  const needsFirstName = campaignTemplateTokens(template).includes("$שם_פרטי");
  const namesAvailable = !!recipientNamesQuery.data && !recipientNamesQuery.error;
  const namesReady = namesAvailable && !recipientNamesQuery.isFetching;
  const refreshSources = () => {
    onRetryRows();
    if (canViewGuests) void metadataQuery.refetch();
    void recipientNamesQuery.refetch();
  };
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
    !filterError &&
    (!metadataSelection || metadataAvailable) &&
    (!needsFirstName || namesAvailable);
  const selectionSourceReady =
    reviewAvailable && (!metadataSelection || metadataReady) && (!needsFirstName || namesReady);
  const planningError = containsPersonalRsvpLink(
    template,
    coupleNames,
    venueName,
    draftToSave.category,
  )
    ? PERSONAL_LINK_ERROR
    : plannedSendLocal && plannedInstant === null
      ? "שעה זו חסרה או מופיעה פעמיים בשעון ישראל. בחרו שעה אחרת."
      : (filterError ??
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
                  : "awaiting",
        lastInvitationSentAt: row.sent_at ?? null,
        rsvpLink: currentLinks[row.guest_id] ?? null,
      })),
    [currentLinks, firstNames, metadata, recipientNames, rows],
  );

  useEffect(() => {
    if (!rowsSourceReady) return;
    setFirstNames((current) => {
      const retained = Object.entries(current).filter(
        ([id, edit]) =>
          campaignNameForPhone(rowByGuest.get(id)?.guest_phone ?? null, edit) !== null,
      );
      return retained.length === Object.keys(current).length
        ? current
        : Object.fromEntries(retained);
    });
  }, [rowByGuest, rowsSourceReady]);

  useEffect(() => {
    if (!rowsSourceReady) return;
    setManualIds((current) =>
      reconcileManualCampaignGuestIds(current, currentGuestIds, rowsSourceReady),
    );
  }, [currentGuestIds, rowsSourceReady]);

  const selection = useMemo<CampaignSelection>(
    () =>
      selectionKind === "manual"
        ? { kind: "manual", guestIds: effectiveManualIds }
        : selectionKind === "category"
          ? { kind: "category", value: category }
          : selectionKind === "side"
            ? { kind: "side", value: side }
            : selectionKind === "not_sent"
              ? { kind: "not_sent" }
              : selectionKind === "unanswered"
                ? { kind: "unanswered" }
                : { kind: "all" },
    [category, effectiveManualIds, selectionKind, side],
  );

  const selectedCandidates = candidates.filter((candidate) =>
    matchesCampaignSelection(candidate, selection),
  );
  const lastNamePage = Math.max(0, Math.ceil(selectedCandidates.length / NAME_PAGE_SIZE) - 1);
  const visibleNamePage = Math.min(namePage, lastNamePage);
  const visibleNameCandidates = selectedCandidates.slice(
    visibleNamePage * NAME_PAGE_SIZE,
    (visibleNamePage + 1) * NAME_PAGE_SIZE,
  );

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
      const preview = candidates.some((row) => row.rsvpLink)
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
  }, [candidates, selection, template, coupleNames, date, venueName]);

  const issuedPreviews = result.preview.filter((recipient) => currentLinks[recipient.guestId]);
  const draftSummary = summarizeCampaignDraftRecipients(result.preflight);
  const examples = result.preflight.filter((recipient) => recipient.problems.length === 0);
  const draftExample =
    examples.find((recipient) => recipient.guestId === exampleGuestId) ?? examples[0];

  if (draftLoading || draftLoadError) {
    return (
      <section dir="rtl" className="rounded-2xl border border-gold/40 bg-card p-5 text-sm">
        <h2 className="font-display text-xl">טיוטת הודעה לאישורי הגעה</h2>
        <p role={draftLoadError ? "alert" : "status"} className="my-3">
          {draftLoadError
            ? "לא ניתן לטעון את הטיוטה השמורה. נסו לטעון אותה מחדש."
            : "טוענים את הטיוטה השמורה…"}
        </p>
        {draftLoadError && (
          <button
            type="button"
            onClick={() => setDraftRetry((current) => current + 1)}
            className="rounded-lg border border-border px-3 py-2"
          >
            נסו שוב
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          className="ms-2 rounded-lg border border-border px-3 py-2"
        >
          סגור
        </button>
      </section>
    );
  }

  if (!canEdit) {
    const selectionLabel = {
      all: "כל קבוצות ההזמנה",
      not_sent: "טרם סומן שנשלח",
      unanswered: "טרם השיבו או אישרו חלקית",
      manual: `בחירה ידנית · ${effectiveManualIds.size} קבוצות`,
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
            <div>
              <h3 className="text-sm font-medium">נוסח ההודעה</h3>
              <pre className="mt-2 whitespace-pre-wrap break-words rounded-xl bg-secondary/40 p-3 font-sans text-sm">
                {template}
              </pre>
            </div>
            <p className="text-xs text-muted-foreground">המסך אינו שולח הודעות WhatsApp.</p>
          </>
        )}
      </section>
    );
  }

  return (
    <section dir="rtl" className="space-y-5 rounded-2xl border border-gold/40 bg-card p-4 sm:p-5">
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
              !rowsSourceReady ||
              (savedDraftJson !== null && savedDraftJson === currentDraftJson)
            }
            onClick={() => void saveDraft()}
            className="rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
          >
            {savingDraft ? "שומרים…" : "שמור טיוטה"}
          </button>
          <button
            type="button"
            disabled={savingDraft}
            onClick={reloadSavedDraft}
            className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50"
          >
            טען גרסה שמורה
          </button>
          <button
            type="button"
            disabled={savingDraft}
            onClick={onClose}
            className="rounded-lg border border-border px-3 py-2 text-sm"
          >
            סגירת הטיוטה
          </button>
        </div>
      </div>
      <p role="status" className="text-xs text-muted-foreground">
        {savedDraftJson === null
          ? "הטיוטה עדיין לא נשמרה."
          : savedDraftJson === currentDraftJson
            ? "כל שינויי התכנון נשמרו."
            : "יש שינויי תכנון שלא נשמרו."}
      </p>
      <p role="note" className="rounded-xl bg-gold/10 p-3 text-sm text-foreground">
        לחיצה על ״שמור טיוטה״ שומרת את הנוסח, הנמענים שנבחרו ומקור השליחה לאירוע. קישורי RSVP אישיים
        שהופקו כאן נשארים בזיכרון המסך בלבד ונמחקים בסגירה, רענון או מעבר סביבת עבודה. שינוי קישור
        מחוץ לטיוטה ינקה גם הוא את הקישורים שהופקו כאן.
      </p>
      {!rowsSourceReady && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <span>
            רשימת אישורי ההגעה לא התרעננה. השינויים נשארו במסך. תצוגת הנמענים והפקת קישורים חסומות
            עד לטעינה מוצלחת.
          </span>
          <button
            type="button"
            onClick={refreshSources}
            className="rounded-full bg-card px-3 py-1 text-xs font-semibold text-foreground ring-1 ring-border hover:bg-secondary"
          >
            נסו שוב
          </button>
        </div>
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
              type="datetime-local"
              dir="ltr"
              className="mt-1 block min-h-11 min-w-0 w-full max-w-sm rounded-xl border border-input bg-background px-3"
              value={plannedSendLocal}
              onChange={(event) => setPlannedSendLocal(event.target.value)}
            />
          </label>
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
            onChange={(event) => setSelectionKind(event.target.value as SelectionKind)}
            className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
          >
            <option value="all">כל קבוצות ההזמנה</option>
            <option value="not_sent">טרם סומן שנשלח</option>
            <option value="unanswered">טרם השיבו או אישרו חלקית</option>
            <option value="manual">בחירה ידנית</option>
            {((canViewGuests && categories.length > 0) || selectionKind === "category") && (
              <option value="category" disabled={!canViewGuests || !categories.length}>
                לפי קטגוריה
              </option>
            )}
            {(canViewGuests || selectionKind === "side") && (
              <option value="side" disabled={!canViewGuests}>
                לפי צד
              </option>
            )}
          </select>
        </label>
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
      {planningError && (!reviewAvailable || planningError !== result.error) && (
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
            נסו שוב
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
          candidates={candidates}
          selected={effectiveManualIds}
          disabled={!rowsSourceReady || savingDraft}
          onToggle={(guestId, checked) => {
            setManualIds((current) => {
              const next = new Set(
                reconcileManualCampaignGuestIds(current, currentGuestIds, rowsSourceReady),
              );
              if (checked) next.add(guestId);
              else next.delete(guestId);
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
            type="date"
            value={date}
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
      <label className="block text-sm font-medium">
        נוסח ההודעה
        <textarea
          value={template}
          onChange={(event) => setTemplate(event.target.value)}
          rows={4}
          className="mt-1 w-full rounded-xl border border-input bg-background p-3 text-sm"
        />
      </label>
      <p className="text-xs text-muted-foreground">
        משתנים זמינים: $שם_פרטי, $שמות_הזוג, $תאריך_החתונה, $שם_האולם, $קישור.
      </p>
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
      {needsFirstName && (
        <details className="rounded-xl border border-border p-3">
          <summary className="cursor-pointer font-semibold">
            שמות פנייה אישיים ·{" "}
            {result.preflight.filter((row) => row.problems.includes("missing_name")).length} דורשים
            אימות
          </summary>
          <p className="mt-2 text-xs text-muted-foreground">
            שם קבוצת ההזמנה אינו מוכיח מי בעל המספר. שם פרטי מובנה שיובא מאיש קשר נטען אוטומטית כאשר
            המספר עדיין תואם; אחרת בדקו והזינו שם פנייה. לחצו ״שמור שם״ כדי להשתמש בו גם בפתיחה
            הבאה. השדה שלא נשמר נשאר בטיוטה הנוכחית בלבד.
          </p>
          <div className="mt-3 max-h-64 space-y-2 overflow-y-auto">
            {visibleNameCandidates.map((candidate) => (
              <div key={candidate.guestId} className="rounded-lg bg-secondary/40 p-2 text-xs">
                <span className="block font-medium">
                  {candidate.fullName || "קבוצת הזמנה ללא שם"}
                </span>
                <label className="block text-muted-foreground">
                  שם פרטי לפנייה
                  <input
                    type="text"
                    autoComplete="off"
                    maxLength={40}
                    value={candidate.firstName ?? ""}
                    disabled={!rowsSourceReady || !normalizePhone(candidate.phone ?? "")}
                    onChange={(event) => {
                      const phone = normalizePhone(candidate.phone ?? "");
                      if (!phone) return;
                      const edit = { first_name: event.target.value, phone_snapshot: phone };
                      setFirstNames((current) => ({ ...current, [candidate.guestId]: edit }));
                    }}
                    className="mt-1 min-h-10 w-full rounded-lg border border-input bg-background px-3"
                  />
                </label>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {!normalizePhone(candidate.phone ?? "")
                      ? "נדרש מספר טלפון תקין לשם פנייה"
                      : candidate.firstName &&
                          campaignNameForPhone(
                            candidate.phone,
                            recipientNames[candidate.guestId],
                          ) === candidate.firstName
                        ? "שם שמור למספר הנוכחי"
                        : "טרם נשמר שם למספר הנוכחי"}
                  </span>
                  <button
                    type="button"
                    disabled={
                      !rowsSourceReady ||
                      !namesReady ||
                      !!savingNameGuestId ||
                      !normalizePhone(candidate.phone ?? "") ||
                      !normalizeCampaignFirstName(candidate.firstName)
                    }
                    onClick={() => void saveRecipientName(candidate)}
                    className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-40"
                  >
                    {savingNameGuestId === candidate.guestId ? "שומר…" : "שמור שם"}
                  </button>
                </div>
              </div>
            ))}
          </div>
          {selectedCandidates.length > NAME_PAGE_SIZE && (
            <div className="mt-3 flex items-center gap-3 text-xs">
              <button
                type="button"
                disabled={visibleNamePage === 0}
                onClick={() => setNamePage(visibleNamePage - 1)}
                className="rounded-lg border border-border px-3 py-1.5 disabled:opacity-50"
              >
                הקודם
              </button>
              <span>
                עמוד {visibleNamePage + 1} מתוך {lastNamePage + 1}
              </span>
              <button
                type="button"
                disabled={visibleNamePage === lastNamePage}
                onClick={() => setNamePage(visibleNamePage + 1)}
                className="rounded-lg border border-border px-3 py-1.5 disabled:opacity-50"
              >
                הבא
              </button>
            </div>
          )}
        </details>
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
                    result.preflight.filter((row) => row.problems.includes("duplicate_phone"))
                      .length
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
                  candidates={candidates}
                  preflight={result.preflight}
                  disabled={savingDraft || !selectionSourceReady}
                  onSelectEligible={(ids) => {
                    setManualIds(new Set(ids));
                    setSelectionKind("manual");
                    setNamePage(0);
                    toast.info(
                      `נבחרו ${ids.length} קבוצות לטיוטה. אפשר לערוך את הבחירה הידנית למעלה.`,
                    );
                  }}
                />
              )}
              {draftExample ? (
                <div className="rounded-xl border border-border bg-card p-3 text-sm">
                  <label className="font-medium">
                    תצוגה מקדימה לפי קבוצת הזמנה
                    <select
                      className="mt-1 min-h-11 w-full rounded-xl border border-input bg-background px-3"
                      value={draftExample.guestId}
                      onChange={(event) => setExampleGuestId(event.target.value)}
                    >
                      {examples.map((recipient) => (
                        <option key={recipient.guestId} value={recipient.guestId}>
                          {recipient.fullName || "ללא שם"} · {recipient.normalizedPhone}
                        </option>
                      ))}
                    </select>
                  </label>
                  <pre className="mt-2 whitespace-pre-wrap break-words font-sans" dir="rtl">
                    {draftExample.message}
                  </pre>
                </div>
              ) : draftSummary.state !== "empty" && draftSummary.state !== "all_blocked" ? (
                <p className="text-sm text-muted-foreground">
                  אין כרגע נמען עם פרטים תקינים להצגת נוסח לדוגמה.
                </p>
              ) : null}
            </>
          )}
        </section>
      ) : metadataSelection && !filterError && rowsSourceReady ? (
        <p role="status" className="rounded-xl bg-secondary p-3 text-sm text-muted-foreground">
          בדיקת הטיוטה לפי קטגוריה או צד ממתינה לנתוני מוזמנים מעודכנים.
        </p>
      ) : null}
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
        <p className="mt-1 text-xs text-muted-foreground">
          כדי למנוע שיוך קישור לקבוצת הזמנה שגויה, אפשר להשתמש רק בקישור שמופק כאן עבור אותה קבוצה.
          אין צורך להפיק קישור לכל הנמענים כדי לבדוק את הטיוטה המרוכזת. הפקת קישור אישי היא שינוי חי
          במסד הנתונים; הפקת קישור חדש מבטלת קישור פעיל קודם. אין כאן שליחת הודעות WhatsApp.
        </p>
        <div className="mt-3 max-h-56 space-y-3 overflow-y-auto">
          {showLinkOptions &&
            selectionSourceReady &&
            selectedCandidates.map((candidate) => {
              const row = rowByGuest.get(candidate.guestId);
              return (
                <div key={candidate.guestId} className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1">
                    {candidate.fullName || "ללא שם"}
                    {!row?.link_active && !currentLinks[candidate.guestId]
                      ? " · אין קישור פעיל"
                      : ""}
                  </span>
                  {currentLinks[candidate.guestId] ? (
                    <span className="text-xs text-success">קישור הופק לקבוצה זו</span>
                  ) : null}
                  <button
                    type="button"
                    disabled={!selectionSourceReady || !!issuingGuestId}
                    onClick={() =>
                      void issueLinkForPreview(
                        candidate.guestId,
                        !!row?.link_active || !!currentLinks[candidate.guestId],
                      )
                    }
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
        {selectionSourceReady ? (
          <>
            <div className="max-h-80 space-y-3 overflow-y-auto" aria-live="polite">
              {issuedPreviews.map((recipient) => (
                <article
                  key={recipient.guestId}
                  className="rounded-xl border border-border p-3 text-sm"
                >
                  <h4 className="font-semibold">
                    {recipient.fullName || "ללא שם"} ·{" "}
                    {recipient.normalizedPhone ?? "ללא טלפון תקין"}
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
