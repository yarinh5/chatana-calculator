import assert from "node:assert/strict";
import test from "node:test";
import { summarizeDocumentRequirements } from "../src/lib/document-requirements.ts";
import { compareBudget } from "../src/lib/budget-comparison.ts";
import { summarizeActiveSeating } from "../src/lib/seating-overview.ts";
import {
  createNotices,
  DEFAULT_ENABLED_NOTICE_CATEGORIES,
  projectNoticesForDisplay,
  resolvePaymentNoticeTarget,
  resolveSeatingNoticeTarget,
  noticeLinkState,
  resolveTaskNoticeTarget,
  isUnansweredNotice,
} from "../src/lib/notifications.ts";
import { calculateRsvpStats, isUnansweredRsvp } from "../src/lib/rsvp.ts";

test("budget notices compare saved commitments in agorot including one agora over and zero targets", () => {
  const notices = (planAmount, price) =>
    createNotices({
      today: "2026-12-22",
      budget: compareBudget({
        status: "ready",
        data: { planAmount, expenses: [{ id: "a", price, meal_price: null }], settings: null },
      }),
    });
  assert.deepEqual(notices(null, 3), []);
  assert.deepEqual(notices(500, 500), []);
  assert.deepEqual(notices(500, 499), []);
  const [one] = notices(500, 500.01);
  assert.equal(one.path, "/dashboard");
  assert.match(one.id, /^budget:overrun:/);
  assert.match(one.detail, /₪0\.01/);
  assert.doesNotMatch(one.detail, /רשימת המוזמנים/);
  assert.match(notices(0, 1250.5)[0].detail, /₪1,250\.50/);
  assert.notEqual(one.id, notices(500, 501)[0].id);
  assert.equal(
    projectNoticesForDisplay([one], new Set(["payment"]), new Set(), "all", true).visible.length,
    0,
  );
});

test("guest-priced overrun names the shared list used for the projection", () => {
  const budget = compareBudget(
    {
      status: "ready",
      data: {
        planAmount: 800,
        expenses: [{ id: "meal", price: 0, meal_price: 100 }],
        settings: { attendance_rate: 75, reserve: 5 },
      },
    },
    { status: "ready", data: { groups: 1, invited: 5 } },
  );
  const [notice] = createNotices({ today: "2026-12-29", budget });
  assert.match(notice.detail, /₪100\.00/);
  assert.match(notice.detail, /רשימת המוזמנים \(5\)/);
});

test("seating notices distinguish unassigned confirmations from capacity and cancellation conflicts", () => {
  const guests = [
    { id: "a", group_size: 3 },
    { id: "b", group_size: 2 },
  ];
  const responses = [
    { guest_id: "a", group_size: 3, status: "partially_confirmed", confirmed_count: 2 },
    { guest_id: "b", group_size: 2, status: "declined", confirmed_count: 0 },
  ];
  const notices = (assignments, rsvp = responses, capacity = 5) => {
    const plan = {
      tables: [
        {
          id: "t",
          number: 1,
          name: "table",
          shape: "round",
          capacity,
          x: 200,
          y: 200,
          rotation: 0,
        },
      ],
      objects: [],
      assignments: assignments.map(([guestId, count]) => ({
        id: guestId,
        guestId,
        count,
        seatNumber: null,
        memberId: null,
        tableId: "t",
      })),
    };
    const seating = summarizeActiveSeating({ isActive: true, plan }, guests, rsvp);
    return createNotices({ today: "2026-12-22", seating });
  };
  assert.deepEqual(notices([["a", 2]]), []);
  const missing = notices([["a", 1]]);
  assert.equal(missing.length, 1);
  assert.match(missing[0].title, /שאישרו/);
  assert.match(missing[0].detail, /1$/);
  const invited = notices([["a", 1]], null);
  assert.equal(invited[0].title, "מוזמנים ללא שולחן");
  assert.match(invited[0].detail, /4$/);
  const both = notices(
    [
      ["a", 1],
      ["b", 1],
    ],
    responses,
    1,
  );
  assert.equal(both.length, 2);
  assert.ok(both.every((x) => x.path === "/seating" && x.category === "seating"));
  assert.match(both[0].detail, /מעל הקיבולת/);
  assert.match(both[0].detail, /מעבר לאישור/);
  assert.match(both[0].detail, /מקומות חסרים/);
  const eventId = "209187ae-0348-4dd0-878b-10f81cf085f7";
  const other = "15871c5b-394d-44d5-b60e-deba8bd90ca9";
  for (const [notice, focus] of [
    [missing[0], "confirmed"],
    [invited[0], "unassigned"],
    [both[0], "conflicts"],
  ]) {
    const state = noticeLinkState(notice, eventId);
    assert.deepEqual(state, { seatingNotice: { eventId, focus } });
    assert.equal(resolveSeatingNoticeTarget(state, eventId, true, true), focus);
    assert.equal(
      resolveSeatingNoticeTarget(state, eventId, true, false),
      focus === "confirmed" ? null : focus,
    );
    assert.equal(resolveSeatingNoticeTarget(state, eventId, false, true), null);
    assert.equal(resolveSeatingNoticeTarget(state, other, true, true), null);
  }
  for (const state of [
    undefined,
    { seatingNotice: { eventId, focus: "all" } },
    { seatingNotice: null },
  ])
    assert.equal(resolveSeatingNoticeTarget(state, eventId, true, true), null);
  assert.deepEqual(
    projectNoticesForDisplay(both, new Set(["seating"]), new Set([missing[0].id]), "seating", false)
      .visible,
    [both[0]],
  );
});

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

test("notice links only carry destination identifiers and cannot select a different event or stale task", () => {
  const eventId = "88888888-7777-4444-9999-111111111111";
  const taskId = "88888888-7777-4444-9999-222222222222";
  const otherId = "88888888-7777-4444-9999-333333333333";
  const notices = createNotices({
    today: "2026-12-29",
    weddingDate: "2027-01-05",
    tasks: [{ id: taskId, dueDate: "2026-12-25", done: false, title: "פרטי משימה" }],
    payments: [{ id: otherId, dueDate: "2026-12-30", dueAmount: 1, name: "ספק" }],
    rsvp: { totalGroups: 5, unansweredGroups: 2 },
  });
  const link = (category) =>
    noticeLinkState(
      notices.find((n) => n.category === category),
      eventId,
    );
  const tasks = [{ id: otherId }, { id: taskId }];
  assert.deepEqual(link("task"), { taskNotice: { eventId, taskId } });
  assert.deepEqual(resolveTaskNoticeTarget(link("task"), eventId, tasks), {
    requested: true,
    taskId,
  });
  const missing = { requested: true, taskId: null };
  assert.deepEqual(resolveTaskNoticeTarget(link("task"), eventId, [{ id: otherId }]), missing);
  assert.deepEqual(resolveTaskNoticeTarget(link("task"), otherId, tasks), missing);
  assert.deepEqual(resolveTaskNoticeTarget({ taskNotice: null }, eventId, tasks), missing);
  assert.deepEqual(
    resolveTaskNoticeTarget({ taskNotice: { eventId, taskId: "bad" } }, eventId, [{ id: "bad" }]),
    missing,
  );
  assert.deepEqual(resolveTaskNoticeTarget(link("payment"), eventId, tasks), {
    requested: false,
    taskId: null,
  });
  assert.deepEqual(resolvePaymentNoticeTarget(link("payment"), eventId, true), {
    requested: true,
    expenseId: otherId,
  });
  assert.equal(isUnansweredNotice(link("rsvp"), eventId), true);
  assert.equal(isUnansweredNotice(link("rsvp"), null), false);
  assert.equal(isUnansweredNotice(link("rsvp"), otherId), false);
  assert.equal(isUnansweredNotice({ rsvpNotice: { eventId, filter: "all" } }, eventId), false);
  assert.equal(isUnansweredNotice(link("task"), eventId), false);
  assert.equal(link("wedding"), undefined);
});
test("unanswered filter matches the notice count across all response statuses, including partial replies", () => {
  const inputs = [
    "not_sent",
    "sent",
    "awaiting_response",
    "confirmed",
    "partially_confirmed",
    "declined",
  ].map((status) => ({
    status,
    group_size: 2,
    confirmed_count: status === "confirmed" ? 2 : status === "partially_confirmed" ? 1 : 0,
  }));
  const { groups, respondedGroups, awaiting } = calculateRsvpStats(inputs);
  const filtered = inputs.filter((row) => isUnansweredRsvp(row.status));
  assert.deepEqual(
    filtered.map((row) => row.status),
    ["not_sent", "sent", "awaiting_response"],
  );
  assert.equal(filtered.length, groups - respondedGroups);
  assert.equal(awaiting, 6);
});
