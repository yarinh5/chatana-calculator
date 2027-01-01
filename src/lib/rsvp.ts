import type { Database } from "@/integrations/supabase/types";
import { normalizePhone } from "./contact-import.ts";
import { formatGuestRate } from "./guest-domain.ts";
import { containsPersonalRsvpLink } from "./rsvp-campaign.ts";

export type RsvpStatus = Database["public"]["Enums"]["rsvp_status"];

export type RsvpRow =
  Database["public"]["Functions"]["list_workspace_rsvps_with_link_id"]["Returns"][number];

export const RSVP_DATE_CONFLICT =
  "מועד האירוע השתנה או נמצא בעדכון. לא הופק קישור חדש. רעננו ובדקו את התאריך לפני הפקה מחדש.";

export const RSVP_LINK_CONFLICT =
  "הקישור או פרטי הקבוצה השתנו, או שמתבצע עדכון במקביל. בדקו את הפרטים לפני ניסיון נוסף.";

export type PublicRsvp = Database["public"]["Functions"]["get_public_rsvp"]["Returns"][number];

export type RsvpReplyDraft = {
  status: RsvpStatus;
  confirmedCount: number | null;
  note: string;
  dietaryNotes: string;
};

export function rsvpReplyDraft(
  row: Pick<PublicRsvp, "status" | "confirmed_count" | "note" | "dietary_notes">,
): RsvpReplyDraft {
  return {
    status: row.status,
    confirmedCount: row.confirmed_count ?? null,
    note: row.note ?? "",
    dietaryNotes: row.dietary_notes ?? "",
  };
}

// Both forms compare only the answer they saw. Contact timestamps and tokens
// are not reply data. The public form treats all unanswered states alike.
export function expectedRsvpReply(row: RsvpRow | PublicRsvp, collectDietary: boolean) {
  return {
    group_size: row.group_size,
    status: !("guest_id" in row) && row.confirmed_count == null ? null : row.status,
    confirmed_count: row.confirmed_count ?? null,
    note: row.note ?? null,
    rsvp_collect_dietary: collectDietary,
    dietary_notes: collectDietary ? (row.dietary_notes ?? null) : null,
  };
}

type VisibleReply = ReturnType<typeof expectedRsvpReply>;

// Both writers turn a blank (Postgres btrim) string into null and otherwise
// keep it verbatim. Tabs and line breaks are part of the reply.
const storedNote = (text: string) => (/^ *$/u.test(text) ? null : text);

// Without an acknowledgement, unchanged data cannot prove a write. After
// acknowledgement the other writer may already have restored the old answer.
export function verifyRsvpReply(
  before: VisibleReply,
  draft: RsvpReplyDraft,
  current: VisibleReply,
  acknowledgement: "unknown" | "saved" = "unknown",
) {
  if (
    before.group_size !== current.group_size ||
    before.rsvp_collect_dietary !== current.rsvp_collect_dietary
  )
    return "conflict";
  if (
    acknowledgement === "unknown" &&
    before.status === current.status &&
    before.confirmed_count === current.confirmed_count &&
    before.note === current.note &&
    before.dietary_notes === current.dietary_notes
  )
    return "unchanged";
  return current.status === draft.status &&
    current.confirmed_count ===
      getConfirmedCountForStatus(draft.status, before.group_size, draft.confirmedCount) &&
    current.note === storedNote(draft.note) &&
    current.dietary_notes === (before.rsvp_collect_dietary ? storedNote(draft.dietaryNotes) : null)
    ? "verified"
    : "conflict";
}

export const RSVP_UNCHANGED = "לא זיהינו שינוי בתשובה השמורה. בדקו את הפרטים לפני שמירה נוספת.";

export const RSVP_STATUSES: RsvpStatus[] = [
  "not_sent",
  "sent",
  "awaiting_response",
  "confirmed",
  "declined",
  "partially_confirmed",
];

export const RSVP_STATUS_LABELS: Record<RsvpStatus, string> = {
  not_sent: "טרם נשלח",
  sent: "נשלחה הזמנה",
  awaiting_response: "ממתינים לתשובה",
  confirmed: "אישרו",
  declined: "לא מגיעים",
  partially_confirmed: "אישרו חלקית",
};

export const RSVP_STATUS_VARIANTS: Record<RsvpStatus, string> = {
  not_sent: "bg-secondary text-muted-foreground ring-border",
  sent: "bg-blue-50 text-blue-700 ring-blue-200",
  awaiting_response: "bg-gold/15 text-foreground ring-gold/40",
  confirmed: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  declined: "bg-destructive/10 text-destructive ring-destructive/25",
  partially_confirmed: "bg-amber-50 text-amber-800 ring-amber-200",
};

export function formatRsvpDate(value: string | null | undefined) {
  if (!value) return "—";
  return new Intl.DateTimeFormat("he-IL", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

export function formatWeddingDate(value: string | null | undefined) {
  if (!value) return "תאריך יעודכן בהמשך";
  return new Intl.DateTimeFormat("he-IL", {
    // A database DATE is a calendar day, independent of the guest's time zone.
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(value));
}

export function getConfirmedCountForStatus(
  status: RsvpStatus,
  groupSize: number,
  count: number | null | undefined,
) {
  if (status === "confirmed") return groupSize;
  if (status === "declined") return 0;
  if (status === "partially_confirmed") return count ?? 1;
  return null;
}

export function isUnansweredRsvp(status: RsvpStatus) {
  return status === "not_sent" || status === "sent" || status === "awaiting_response";
}

export function validateConfirmedCount(
  status: RsvpStatus,
  groupSize: number,
  count: number | null,
) {
  if (status === "confirmed" || status === "declined") return null;
  if (isUnansweredRsvp(status)) return null;
  if (groupSize <= 1) return "אישור חלקי אפשרי רק לקבוצה של שני מוזמנים ומעלה";
  if (count === null || !Number.isInteger(count) || count <= 0 || count >= groupSize) {
    return `באישור חלקי יש לבחור מספר שלם בין 1 ל-${groupSize - 1}`;
  }
  return null;
}

export type RsvpStatsInput = Pick<RsvpRow, "group_size" | "status" | "confirmed_count">;

/** Guest lists and replies refresh independently. Never infer extra confirmations across versions. */
export function rsvpMatchesGroup(
  groupSize: number,
  answer: { group_size: number; status: RsvpStatus; confirmed_count: number | null },
): boolean {
  const { group_size, status, confirmed_count } = answer;
  return (
    Number.isSafeInteger(groupSize) &&
    groupSize > 0 &&
    group_size === groupSize &&
    RSVP_STATUSES.includes(status) &&
    validateConfirmedCount(status, groupSize, confirmed_count) === null &&
    confirmed_count === getConfirmedCountForStatus(status, groupSize, confirmed_count)
  );
}

export function calculateRsvpStats(rows: readonly RsvpStatsInput[]) {
  const invited = rows.reduce((sum, row) => sum + (row.group_size || 0), 0);
  const confirmed = rows.reduce((sum, row) => sum + (row.confirmed_count ?? 0), 0);
  const declined = rows.reduce((sum, row) => {
    if (row.status === "declined") return sum + row.group_size;
    if (row.status === "partially_confirmed") {
      return sum + Math.max(row.group_size - (row.confirmed_count ?? 0), 0);
    }
    return sum;
  }, 0);
  const awaiting = rows.reduce((sum, row) => {
    if (isUnansweredRsvp(row.status)) {
      return sum + row.group_size;
    }
    return sum;
  }, 0);
  const partialGroups = rows.filter((row) => row.status === "partially_confirmed").length;
  const respondedGroups = rows.filter((row) =>
    ["confirmed", "declined", "partially_confirmed"].includes(row.status),
  ).length;
  const responseRate = rows.length ? Math.round((respondedGroups / rows.length) * 100) : 0;

  return {
    invited,
    confirmed,
    declined,
    awaiting,
    partialGroups,
    responseRate,
    groups: rows.length,
    respondedGroups,
  };
}

export type RsvpStats = ReturnType<typeof calculateRsvpStats>;

export function formatRsvpResponseRate({ groups, respondedGroups, responseRate }: RsvpStats) {
  return groups ? formatGuestRate(respondedGroups, groups, responseRate) : "אין קבוצות";
}

export function normalizePhoneForWhatsapp(phone: string | null | undefined) {
  return normalizePhone(phone ?? "")?.slice(1) ?? null;
}

/** Confirm the same group snapshot that the link mutation checks on the server. */
export function rsvpLinkChangePrompt(
  row: Pick<RsvpRow, "guest_name" | "guest_phone" | "group_size">,
  action: "issue" | "revoke",
) {
  const name = row.guest_name
    ?.replace(/\p{Bidi_Control}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const label = name && !containsPersonalRsvpLink(name) ? name : "קבוצת הזמנה";
  const phone = normalizePhone(row.guest_phone ?? "");
  const contact = phone ? `\u2066${phone}\u2069` : `ללא טלפון תקין · הוזמנו ${row.group_size}`;
  const question =
    action === "revoke"
      ? "לבטל את הקישור הפעיל של הקבוצה?"
      : "יצירת קישור חדש תבטל את הקישור הפעיל של הקבוצה. להמשיך?";
  return `\u2068${label}\u2069 · ${contact}\n${question}`;
}

export function invitationTitle(value: string | null | undefined) {
  const title = value?.trim();
  return title && !containsPersonalRsvpLink(title) ? title : "החתונה שלנו";
}

export function buildWhatsappMessage({
  guestName,
  eventName,
  link,
}: {
  guestName: string;
  eventName?: string | null;
  link: string;
}) {
  const greeting =
    guestName && !containsPersonalRsvpLink(guestName) ? `היי ${guestName} 💍` : "היי 💍";
  const eventText = invitationTitle(eventName);
  return `${greeting}
${eventText}
נשמח שתעדכנו אותנו אם תוכלו להגיע
${link}`;
}
