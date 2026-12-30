import { contactSearch, normalizePhone, normalizeRecipientFirstName } from "./contact-import.ts";

type CampaignStatusSelection =
  | { kind: "all" | "awaiting_only" | "unanswered" }
  | { kind: "not_sent"; previousInvitations?: ReadonlySet<string> };

export type CampaignSelection =
  | CampaignStatusSelection
  | { kind: "category"; value: string }
  | { kind: "side"; value: "חתן" | "כלה" | "משותף" }
  | { kind: "manual"; guestIds: ReadonlySet<string>; filter?: CampaignStatusSelection };

// Keep existing manual drafts unfiltered. Distinct persisted kinds also prevent
// an older editor from opening a restricted selection as plain manual.
export const manualCampaignKinds = {
  all: "manual",
  not_sent: "manual_not_sent",
  awaiting_only: "manual_awaiting_only",
  unanswered: "manual_unanswered",
} as const satisfies Record<CampaignStatusSelection["kind"], string>;

export type ManualCampaignFilter = keyof typeof manualCampaignKinds;
export type StoredAudienceKind =
  CampaignSelection["kind"] | (typeof manualCampaignKinds)[ManualCampaignFilter];

export function manualFilterForKind(kind: string) {
  return (Object.keys(manualCampaignKinds) as ManualCampaignFilter[]).find(
    (filter) => manualCampaignKinds[filter] === kind,
  );
}

/** Keep a manual selection through failed refreshes, then prune IDs absent from verified rows. */
export function reconcileManualCampaignGuestIds(
  selected: ReadonlySet<string>,
  currentGuestIds: ReadonlySet<string>,
  rowsSourceReady: boolean,
): ReadonlySet<string> {
  if (!rowsSourceReady) return selected;
  const available = new Set([...selected].filter((guestId) => currentGuestIds.has(guestId)));
  return available.size === selected.size ? selected : available;
}

// Partition the complete search result before pagination. Keep individual guest
// IDs even when two groups share a phone so the normal review can flag them.
export function manualCampaignChanges(
  matches: readonly { guestId: string }[],
  selected: ReadonlySet<string>,
) {
  const add: string[] = [];
  const remove: string[] = [];
  for (const { guestId } of matches) {
    if (selected.has(guestId)) remove.push(guestId);
    else add.push(guestId);
  }
  return { add, remove };
}

export function campaignEmptySelectionMessage(
  selection: CampaignSelection,
  availableGuestCount: number,
): string {
  if (availableGuestCount === 0) return "אין קבוצות הזמנה באירוע הזה להכנת טיוטת קמפיין.";
  switch (selection.kind) {
    case "manual":
      if (selection.guestIds.size && selection.filter && selection.filter.kind !== "all")
        return "אין כרגע קבוצות מהבחירה הידנית שמתאימות לסינון. אפשר לשנות את הסינון בלי לאבד את הבחירה.";
      return "לא נבחרו קבוצות הזמנה. בחרו לפחות קבוצה אחת כדי להכין טיוטת קמפיין.";
    case "category":
      return selection.value
        ? "אין קבוצות הזמנה בקטגוריה שנבחרה. בחרו קטגוריה אחרת."
        : "בחרו קטגוריה כדי לראות קבוצות הזמנה בטיוטה.";
    case "side":
      return "אין קבוצות הזמנה בצד שנבחר. בחרו צד אחר.";
    case "not_sent":
      return selection.previousInvitations?.size
        ? "אין קבוצות נוספות להזמנה ראשונה."
        : "אין קבוצות הזמנה שטרם סומנו כנשלחו.";
    case "awaiting_only":
      return "כל קבוצות ההזמנה כבר השיבו, כולל מי שאישרו חלקית.";
    case "unanswered":
      return "אין קבוצות הזמנה שממתינות לתשובה או אישרו חלקית.";
    case "all":
      return "אין קבוצות הזמנה להצגה בטיוטה.";
  }
}

export type CampaignCandidate = {
  guestId: string;
  /** Explicitly confirmed greeting name; the invitation group title is not a personal name. */
  firstName: string | null;
  fullName: string;
  phone: string | null;
  category: string | null;
  side: string | null;
  rsvpStatus: "awaiting" | "partial" | "confirmed" | "declined" | "unknown" | null;
  lastInvitationSentAt: string | null;
  /** Issued for this guest in the current draft and kept in memory only. */
  rsvpLink: { issuedForGuestId: string; url: string } | null;
};

export type SelectedCampaignRecipient = Pick<
  CampaignCandidate,
  "guestId" | "phone" | "firstName" | "rsvpLink"
>;

export type CampaignVariables = {
  coupleNames: string;
  weddingDate: string;
  venueName: string;
};

export type RecipientPreview = {
  guestId: string;
  fullName: string;
  normalizedPhone: string | null;
  message: string | null;
  problems: readonly (
    "invalid_phone" | "duplicate_phone" | "missing_name" | "missing_link" | "missing_variable"
  )[];
};

export type CampaignDraftRecipientSummary = {
  selectedCount: number;
  eligibleCount: number;
  blockedCount: number;
  state: "empty" | "all_blocked" | "partially_valid" | "all_valid";
};

export type CampaignNameEdit = { phone_snapshot: string; first_name: string };

/** A local edit and a saved name both belong to the same normalized destination. */
export function campaignNameForPhone(
  phone: string | null,
  name: CampaignNameEdit | undefined,
): string | null {
  if (!name || !phone) return null;
  const destination = normalizePhone(phone);
  return destination && destination === normalizePhone(name.phone_snapshot)
    ? name.first_name
    : null;
}

// Freeze the server value seen when typing started, even if a refetch replaces the cache.
export type PendingCampaignName = CampaignNameEdit & { expected_name: string | null };

export function campaignNameChanges(
  selected: readonly CampaignCandidate[],
  edits: Readonly<Record<string, PendingCampaignName>>,
  saved: Readonly<Record<string, CampaignNameEdit>>,
) {
  const changes: {
    guest_id: string;
    first_name: string;
    expected_phone: string;
    expected_name: string | null;
  }[] = [];
  const conflicts = new Set<string>();
  const invalid = new Set<string>();
  for (const { guestId, phone } of selected) {
    const edit = edits[guestId];
    if (!edit) continue;
    const previous = campaignNameForPhone(phone, saved[guestId]);
    const first = normalizeRecipientFirstName(edit.first_name);
    if (!phone || phone !== edit.phone_snapshot || !normalizePhone(phone)) {
      conflicts.add(guestId);
    } else if (previous !== null && first === previous) {
      // A confirmed save may already have reached us through a background refresh.
      continue;
    } else if (previous !== edit.expected_name) {
      conflicts.add(guestId);
    } else if (!first) {
      invalid.add(guestId);
    } else {
      changes.push({
        guest_id: guestId,
        first_name: first,
        expected_phone: phone,
        expected_name: previous,
      });
    }
  }
  return { changes, conflicts, invalid };
}

export type CampaignReviewFilter = "all" | "blocked" | "eligible" | "duplicate";

/** Use the entire selected audience, including rows hidden by a search or pagination. */
export function keepCampaignGroupForPhone(preflight: readonly RecipientPreview[], guestId: string) {
  const chosen = preflight.find((row) => row.guestId === guestId);
  if (!chosen?.normalizedPhone || !chosen.problems.includes("duplicate_phone")) return null;

  const ids: string[] = [];
  const removed: RecipientPreview[] = [];
  for (const row of preflight) {
    if (row.guestId !== guestId && row.normalizedPhone === chosen.normalizedPhone) {
      removed.push(row);
    } else {
      ids.push(row.guestId);
    }
  }
  return removed.length ? { chosen, removed, ids } : null;
}

export const CAMPAIGN_PROBLEM_LABELS = {
  invalid_phone: "מספר טלפון חסר או לא תקין",
  duplicate_phone: "מספר טלפון כפול",
  missing_name: "שם פנייה אישי חסר או לא תקין",
  missing_link: "קישור RSVP אישי חסר או לא תקין",
  missing_variable: "פרט חסר בתבנית",
} as const;

/** Filtering the review must never turn one half of a duplicate into a valid number. */
export function campaignRecipientReview(
  candidates: readonly CampaignCandidate[],
  preflight: readonly RecipientPreview[] | null,
  query: string,
  filter: CampaignReviewFilter,
) {
  // null is the manual picker, where all event groups are visible and none auto-selected.
  const checks = preflight && new Map(preflight.map((row) => [row.guestId, row.problems]));
  const include = contactSearch(query);
  const rows: Array<
    Pick<CampaignCandidate, "guestId" | "fullName" | "phone"> & {
      problems: RecipientPreview["problems"] | undefined;
      matchedFirstName?: string;
    }
  > = [];
  const eligibleIds: string[] = [];
  for (const { guestId, fullName, firstName, phone } of candidates) {
    const problems = checks?.get(guestId);
    if (checks && !problems) continue;
    const eligible = problems?.length === 0;
    if (filter === "eligible" && !eligible) continue;
    if (filter === "blocked" && !problems?.length) continue;
    if (filter === "duplicate" && !problems?.includes("duplicate_phone")) continue;
    const directMatch = include(fullName, phone ? [phone] : []);
    if (!directMatch && (!firstName || !include("", [], firstName))) continue;
    rows.push({
      guestId,
      fullName,
      phone,
      problems,
      ...(!directMatch && firstName ? { matchedFirstName: firstName } : {}),
    });
    if (eligible) eligibleIds.push(guestId);
  }
  return { rows, eligibleIds };
}

/** Describes preview eligibility only; consent, price and delivery remain server concerns. */
export function summarizeCampaignDraftRecipients(
  recipients: readonly RecipientPreview[],
): CampaignDraftRecipientSummary {
  const selectedCount = recipients.length;
  const eligibleCount = recipients.filter((recipient) => recipient.problems.length === 0).length;
  const blockedCount = selectedCount - eligibleCount;
  const state =
    selectedCount === 0
      ? "empty"
      : eligibleCount === 0
        ? "all_blocked"
        : blockedCount > 0
          ? "partially_valid"
          : "all_valid";
  return { selectedCount, eligibleCount, blockedCount, state };
}

export function isCampaignDate(value: string): boolean {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Keep a manually edited campaign date when workspace metadata refreshes. */
export function reconcileCampaignDate(
  current: string,
  previousWorkspaceDate: string | null,
  nextWorkspaceDate: string | null,
): string {
  return current === (previousWorkspaceDate ?? "") ? (nextWorkspaceDate ?? "") : current;
}

export type IssuedRsvpLink = {
  issuedForGuestId: string;
  linkId: string;
  guestName: string | null;
  phone: string | null;
  expiresAt: string;
  url: string;
};

/** An expiry is not a revision. Never pair a held link with a different group or destination. */
export function matchesCurrentRsvpLink(
  issued: IssuedRsvpLink | null | undefined,
  row:
    | {
        guest_id: string;
        guest_name: string | null;
        guest_phone: string | null;
        active_link_id: string | null;
        link_active: boolean;
        link_expires_at: string | null;
      }
    | null
    | undefined,
  nowMs = Date.now(),
): boolean {
  if (
    !issued?.linkId ||
    !row?.link_active ||
    !row.link_expires_at ||
    issued.linkId !== row.active_link_id ||
    issued.issuedForGuestId !== row.guest_id ||
    issued.guestName !== row.guest_name ||
    issued.phone !== row.guest_phone
  )
    return false;
  const expiryMs = Date.parse(issued.expiresAt);
  return Number.isFinite(expiryMs) && expiryMs > nowMs && issued.expiresAt === row.link_expires_at;
}

/** Wake the open draft when its earliest in-memory RSVP link expires. */
export function nextCampaignLinkExpiryDelay(
  links: readonly { expiresAt: string }[],
  nowMs = Date.now(),
): number | null {
  let nextExpiry = Infinity;
  for (const link of links) {
    const expiresAt = Date.parse(link.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt > nowMs && expiresAt < nextExpiry) {
      nextExpiry = expiresAt;
    }
  }
  return Number.isFinite(nextExpiry) ? Math.min(nextExpiry - nowMs + 1, 2_147_483_647) : null;
}

const TOKENS = {
  $שם_פרטי: "firstName",
  $שמות_הזוג: "coupleNames",
  $תאריך_החתונה: "weddingDate",
  $שם_האולם: "venueName",
  $קישור: "rsvpLink",
} as const;

const CAMPAIGN_TOKEN_PATTERN = /\$[\p{L}\p{N}_]+/gu;
const SAMPLE_RSVP_LINK = "[קישור אישי ייווצר בעת שליחה]";

type CampaignToken = keyof typeof TOKENS;
export const campaignVariableOptions = (Object.keys(TOKENS) as CampaignToken[]).map((token) => ({
  token,
  label: token.slice(1).replaceAll("_", " "),
}));

// The editor accepts spaces. Keep one canonical syntax in the RPC, review and queue.
export function campaignEditorTemplate(input: string): string {
  return input.replace(
    /\$(\p{L}+)[\p{Zs}\t]+(\p{L}+)(?![\p{L}\p{N}_])/gu,
    (raw, first: string, second: string) => {
      const token = "$" + first + "_" + second;
      return Object.hasOwn(TOKENS, token) ? token : raw;
    },
  );
}

export function campaignVariableInsertion(
  input: string,
  start: number,
  end: number,
  token: CampaignToken,
) {
  const before = input.slice(0, start).replace(/\$$/u, "");
  const after = input.slice(end);
  const prefix = before + (/[\p{L}\p{N}_,.!?:;]$/u.test(before) ? " " : "") + token;
  const space = /^[\p{L}\p{N}_]/u.test(after) ? " " : "";
  return { value: prefix + space + after, cursor: prefix.length };
}

export const normalizeCampaignFirstName = normalizeRecipientFirstName;

export function campaignTemplateTokens(template: string): string[] {
  return [...template.matchAll(CAMPAIGN_TOKEN_PATTERN)].map((match) => match[0]);
}

// Shared fields may be interpolated into every recipient's message. Issued URLs
// are supplied separately by the per-guest link flow, never by these fields.
export function containsPersonalRsvpLink(...fields: string[]): boolean {
  return fields.some(
    (value) =>
      /(?:\/|%2f)rsvp(?:\/|%2f)\S+/i.test(value) ||
      /(?:^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?:[^A-Za-z0-9_-]|$)/.test(value),
  );
}

export const PERSONAL_LINK_ERROR =
  "הסירו את הקישור האישי או הקוד מהפרטים המשותפים. השתמשו במשתנה $קישור בנוסח ההודעה.";

const israelClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jerusalem",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Resolve an Israeli wall minute only when it occurs exactly once. */
export function plannedCampaignInstant(local: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return null;
  const naive = Date.parse(local + ":00Z");
  if (!Number.isFinite(naive)) return null;
  const candidates = [2, 3]
    .map((offset) => naive - offset * 3_600_000)
    .filter((instant) => israelClock.format(instant).replace(" ", "T") === local);
  return candidates.length === 1 ? candidates[0] : null;
}

export function matchesCampaignSelection(
  candidate: CampaignCandidate,
  selection: CampaignSelection,
): boolean {
  switch (selection.kind) {
    case "all":
      return true;
    case "category":
      return candidate.category === selection.value;
    case "side":
      return candidate.side === selection.value;
    case "not_sent":
      return (
        candidate.lastInvitationSentAt === null &&
        !selection.previousInvitations?.has(candidate.guestId)
      );
    case "awaiting_only":
    case "unanswered":
      return (
        candidate.rsvpStatus === null ||
        candidate.rsvpStatus === "awaiting" ||
        (selection.kind === "unanswered" && candidate.rsvpStatus === "partial")
      );
    case "manual":
      return (
        selection.guestIds.has(candidate.guestId) &&
        (!selection.filter || matchesCampaignSelection(candidate, selection.filter))
      );
  }
}

/** Produces an in-memory preview only. It does not issue links, schedule, queue or send. */
export function prepareCampaignPreview(
  candidates: readonly CampaignCandidate[],
  selection: CampaignSelection,
  template: string,
  variables: CampaignVariables,
  options: { linkMode?: "issued" | "placeholder" } = {},
): RecipientPreview[] {
  const selected = candidates.filter((candidate) => matchesCampaignSelection(candidate, selection));
  return prepareSelectedCampaignPreview(selected, template, variables, options).map(
    (row, index) => ({
      ...row,
      fullName: selected[index].fullName,
    }),
  );
}

/** The worker only needs the destination, greeting and link once groups have been selected. */
export function prepareSelectedCampaignPreview(
  selected: readonly SelectedCampaignRecipient[],
  template: string,
  variables: CampaignVariables,
  options: { linkMode?: "issued" | "placeholder"; includeParameters?: boolean } = {},
): (Omit<RecipientPreview, "fullName"> & { parameters?: readonly string[] })[] {
  if (!template.trim()) throw new Error("יש להזין תוכן הודעה");
  if (
    containsPersonalRsvpLink(
      template,
      variables.venueName,
      variables.coupleNames,
      variables.weddingDate,
    )
  ) {
    throw new Error(PERSONAL_LINK_ERROR);
  }
  const tokens = campaignTemplateTokens(template);
  const unknownTokens = tokens.filter((token) => !(token in TOKENS));
  if (unknownTokens.length) throw new Error(`משתנה הודעה לא מוכר: ${unknownTokens[0]}`);
  const weddingDate = variables.weddingDate.trim();
  if (
    tokens.includes("$תאריך_החתונה") &&
    weddingDate &&
    (!/^\d{2}\/\d{2}\/\d{4}$/.test(weddingDate) ||
      !isCampaignDate(weddingDate.split("/").reverse().join("-")))
  )
    throw new Error("תאריך החתונה אינו תקין. בחרו תאריך קיים בלוח השנה.");

  const seenGuests = new Set<string>();
  const selectedWithPhones = selected.map((candidate) => {
    if (seenGuests.has(candidate.guestId)) throw new Error("רשימת הנמענים מכילה קבוצת הזמנה כפולה");
    seenGuests.add(candidate.guestId);
    return {
      candidate,
      normalizedPhone: candidate.phone ? normalizePhone(candidate.phone) : null,
    };
  });
  const phoneCounts = new Map<string, number>();
  for (const { normalizedPhone } of selectedWithPhones) {
    if (normalizedPhone) {
      phoneCounts.set(normalizedPhone, (phoneCounts.get(normalizedPhone) ?? 0) + 1);
    }
  }

  const needsFirstName = tokens.includes("$שם_פרטי");
  return selectedWithPhones.map(({ candidate, normalizedPhone }) => {
    const firstName = normalizeCampaignFirstName(candidate.firstName) ?? "";
    const problems: RecipientPreview["problems"][number][] = [];
    if (!normalizedPhone) problems.push("invalid_phone");
    else if ((phoneCounts.get(normalizedPhone) ?? 0) > 1) problems.push("duplicate_phone");
    if (needsFirstName && !firstName) problems.push("missing_name");
    const issuedLink =
      candidate.rsvpLink?.issuedForGuestId === candidate.guestId ? candidate.rsvpLink.url : null;
    const previewLink = options.linkMode === "placeholder" ? SAMPLE_RSVP_LINK : issuedLink;
    if (!previewLink) problems.push("missing_link");

    const values: Record<(typeof TOKENS)[keyof typeof TOKENS], string> = {
      firstName,
      coupleNames: variables.coupleNames.trim(),
      weddingDate,
      venueName: variables.venueName.trim(),
      rsvpLink: previewLink ?? "",
    };
    for (const [token, field] of Object.entries(TOKENS)) {
      if (template.includes(token) && !values[field as keyof typeof values]) {
        if (field !== "firstName" && field !== "rsvpLink") {
          problems.push("missing_variable");
          break;
        }
      }
    }
    // Only the worker needs the original values. Never parse them back out of
    // the rendered message or add personal parameters to a preview placeholder.
    const parameters: string[] | undefined =
      options.includeParameters && options.linkMode !== "placeholder" && !problems.length
        ? []
        : undefined;
    const message = problems.length
      ? null
      : template.replace(CAMPAIGN_TOKEN_PATTERN, (token) => {
          const value = values[TOKENS[token as keyof typeof TOKENS]];
          parameters?.push(value);
          return value;
        });
    return {
      guestId: candidate.guestId,
      normalizedPhone,
      message,
      ...(parameters ? { parameters } : {}),
      problems,
    };
  });
}
