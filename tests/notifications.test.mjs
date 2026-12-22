import assert from "node:assert/strict";
import test from "node:test";
import { summarizeDocumentRequirements } from "../src/lib/document-requirements.ts";
import {
  createNotices,
  DEFAULT_ENABLED_NOTICE_CATEGORIES,
  projectNoticesForDisplay,
  resolvePaymentNoticeTarget,
} from "../src/lib/notifications.ts";

test("temporary category preferences filter cards and unread count without changing read state", () => {
  const notices = createNotices({
    today: "2026-11-27",
    weddingDate: "2026-12-04",
    rsvp: { totalGroups: 10, unansweredGroups: 3 },
    payments: [{ id: "p1", name: "צלם", dueDate: "2026-11-26", dueAmount: 100 }],
  });
  const readIds = new Set(
    notices.filter((item) => item.category === "payment").map((item) => item.id),
  );
  const enabled = new Set(["payment", "rsvp", "wedding"]);
  const initial = projectNoticesForDisplay(notices, enabled, readIds, "all", false);
  assert.equal(initial.unreadCount, 2);
  assert.deepEqual(initial.visible.map((item) => item.category).sort(), ["rsvp", "wedding"]);

  enabled.delete("rsvp");
  const hidden = projectNoticesForDisplay(notices, enabled, readIds, "all", false);
  assert.equal(hidden.unreadCount, 1);
  assert.deepEqual(
    hidden.visible.map((item) => item.category),
    ["wedding"],
  );

  enabled.add("rsvp");
  const restored = projectNoticesForDisplay(notices, enabled, readIds, "payment", true);
  assert.equal(restored.unreadCount, 2);
  assert.deepEqual(
    restored.visible.map((item) => item.category),
    ["payment"],
  );
  assert.equal(readIds.size, 1);
  assert.equal(notices.length, 3);
});

test("only known sources create notices and duplicate source IDs collapse", () => {
  const notices = createNotices({
    today: "2026-11-27",
    weddingDate: "2026-12-04",
    rsvp: { totalGroups: 10, unansweredGroups: 3 },
    payments: [
      { id: "p1", name: "צלם", dueDate: "2026-11-26", dueAmount: 100 },
      { id: "p1", name: "צלם", dueDate: "2026-11-26", dueAmount: 100 },
    ],
  });
  assert.equal(notices.filter((item) => item.category === "payment").length, 1);
  assert.equal(notices.find((item) => item.category === "payment").expenseId, "p1");
  assert.ok(notices.some((item) => item.category === "rsvp"));
  assert.ok(notices.some((item) => item.category === "wedding"));
  assert.equal(notices[0].severity, "urgent");
});

test("payment notice target is scoped to the active workspace and viewing capabilities", () => {
  const eventId = "11111111-1111-4111-8111-111111111111";
  const expenseId = "22222222-2222-4222-8222-222222222222";
  const state = { paymentNotice: { eventId, expenseId } };
  assert.deepEqual(resolvePaymentNoticeTarget(state, eventId, true), {
    requested: true,
    expenseId,
  });
  assert.deepEqual(
    resolvePaymentNoticeTarget(state, "33333333-3333-4333-8333-333333333333", true),
    {
      requested: true,
      expenseId: null,
    },
  );
  assert.deepEqual(resolvePaymentNoticeTarget(state, eventId, false), {
    requested: true,
    expenseId: null,
  });
  assert.deepEqual(
    resolvePaymentNoticeTarget({ paymentNotice: { eventId, expenseId: "bad" } }, eventId, true),
    {
      requested: true,
      expenseId: null,
    },
  );
  assert.deepEqual(resolvePaymentNoticeTarget(null, eventId, true), {
    requested: false,
    expenseId: null,
  });
});

test("unknown, invalid or future data does not become an alert", () => {
  const notices = createNotices({
    today: "2026-11-27",
    weddingDate: "2026-12-31",
    rsvp: null,
    payments: [
      { id: "bad", name: "x", dueDate: "2026-02-30", dueAmount: 10 },
      { id: "far", name: "y", dueDate: "2026-12-10", dueAmount: 10 },
    ],
  });
  assert.deepEqual(notices, []);
  assert.throws(() => createNotices({ today: "2026-11-31" }));
});

test("expired subscription, overdue tasks and missing documents are distinct", () => {
  const notices = createNotices({
    today: "2026-11-27",
    subscription: { status: "premium_expired", expiresAt: "2026-11-20T00:00:00Z" },
    tasks: [
      { id: "a", title: "לבדוק הסעה", dueDate: "2026-11-26", done: false },
      { id: "b", title: "הושלם", dueDate: "2026-11-26", done: true },
    ],
    missingDocuments: 2,
  });
  assert.deepEqual(notices.map((item) => item.category).sort(), [
    "document",
    "subscription",
    "task",
  ]);
  assert.ok(notices.every((item) => item.path.startsWith("/")));
});

test("document alerts follow the current missing set, read state and category preference", () => {
  const notices = (count, key) =>
    createNotices({
      today: "2026-11-27",
      missingDocuments: count,
      documentNoticeKey: key,
    });
  for (const count of [null, undefined, -1, 0, 0.5]) {
    assert.deepEqual(notices(count, null), []);
  }
  const missingVendor = (id) =>
    summarizeDocumentRequirements("event", [{ id, event_id: "event", status: "booked" }], []);
  const { missingCount, noticeKey } = missingVendor("first");
  const first = notices(missingCount, noticeKey);
  assert.equal(first.length, 1);
  assert.equal(first[0].id, `document:missing:${noticeKey}`);
  assert.equal(first[0].path, "/documents");
  assert.match(first[0].detail, /ספק אחד/);
  assert.match(first[0].detail, /חוזה מקושר/);
  assert.match(notices(2, "both")[0].detail, /2 ספקים שנסגרו/);
  const enabled = new Set(DEFAULT_ENABLED_NOTICE_CATEGORIES);
  const read = new Set([first[0].id]);
  const display = (vendorId) => {
    const { missingCount, noticeKey } = missingVendor(vendorId);
    return projectNoticesForDisplay(
      notices(missingCount, noticeKey),
      enabled,
      read,
      "document",
      false,
    );
  };
  assert.equal(display("first").visible.length, 0);
  assert.equal(display("changed").unreadCount, 1);
  assert.equal(display("changed").visible.length, 1);
  enabled.delete("document");
  assert.equal(display("changed").unreadCount, 0);
  assert.equal(display("changed").visible.length, 0);
});

test("active subscription expiry uses the Israeli day at the UTC date boundary", () => {
  const notices = createNotices({
    today: "2026-11-28",
    subscription: { status: "premium_active", expiresAt: "2026-11-28T22:30:00Z" },
  });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].id, "subscription:premium_active:2026-11-29");
  assert.equal(notices[0].detail, "נותר יום אחד לגישה הפעילה.");
  assert.equal(
    createNotices({
      today: "2026-11-29",
      subscription: { status: "premium_active", expiresAt: "2026-11-28T22:30:00Z" },
    })[0].detail,
    "הגישה הפעילה מסתיימת היום.",
  );
  assert.deepEqual(
    createNotices({
      today: "2026-11-28",
      subscription: { status: "premium_active", expiresAt: "invalid" },
    }),
    [],
  );
});
