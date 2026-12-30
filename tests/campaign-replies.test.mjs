import assert from "node:assert/strict";
import { test } from "node:test";
import { campaignReplies } from "../src/lib/campaign-replies.ts";

const delivery = (guestId, state) => ({ guestId, state, attempt: 1 });
function group(guest_id, status, confirmed_count = null) {
  return { guest_id, guest_name: "שם משותף", status, group_size: 3, confirmed_count };
}

test("campaign replies count only intended groups and never infer an answer from delivery", () => {
  const { groups, stats, unknown } = campaignReplies(
    [
      delivery("a", "read"),
      delivery("b", "failed"),
      delivery("c", "delivered"),
      delivery("d", "sent"),
    ],
    [
      group("outside", "confirmed", 3),
      group("d", "declined", 0),
      group("a", "not_sent"),
      group("b", "confirmed", 3),
      group("c", "partially_confirmed", 2),
    ],
  );
  assert.equal(stats.groups, 4);
  assert.equal(stats.respondedGroups, 3);
  assert.equal(stats.responseRate, 75);
  assert.equal(stats.confirmed, 5);
  assert.equal(stats.partialGroups, 1);
  assert.equal(unknown, 0);
  assert.deepEqual(
    groups.filter((g) => g.canRemind).map((g) => g.guestId),
    ["a"],
  );
});

test("unavailable, invalid and deleted groups are neither pending nor counted in the response denominator", () => {
  const { groups, stats, unknown } = campaignReplies(
    [delivery(null, "read"), delivery("removed", "delivered"), delivery("bad", "delivered")],
    [group("replacement", "sent"), group("bad", "partially_confirmed", 3)],
  );
  assert.equal(stats.groups, 0);
  assert.equal(unknown, 3);
  assert.ok(groups.every((row) => row.status === null && !row.awaiting && !row.canRemind));
});

test("only verified delivery plus an unanswered group qualifies for a reminder", () => {
  const states = [
    "scheduled",
    "unconfirmed",
    "accepted",
    "sent",
    "delivered",
    "read",
    "failed",
    "cancelled",
  ];
  for (const status of ["not_sent", "sent", "awaiting_response"]) {
    const { groups, stats } = campaignReplies(
      states.map((state) => delivery(state, state)),
      states.map((state) => group(state, status)),
    );
    assert.deepEqual(
      groups
        .filter((g) => g.canRemind)
        .map((g) => g.state)
        .sort(),
      ["delivered", "read"],
    );
    assert.equal(stats.respondedGroups, 0);
  }
});
