import type { DeliveryDetail } from "./campaign-review.ts";
import {
  calculateRsvpStats,
  isUnansweredRsvp,
  rsvpMatchesGroup,
  type RsvpRow,
  type RsvpStatsInput,
} from "./rsvp.ts";

export type CampaignReplyRow = Pick<RsvpRow, "guest_id" | "guest_name"> & RsvpStatsInput;

// A reply describes the group's current RSVP from any channel. It does not prove
// delivery or attribution. Never match a removed group by name or phone.
export function campaignReplies(
  details: readonly DeliveryDetail[],
  rows: readonly CampaignReplyRow[],
) {
  const byId = new Map(rows.map((row) => [row.guest_id, row]));
  const known: RsvpStatsInput[] = [];
  const groups = details.map((detail, index) => {
    const row = detail.guestId === null ? undefined : byId.get(detail.guestId);
    const reply = row && rsvpMatchesGroup(row.group_size, row) ? row : null;
    if (reply) known.push(reply);
    const awaiting = !!reply && isUnansweredRsvp(reply.status);
    return {
      ...detail,
      index,
      name: detail.guestId === null ? "קבוצה שנמחקה" : row?.guest_name || "שם הקבוצה אינו זמין",
      status: reply?.status ?? null,
      awaiting,
      canRemind: awaiting && (detail.state === "read" || detail.state === "delivered"),
    };
  });
  const order = new Intl.Collator("he", { numeric: true });
  groups.sort((a, b) => order.compare(a.name, b.name));
  return { groups, stats: calculateRsvpStats(known), unknown: details.length - known.length };
}
