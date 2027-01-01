import type { RecipientPreview } from "./rsvp-campaign.ts";
import type { CampaignDeliveryStatus } from "./rsvp-campaign-delivery.ts";

export type CampaignOffer = {
  quoteId: string;
  senderSource: "central" | "couple";
  recipientCount: number;
  draftVersion: number;
  scheduledAtMs: number;
  expiresAtMs: number;
  totalMinor: number;
  currency: string;
};

export type CampaignApproval = Pick<
  CampaignOffer,
  "quoteId" | "recipientCount" | "totalMinor" | "currency"
> & { confirmed: true };
export type CampaignStatus = {
  claimed: boolean;
  cancelled: boolean;
  scheduledAtMs: number;
  recipients: number;
  attempts: number;
  counts: Record<CampaignDeliveryStatus, number>;
  // Disjoint subsets of counts.queued. Provider acceptance is not a delivery receipt.
  queuedBreakdown: { scheduled: number; unconfirmed: number; accepted: number };
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const validReviewId = (v: unknown): v is string => typeof v === "string" && uuid.test(v);
export const positiveCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

type Preview = Pick<RecipientPreview, "guestId" | "normalizedPhone" | "message" | "fullName"> & {
  groupSize: number;
};
// Construct in memory only. Neither a pricing request nor a cache key contains the preview.
export function reviewedSelection(rows: readonly Preview[], eventWeddingDate?: string | null) {
  const recipients = rows
    .map(
      ({ guestId, fullName, groupSize, normalizedPhone, message }) =>
        [guestId, fullName, groupSize, normalizedPhone, message] as const,
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // Undefined means an undated message. Null means the organizer saw no event date.
  return JSON.stringify(
    eventWeddingDate === undefined ? recipients : [eventWeddingDate, recipients],
  );
}

export async function previewDigest(snapshot: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(snapshot));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function consentForOffer({
  quoteId,
  recipientCount,
  totalMinor,
  currency,
}: CampaignOffer): CampaignApproval {
  return { confirmed: true, quoteId, recipientCount, totalMinor, currency };
}

export function exactRecord(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}

function validCost(row: Record<string, unknown>) {
  return (
    validReviewId(row.quoteId) &&
    positiveCount(row.recipientCount) &&
    typeof row.totalMinor === "number" &&
    Number.isSafeInteger(row.totalMinor) &&
    row.totalMinor >= 0 &&
    typeof row.currency === "string" &&
    /^[A-Z]{3}$/.test(row.currency)
  );
}

export function validApproval(value: unknown): value is CampaignApproval {
  return (
    exactRecord(value, ["quoteId", "recipientCount", "totalMinor", "currency", "confirmed"]) &&
    value.confirmed === true &&
    validCost(value)
  );
}

export function validCampaignOffer(value: unknown): value is CampaignOffer {
  return (
    exactRecord(value, [
      "quoteId",
      "recipientCount",
      "totalMinor",
      "currency",
      "senderSource",
      "draftVersion",
      "scheduledAtMs",
      "expiresAtMs",
    ]) &&
    validCost(value) &&
    (value.senderSource === "central" || value.senderSource === "couple") &&
    positiveCount(value.draftVersion) &&
    positiveCount(value.scheduledAtMs) &&
    positiveCount(value.expiresAtMs) &&
    value.expiresAtMs <= 8640000000000000 &&
    value.scheduledAtMs < value.expiresAtMs
  );
}
const statuses: CampaignDeliveryStatus[] = [
  "queued",
  "sent",
  "delivered",
  "read",
  "failed",
  "cancelled",
];
export function validCampaignStatus(value: unknown): value is CampaignStatus {
  if (
    !exactRecord(value, [
      "claimed",
      "cancelled",
      "recipients",
      "attempts",
      "counts",
      "queuedBreakdown",
      "scheduledAtMs",
    ]) ||
    typeof value.claimed !== "boolean" ||
    typeof value.cancelled !== "boolean" ||
    !positiveCount(value.recipients) ||
    !positiveCount(value.attempts) ||
    value.attempts < value.recipients ||
    !positiveCount(value.scheduledAtMs) ||
    value.scheduledAtMs > 8640000000000000 ||
    !exactRecord(value.counts, statuses) ||
    !exactRecord(value.queuedBreakdown, ["scheduled", "unconfirmed", "accepted"])
  )
    return false;
  const { scheduled, unconfirmed, accepted } = value.queuedBreakdown;
  if (
    typeof scheduled !== "number" ||
    typeof unconfirmed !== "number" ||
    typeof accepted !== "number" ||
    ![scheduled, unconfirmed, accepted].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    scheduled + unconfirmed + accepted !== value.counts.queued ||
    (value.cancelled && scheduled > 0) ||
    (!value.claimed && (value.cancelled ? value.counts.cancelled : scheduled) !== value.recipients)
  )
    return false;
  let sum = 0;
  for (const n of Object.values(value.counts)) {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return false;
    sum += n;
  }
  return sum === value.recipients;
}

export type CampaignHistoryEntry = Pick<
  CampaignOffer,
  "quoteId" | "draftVersion" | "senderSource"
> & {
  status: CampaignStatus;
  blockedBy: "draft" | "expired" | "access" | "recipients" | null;
};

export const campaignBlockingReasons = {
  draft: "הטיוטה השתנתה. התזמון הקודם לא יבוצע.",
  expired: "חלון הביצוע הסתיים.",
  access: "נדרשים מנוי פעיל והרשאות מתאימות לביצוע.",
  recipients: "פרטי נמען, קישור או תשובה להזמנה השתנו. הקמפיין לא יישלח כל עוד יש אי־התאמה.",
} as const;

export function validCampaignBlock(
  status: CampaignStatus,
  reason: unknown,
): reason is CampaignHistoryEntry["blockedBy"] {
  return (
    reason === null ||
    (!status.claimed &&
      !status.cancelled &&
      typeof reason === "string" &&
      Object.hasOwn(campaignBlockingReasons, reason))
  );
}

// Use the same disjoint categories for the counters and individual rows.
export type DeliveryState =
  Exclude<CampaignDeliveryStatus, "queued"> | keyof CampaignStatus["queuedBreakdown"];
export type DeliveryDetail = {
  guestId: string | null;
  state: DeliveryState;
  attempt: number;
  // An audience mismatch blocks the original schedule, not a provider delivery.
  needsReview?: true;
};
export const deliveryLabels = {
  scheduled: "ממתינות לביצוע",
  unconfirmed: "ללא אישור מהספק",
  accepted: "התקבלו אצל הספק",
  sent: "נשלחו וממתינות למסירה",
  delivered: "נמסרו ללא אישור קריאה",
  read: "נקראו",
  failed: "נכשלו",
  cancelled: "בוטלו",
} satisfies Record<DeliveryState, string>;

export function validDeliveryDetails(value: unknown): value is DeliveryDetail[] {
  if (!Array.isArray(value) || !value.length) return false;
  const seen = new Set<string>();
  const fields = ["guestId", "state", "attempt"];
  const flagged = [...fields, "needsReview"];
  let reviewRequired = false;
  let initialSchedule = true;
  for (const row of value) {
    if (
      !exactRecord(row, row?.needsReview === true ? flagged : fields) ||
      !positiveCount(row.attempt) ||
      typeof row.state !== "string" ||
      !Object.hasOwn(deliveryLabels, row.state)
    )
      return false;
    if (row.needsReview === true) reviewRequired = true;
    if (row.state !== "scheduled" || row.attempt !== 1) initialSchedule = false;
    if (row.guestId === null) continue; // Deleted groups have no public identifier.
    if (!validReviewId(row.guestId) || seen.has(row.guestId)) return false;
    seen.add(row.guestId);
  }
  return !reviewRequired || initialSchedule;
}

export function deliveryCounts(status: CampaignStatus) {
  const { sent, delivered, read, failed, cancelled } = status.counts;
  return { ...status.queuedBreakdown, sent, delivered, read, failed, cancelled };
}

// Receipts and retries can land after history was rendered. Never mix snapshots.
export function matchesDeliverySummary(
  details: DeliveryDetail[],
  status: CampaignStatus,
  blockedBy: CampaignHistoryEntry["blockedBy"] = null,
) {
  if (details.length !== status.recipients) return false;
  if (details.some((row) => row.needsReview) !== (blockedBy === "recipients")) return false;
  const remaining = deliveryCounts(status);
  let attempts = status.attempts;
  for (const { state, attempt } of details) {
    if (--remaining[state] < 0) return false;
    attempts -= attempt;
  }
  return attempts === 0 && Object.values(remaining).every((n) => n === 0);
}

export function campaignHistoryLabel({ status, blockedBy }: CampaignHistoryEntry) {
  if (status.cancelled) return status.claimed ? "המשך הביצוע נעצר" : "בוטל";
  if (blockedBy) return "הביצוע חסום";
  if (!status.claimed) return "ממתין לביצוע";
  if (status.queuedBreakdown.unconfirmed) return "ממתין לאימות מהספק";
  const { counts, recipients } = status;
  if (counts.delivered + counts.read === recipients) return "כל ההודעות נמסרו";
  if (counts.failed === recipients) return "כל ההודעות נכשלו";
  if (counts.failed) return "חלק מההודעות נכשלו";
  return "הביצוע התחיל";
}

// Only the IDs of groups already visible in this workspace's RSVP list.
export function validPreviousInvitations(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(validReviewId) && new Set(value).size === value.length;
}

export function validCampaignHistory(value: unknown): value is CampaignHistoryEntry[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const row of value) {
    if (
      !exactRecord(row, ["quoteId", "draftVersion", "senderSource", "status", "blockedBy"]) ||
      !validReviewId(row.quoteId) ||
      seen.has(row.quoteId) ||
      !positiveCount(row.draftVersion) ||
      (row.senderSource !== "central" && row.senderSource !== "couple") ||
      !validCampaignStatus(row.status) ||
      !validCampaignBlock(row.status, row.blockedBy)
    )
      return false;
    seen.add(row.quoteId);
  }
  return true;
}

// Keep both the currency's minor unit and integers beyond floating-point cent precision.
export function campaignPrice(offer: Pick<CampaignOffer, "totalMinor" | "currency">) {
  const format = new Intl.NumberFormat("he-IL", { style: "currency", currency: offer.currency });
  const decimals = format.resolvedOptions().maximumFractionDigits ?? 0;
  const amount = BigInt(offer.totalMinor);
  const base = 10n ** BigInt(decimals);
  return format
    .formatToParts(amount / base)
    .map(({ type, value }) =>
      type === "fraction" ? (amount % base).toString().padStart(decimals, "0") : value,
    )
    .join("");
}

export const campaignTime = (ms: number) =>
  new Intl.DateTimeFormat("he-IL", {
    timeZone: "Asia/Jerusalem",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(ms);
