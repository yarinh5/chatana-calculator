import assert from "node:assert/strict";
import { test } from "node:test";
import { groupAdminSubscriptions } from "../src/lib/admin-subscriptions.ts";

test("keeps each event and subscription when an owner has multiple weddings", () => {
  const second = {
    id: "event-b",
    owner_id: "owner-a",
    event_name: "חתונת תמר",
    wedding_date: "2028-09-02",
    subscriptions: { id: "sub-b", plan: "premium" },
  };
  const first = {
    id: "event-a",
    owner_id: "owner-a",
    event_name: "חתונת אדם",
    wedding_date: "2027-06-12",
    subscriptions: [{ id: "sub-a", plan: "trial" }],
  };
  const other = {
    id: "event-c",
    owner_id: "owner-b",
    event_name: "חתונת נועה",
    wedding_date: null,
    subscriptions: null,
  };
  const grouped = groupAdminSubscriptions([second, other, first]);
  assert.deepEqual(
    grouped["owner-a"].map(({ eventId, subscription }) => [eventId, subscription?.id]),
    [
      ["event-a", "sub-a"],
      ["event-b", "sub-b"],
    ],
  );
  assert.deepEqual(grouped["owner-b"], [
    { eventId: "event-c", eventName: "חתונת נועה", weddingDate: null, subscription: null },
  ]);
});
