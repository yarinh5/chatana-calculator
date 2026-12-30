import assert from "node:assert/strict";
import test from "node:test";
import { groupGiftLedger, selectLedgerEntries, summarizeGiftMethods } from "./gift-methods.ts";
import { summarizeGifts } from "./gifts.ts";

const group = (id, gift_amount) => ({
  id,
  event_id: "A",
  gift_amount,
  full_name: "קבוצה " + id,
  group_size: 2,
  side: "כלה",
  payment_method: "לא ידוע",
});
const gift = (id, guest_id, amount, payment_method) => ({
  id,
  event_id: "A",
  guest_id,
  amount,
  payment_method,
});
const gifts = [
  gift("01", "a", 1.11, "Bit"),
  gift("02", "a", 2.22, "Bit"),
  gift("03", "b", 1.11, "Bit"),
  gift("04", "a", 3.33, "PayBox"),
  gift("05", "b", 0.01, null),
  gift("06", "c", 0, "מזומן"),
];
const groups = [group("a", 6.66), group("b", 1.12), group("c", 0)];

test("check filtering keeps due date, deposit state, and distinct families independent", () => {
  const check = (id, groupId, amount, due, status = "pending") => ({
    ...gift(id, groupId, amount, "צ'ק"),
    check_due_on: due,
    deposit_status: status,
    member_id: null,
  });
  const rows = [
    check("01", "a", 2.2, "2026-12-31"),
    { ...check("02", "a", 3.14, "2026-12-30"), member_id: "member" },
    check("03", "b", 1.23, null),
    check("04", "a", 8.86, "2027-01-03", "deposited"),
    check("05", "b", 0.01, "2026-02-20"),
    gift("06", "b", 1.33, "PayBox"),
    check("07", "a", 0, null),
  ];
  const { entries } = groupGiftLedger("A", rows, [
    group("a", 14.2),
    { ...group("b", 2.57), full_name: "קבוצה a", side: "חתן" },
  ]);
  const names = new Map([["member", "שרה Cohen"]]);
  const select = (check, extra = {}) =>
    selectLedgerEntries(entries, names, "2026-12-30", {
      search: "",
      side: "",
      method: "",
      check,
      ...extra,
    });
  const ids = (result) => result.entries.map((row) => row.id);
  assert.equal(select("").groups, 2);
  assert.equal(select("").total, 16.77);
  assert.deepEqual(ids(select("pending")), ["05", "02", "01", "03"]);
  assert.deepEqual(ids(select("due")), ["05", "02"]);
  assert.equal(select("due").total, 3.15);
  assert.deepEqual(ids(select("upcoming")), ["01", "04"]);
  assert.deepEqual(ids(select("deposited")), ["04"]);
  assert.deepEqual(ids(select("undated")), ["03"]);
  assert.equal(select("upcoming").groups, 1);
  assert.deepEqual(ids(select("due", { side: "כלה", search: " coHEn " })), ["02"]);
  assert.deepEqual(ids(select("pending", { method: "PayBox" })), []);
  assert.deepEqual(ids(select("", { side: "חתן", method: "PayBox" })), ["06"]);
  assert.equal(select("", { search: "קבוצה a" }).entries.length, 6);
});

test("each gift counts once, each family once per method and once overall", () => {
  const report = groupGiftLedger("A", gifts, groups);
  assert.deepEqual(report.summary, {
    total: 7.78,
    giftedGroups: 2,
    byPaymentMethod: [
      { label: "Bit", total: 4.44, groups: 2, entries: 3 },
      { label: "PayBox", total: 3.33, groups: 1, entries: 1 },
      { label: "לא צוין", total: 0.01, groups: 1, entries: 1 },
    ],
  });
  assert.deepEqual(summarizeGiftMethods("A", gifts), report.summary);
  assert.equal(report.entries.length, 5);
  assert.deepEqual(
    report.entries.filter((g) => g.paymentMethod === "Bit").map((e) => e.amount),
    [2.22, 1.11, 1.11],
  );
  assert.equal(report.entries[0].name, "קבוצה a");
  assert.equal(report.methodByGuest.get("a"), "Bit (3.33 ₪) · PayBox (3.33 ₪)");
  assert.equal(report.methodByGuest.get("b"), "Bit (1.11 ₪) · לא צוין (0.01 ₪)");
  assert.equal(report.methodByGuest.has("c"), false);
  assert.deepEqual(summarizeGiftMethods("A", []), {
    total: 0,
    giftedGroups: 0,
    byPaymentMethod: [],
  });
});

test("a single digital method retains its exact name even across several gifts", () => {
  const rows = [
    gift("01", "a", 0.1, "Bit"),
    gift("02", "a", 0.2, "Bit"),
    gift("03", "b", 0.03, "PayBox"),
  ];
  const report = groupGiftLedger("A", rows, [group("a", 0.3), group("b", 0.03)]);
  assert.deepEqual(
    [...report.methodByGuest],
    [
      ["a", "Bit"],
      ["b", "PayBox"],
    ],
  );
  assert.equal(report.summary.total, 0.33);
});

test("a different event, incomplete groups, a repeated page or malformed row cannot produce gift totals", () => {
  assert.throws(() => groupGiftLedger("B", gifts, groups));
  assert.throws(() =>
    groupGiftLedger("A", gifts, [{ ...groups[0], event_id: "B" }, groups[1], groups[2]]),
  );
  assert.throws(() => groupGiftLedger("A", gifts, groups.slice(0, 1)));
  assert.throws(() => groupGiftLedger("A", gifts, [group("a", 6.65), group("b", 1.13), groups[2]]));
  assert.throws(() => summarizeGiftMethods("A", [gifts[0], gifts[0]]));
  assert.throws(() => summarizeGiftMethods("A", [gifts[1], gifts[0]]));
  for (const amount of [-1, 0.001, Number.MAX_SAFE_INTEGER, NaN, "100", null, Infinity])
    assert.throws(() => summarizeGiftMethods("A", [gift("01", "a", amount, "Bit")]));
  assert.throws(() =>
    summarizeGiftMethods("A", [
      gift("1", "a", 50000000000000, null),
      gift("2", "a", 50000000000000, null),
    ]),
  );
});

test("agora precision remains identical in the ledger, chart and group projection", () => {
  const amount = 10000000000.03;
  const family = group("a", amount);
  const { summary, entries } = groupGiftLedger("A", [gift("1", "a", amount, "העברה")], [family]);
  assert.equal(summary.total, amount);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].amount, amount);
  assert.equal(summarizeGifts([family]).total, amount);
});
