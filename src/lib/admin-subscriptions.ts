import type { SubscriptionRow } from "./subscription.ts";

export type AdminSubscriptionRecord = {
  eventId: string;
  eventName: string;
  weddingDate: string | null;
  subscription: SubscriptionRow | null;
};

export type AdminEventSubscriptionRow = {
  id: string;
  owner_id: string;
  event_name: string;
  wedding_date: string | null;
  subscriptions: SubscriptionRow | SubscriptionRow[] | null;
};

/** Keep every wedding visible when one owner has more than one event. */
export function groupAdminSubscriptions(
  rows: readonly AdminEventSubscriptionRow[],
): Record<string, AdminSubscriptionRecord[]> {
  const grouped: Record<string, AdminSubscriptionRecord[]> = {};
  for (const row of rows) {
    const subscription = Array.isArray(row.subscriptions)
      ? (row.subscriptions[0] ?? null)
      : row.subscriptions;
    (grouped[row.owner_id] ??= []).push({
      eventId: row.id,
      eventName: row.event_name,
      weddingDate: row.wedding_date,
      subscription,
    });
  }
  for (const events of Object.values(grouped)) {
    events.sort(
      (a, b) => a.eventName.localeCompare(b.eventName, "he") || a.eventId.localeCompare(b.eventId),
    );
  }
  return grouped;
}
