import assert from "node:assert/strict";
import test from "node:test";
import {
  daysUntilWedding,
  israelToday,
  allOverviewRows,
  summarizeInvitationGroups,
  summarizeVendorCounts,
} from "./dashboard-overview.ts";
import { calculateRsvpStats, formatRsvpResponseRate } from "./rsvp.ts";
import { loadCompleteGuestRows } from "./guest-pagination.ts";
import { loadCompleteRsvpRows } from "./rsvp-pagination.ts";
import { summarizeGifts } from "./gifts.ts";
import { recordedArrivals } from "./wedding-day.ts";

test("uses group_size for invited people and row count for invitation groups", () => {
  assert.deepEqual(summarizeInvitationGroups([{ group_size: 2 }, { group_size: 4 }]), {
    groups: 2,
    invited: 6,
  });
  assert.deepEqual(summarizeInvitationGroups([]), { groups: 0, invited: 0 });
});

test("dashboard counts partial and complete arrivals without treating masked groups as absent", () => {
  const group = { group_size: 3, arrived: true, arrived_count: null, can_view_attendance: true };
  const pending = { ...group, arrived: null };
  assert.equal(recordedArrivals([pending]), 0);
  assert.equal(recordedArrivals([group, pending, { ...group, arrived_count: 1 }]), 4);
  assert.equal(recordedArrivals([group, { ...pending, can_view_attendance: false }]), null);
});

test("rejects malformed group sizes instead of displaying a guessed count", () => {
  assert.throws(() => summarizeInvitationGroups([{ group_size: null }]));
  assert.throws(() => summarizeInvitationGroups([{ group_size: 0 }]));
  assert.throws(() => summarizeInvitationGroups([{ group_size: 1.5 }]));
  assert.throws(() =>
    summarizeInvitationGroups([{ group_size: Number.MAX_SAFE_INTEGER }, { group_size: 1 }]),
  );
});

test("combines exact vendor counts without interpreting missing rows as zero", () => {
  assert.deepEqual(summarizeVendorCounts(4, 1, 1), {
    total: 4,
    booked: 1,
    inProgress: 2,
    cancelled: 1,
  });
  assert.deepEqual(summarizeVendorCounts(0, 0, 0), {
    total: 0,
    booked: 0,
    inProgress: 0,
    cancelled: 0,
  });
  assert.throws(() => summarizeVendorCounts(1, 2, 0));
});

test("uses Israel calendar date around UTC midnight and handles past dates", () => {
  assert.equal(israelToday(new Date("2026-06-01T22:30:00Z")), "2026-06-02");
  assert.equal(daysUntilWedding("2026-06-12", "2026-06-02"), 10);
  assert.equal(daysUntilWedding("2026-06-01", "2026-06-02"), -1);
  assert.equal(daysUntilWedding(null, "2026-06-02"), null);
  assert.equal(daysUntilWedding("2026-02-30", "2026-06-02"), null);
});

test("paginates exact RPC rows and fails closed on incomplete or changing counts", async () => {
  const rows = await allOverviewRows(
    async (from) => ({
      data: ["a", "b", "c"].slice(from, from + 2),
      count: 3,
      error: null,
    }),
    2,
  );
  assert.deepEqual(rows, ["a", "b", "c"]);
  await assert.rejects(
    allOverviewRows(async (from) => ({ data: from === 0 ? ["a"] : [], count: 2, error: null }), 2),
    /changed/,
  );
  await assert.rejects(
    allOverviewRows(
      async (from) => ({
        data: from === 0 ? ["a"] : ["b"],
        count: from === 0 ? 2 : 3,
        error: null,
      }),
      1,
    ),
    /changed/,
  );
});

test("RSVP overview needs only count and status fields, without guest contact data", () => {
  const stats = calculateRsvpStats([
    { group_size: 2, status: "partially_confirmed", confirmed_count: 1 },
    { group_size: 3, status: "awaiting_response", confirmed_count: null },
  ]);
  assert.equal(stats.invited, 5);
  assert.equal(stats.confirmed, 1);
  assert.equal(stats.declined, 1);
  assert.equal(stats.awaiting, 3);
});

test("RSVP percentages reserve 0% and 100% for actual group response endpoints", async () => {
  assert.equal(formatRsvpResponseRate(calculateRsvpStats([])), "אין קבוצות");
  for (const [replies, label] of [
    [0, "0%"],
    [1, "פחות מ־1%"],
    [502, "50%"],
    [1002, "מעל 99%"],
    [1003, "100%"],
  ]) {
    const source = Array.from({ length: 1003 }, (_, index) => ({
      guest_id: String(index).padStart(4, "0"),
      group_size: 3,
      status: index < replies ? "partially_confirmed" : "awaiting_response",
      confirmed_count: index < replies ? 1 : null,
    }));
    const rows = await loadCompleteRsvpRows(async (from, to) => ({
      data: source.slice(from, to + 1),
      count: source.length,
      error: null,
    }));
    const stats = calculateRsvpStats(rows);
    assert.equal(stats.respondedGroups, replies);
    assert.equal(stats.awaiting, (source.length - replies) * 3);
    assert.equal(formatRsvpResponseRate(stats), label);
  }
});

test("dashboard aggregates complete ordered guest and RSVP pages", async () => {
  const guests = [
    { id: "a", group_size: 2, gift_amount: 100, side: null, payment_method: null },
    { id: "b", group_size: 1, gift_amount: 200, side: null, payment_method: null },
    { id: "c", group_size: 3, gift_amount: 300, side: null, payment_method: null },
  ];
  const guestRows = await loadCompleteGuestRows(
    async (from, to) => ({
      data: guests.slice(from, to + 1),
      count: guests.length,
      error: null,
    }),
    2,
  );
  assert.deepEqual(summarizeInvitationGroups(guestRows), { groups: 3, invited: 6 });
  assert.equal(summarizeGifts(guestRows).total, 600);

  const rsvps = [
    { guest_id: "a", group_size: 2, status: "confirmed", confirmed_count: 2 },
    { guest_id: "b", group_size: 1, status: "declined", confirmed_count: 0 },
    { guest_id: "c", group_size: 3, status: "awaiting_response", confirmed_count: null },
  ];
  const rsvpRows = await loadCompleteRsvpRows(
    async (from, to) => ({ data: rsvps.slice(from, to + 1), count: rsvps.length, error: null }),
    2,
  );
  assert.equal(calculateRsvpStats(rsvpRows).invited, 6);
  assert.equal(calculateRsvpStats(rsvpRows).confirmed, 2);
});

test("dashboard refuses overlapping guest and RSVP pages before computing totals", async () => {
  const page = async (from) => ({
    data: from === 0 ? [{ id: "a" }, { id: "b" }] : [{ id: "b" }, { id: "c" }],
    count: 4,
    error: null,
  });
  await assert.rejects(loadCompleteGuestRows(page, 2), /stable unique id order/);
  await assert.rejects(
    loadCompleteRsvpRows(
      async (from) => ({
        data:
          from === 0
            ? [{ guest_id: "a" }, { guest_id: "b" }]
            : [{ guest_id: "b" }, { guest_id: "c" }],
        count: 4,
        error: null,
      }),
      2,
    ),
    /stable unique guest order/,
  );
});
