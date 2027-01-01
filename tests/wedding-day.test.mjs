import assert from "node:assert/strict";
import { test } from "node:test";
import {
  arrivalPatch,
  receptionSearch,
  receptionSearchResult,
  receptionRsvpLabel,
  receptionResponses,
  receptionSeatWarning,
  receptionSummary,
} from "../src/lib/wedding-day.ts";

const guests = [
  {
    id: "a",
    full_name: "דנה כהן",
    phone: "050-123-4567",
    arrived: true,
    arrived_count: 1,
    group_size: 3,
  },
  {
    id: "b",
    full_name: "אורי לוי",
    phone: "+972541234567",
    arrived: null,
    arrived_count: null,
    group_size: 2,
  },
];

test("reception searches table labels and individual names without using unrelated fields", () => {
  const labels = { a: ["תמר שקד"], b: ["ניר תבור"] };
  const tableNames = { a: ["אורנים כחולים"] };
  const tables = { a: [2, 8], b: [18] };
  for (const term of ["שקד", "תמר שקד", "אורנים", "שולחן אורנים כחולים"]) {
    assert.deepEqual(
      receptionSearchResult(guests, term, 40, tables, labels, tableNames).rows.map((g) => g.id),
      ["a"],
    );
  }
  assert.deepEqual(
    receptionSearchResult(guests, "תבור", 40, undefined, { b: ["ניר תבור"] }).rows.map((g) => g.id),
    ["b"],
  );
  assert.equal(receptionSearchResult(guests, "אורנים", 40, tables).total, 0);
  assert.equal(receptionSearchResult(guests, "#18", 40, tables, labels).rows[0].id, "b");
});

test("reception displays RSVP separately and never treats missing or stale responses as a confirmation", () => {
  const partial = { status: "partially_confirmed", group_size: 4, confirmed_count: 3 };
  assert.equal(receptionRsvpLabel(4, partial), "אישרו חלקית · 3 מתוך 4");
  assert.equal(
    receptionRsvpLabel(4, { ...partial, status: "confirmed", confirmed_count: 4 }),
    "אישרו · 4 מתוך 4",
  );
  assert.equal(
    receptionRsvpLabel(4, { ...partial, status: "declined", confirmed_count: 0 }),
    "לא מגיעים",
  );
  assert.equal(
    receptionRsvpLabel(4, { ...partial, status: "not_sent", confirmed_count: null }),
    "טרם נשלח",
  );
  assert.equal(receptionRsvpLabel(4, undefined), null);
  assert.equal(receptionRsvpLabel(3, partial), null);
  for (const count of [0, null, 2.5, 4, 5])
    assert.equal(receptionRsvpLabel(4, { ...partial, confirmed_count: count }), null);
  assert.equal(receptionRsvpLabel(4, { ...partial, status: "confirmed" }), null);
});

test("partial arrival is bounded by group size and zero means not arrived", () => {
  assert.deepEqual(arrivalPatch(2, 3), { arrived: true, arrived_count: 2 });
  assert.deepEqual(arrivalPatch(0, 3), { arrived: false, arrived_count: 0 });
  assert.throws(() => arrivalPatch(4, 3), /בין 0/);
  assert.throws(() => arrivalPatch(1.5, 3), /בין 0/);
});

test("outstanding confirmations are counted within each group independently of extra arrivals", () => {
  const responses = [
    { guest_id: "a", group_size: 3, status: "partially_confirmed", confirmed_count: 2 },
    { guest_id: "b", group_size: 2, status: "declined", confirmed_count: 0 },
  ];
  const entries = [guests[0], { ...guests[1], arrived: true, arrived_count: 2 }];
  const report = receptionResponses(entries, responses.toReversed());
  assert.deepEqual(report.summary, {
    confirmed: 2,
    confirmedByGuest: new Map([
      ["a", 2],
      ["b", 0],
    ]),
    remaining: 1,
    pending: new Map([["a", 1]]),
  });
  assert.equal(report.labels.get("b"), "לא מגיעים");
  const complete = [{ ...guests[0], arrived_count: null }, guests[1]];
  const unanswered = [
    responses[0],
    { ...responses[1], status: "awaiting_response", confirmed_count: null },
  ];
  assert.deepEqual(receptionResponses(complete, unanswered).summary, {
    confirmed: 2,
    confirmedByGuest: new Map([["a", 2]]),
    remaining: 0,
    pending: new Map(),
  });
});

test("day-of placement compares the entire group's seats to explicit replies, independent of check-in", () => {
  assert.equal(receptionSeatWarning(3, undefined), null);
  assert.equal(receptionSeatWarning(0, 0), null);
  assert.equal(receptionSeatWarning(3, 3), null);
  assert.match(receptionSeatWarning(3, 0), /לא תגיע/);
  assert.equal(receptionSeatWarning(0, 2), "חסרים 2 מקומות למאשרים");
  assert.equal(receptionSeatWarning(2, 3), "חסר מקום אחד למאשרים");
  assert.equal(receptionSeatWarning(3, 2), "מקום אחד יותר ממספר המאשרים");
  assert.equal(receptionSeatWarning(4, 2), "2 מקומות יותר ממספר המאשרים");
});

test("a partial, mismatched or ambiguous snapshot cannot claim nobody is expected", () => {
  const a = { guest_id: "a", group_size: 3, status: "confirmed", confirmed_count: 3 };
  const b = { guest_id: "b", group_size: 2, status: "not_sent", confirmed_count: null };
  for (const rows of [
    [a],
    [a, a],
    [a, { ...b, guest_id: "x" }],
    [a, b, b],
    [{ ...a, group_size: 2 }, b],
    [{ ...a, confirmed_count: null }, b],
    [a, { ...b, confirmed_count: 0 }],
  ]) {
    assert.equal(receptionResponses(guests, rows).summary, null);
  }
  assert.equal(receptionResponses([guests[0], guests[0]], [a, b]).summary, null);
  assert.equal(
    receptionResponses([{ ...guests[0], arrived_count: 4 }, guests[1]], [a, b]).summary,
    null,
  );
  assert.equal(
    receptionResponses(guests, [a, { ...b, group_size: 1 }]).labels.get("a"),
    "אישרו · 3 מתוך 3",
  );
});

test("confirmed gaps filter before pagination, combine with table search and preserve an open card", () => {
  const rows = Array.from({ length: 90 }, (_, i) => ({ ...guests[1], id: String(i) }));
  const expected = new Map([
    ["60", 2],
    ["80", 1],
  ]);
  const search = (term, open) =>
    receptionSearchResult(
      rows,
      term,
      2,
      { 60: [2], 80: [3], 82: [3] },
      undefined,
      undefined,
      open,
      expected,
    );
  assert.deepEqual(
    search("", null).rows.map((g) => g.id),
    ["60", "80"],
  );
  assert.deepEqual(
    search("שולחן 3", "82").rows.map((g) => g.id),
    ["80"],
  );
  assert.equal(search("", "82").rows.at(-1).id, "82");
  assert.equal(search("", "82").total, 3);
});

test("checking in the last match keeps its gift card only for the active search", () => {
  const groups = Array.from({ length: 1003 }, (_, i) => ({
    ...guests[1],
    id: "g" + i,
    full_name: "משפחת " + i,
    phone: null,
  }));
  const target = groups.at(-1);
  target.phone = "+972501234567";
  const answers = groups.map(({ id }) => ({
    guest_id: id,
    group_size: 2,
    status: "confirmed",
    confirmed_count: 2,
  }));
  const search = (term, retain) => {
    const report = receptionResponses(groups, answers).summary;
    const result = receptionSearchResult(
      groups,
      term,
      40,
      { [target.id]: [7] },
      undefined,
      undefined,
      target.id,
      report.pending,
      retain,
    );
    return { ...result, remaining: report.remaining };
  };
  const term = "050-123-4567";
  assert.deepEqual(search(term, false), { rows: [target], total: 1, remaining: 2006 });
  Object.assign(target, arrivalPatch(2, 2));
  assert.deepEqual(search(term, true), { rows: [target], total: 1, remaining: 2004 });
  assert.equal(search(term, false).total, 0);
  assert.equal(search("#7", false).total, 0);
  assert.equal(search("#8", true).total, 0);
  assert.equal(search("משפחת", true).rows.length, 40);
  assert.equal(search("משפחת", true).rows.at(-1).id, target.id);
});

test("reception matches imported international numbers and names with extra spaces", () => {
  const group = { ...guests[1], full_name: "משפחת לוי", phone: "+442079460123" };
  const search = (term) =>
    receptionSearchResult(
      [guests[0], group],
      term,
      40,
      undefined,
      { b: ["תמר שקד"] },
      { b: ["צבעי חורף"] },
    ).rows;
  for (const term of [
    "0044 20 7946 0123",
    "+44 20 7946 0123",
    "משפחת  לוי",
    "תמר  שקד",
    "שולחן צבעי  חורף",
  ]) {
    assert.deepEqual(search(term), [group], term);
  }
  assert.deepEqual(search("001"), []);
});

test("reception search matches name or digits despite phone punctuation", () => {
  assert.deepEqual(
    receptionSearch(guests, "כהן").map((guest) => guest.id),
    ["a"],
  );
  assert.deepEqual(
    receptionSearch(guests, "050123").map((guest) => guest.id),
    ["a"],
  );
  assert.deepEqual(
    receptionSearch(guests, "541234").map((guest) => guest.id),
    ["b"],
  );
  assert.deepEqual(
    receptionSearch(guests, "").map((guest) => guest.id),
    ["a", "b"],
  );
});

test("reception search matches Israeli local and international phone prefixes in both directions", () => {
  const foreign = {
    ...guests[1],
    id: "foreign",
    full_name: "אורח מחו״ל",
    phone: "+120297254123",
  };
  const entries = [...guests, foreign];
  for (const term of ["0541", "0541234567", "+972541", "972541", "00972541"]) {
    assert.deepEqual(
      receptionSearch(entries, term).map((guest) => guest.id),
      ["b"],
      term,
    );
  }
  for (const term of ["+972501", "972501", "00972501"]) {
    assert.deepEqual(
      receptionSearch(entries, term).map((guest) => guest.id),
      ["a"],
      term,
    );
  }
  assert.deepEqual(receptionSearch(entries, "05"), []);
});

test("reception search finds an exact saved table without confusing it with phone search", () => {
  const tables = { a: [2, 7], b: [17] };
  assert.deepEqual(
    receptionSearch(guests, "שולחן 7", 40, tables).map((guest) => guest.id),
    ["a"],
  );
  assert.deepEqual(
    receptionSearch(guests, "#17", 40, tables).map((guest) => guest.id),
    ["b"],
  );
  assert.deepEqual(receptionSearch(guests, "שולחן 7", 40), []);
  assert.deepEqual(
    receptionSearch([{ ...guests[0], full_name: "משפחת שולחן 7" }], "שולחן 7").map(
      (guest) => guest.id,
    ),
    ["a"],
  );
  assert.deepEqual(receptionSearch(guests, "7", 40, tables), []);
  assert.deepEqual(
    receptionSearch(guests, "050123", 40, tables).map((guest) => guest.id),
    ["a"],
  );
});

test("digits in guest names and table labels are not a phone search, even without a layout", () => {
  const entries = [guests[0], { ...guests[1], phone: "+972549998888", full_name: "צוות 123" }];
  const names = { a: ["מוזיקה"], b: ["VIP 123"] };
  const ids = (term, loaded) =>
    receptionSearchResult(
      entries,
      term,
      40,
      loaded ? { a: [1], b: [123] } : undefined,
      undefined,
      loaded ? names : undefined,
    ).rows.map((g) => g.id);
  for (const term of ["שולחן VIP 123", "VIP 123", "#123", "שולחן 123"]) {
    assert.deepEqual(ids(term, true), ["b"], term);
    assert.deepEqual(ids(term, false), [], term);
  }
  assert.deepEqual(ids("צוות 123", true), ["b"]);
  assert.deepEqual(ids("123", true), ["a", "b"], "Bare digits match both phones and literal names");
  for (const term of ["050-123", "+972 (50) 123", "\u200f050 123\u200e"]) {
    assert.deepEqual(ids(term, true), ["a"], term);
  }
});

test("reception search makes matches beyond the first 40 reachable in bounded steps", () => {
  const many = Array.from({ length: 105 }, (_, index) => ({
    ...guests[1],
    id: `guest-${index}`,
    full_name: `משפחת כהן ${index}`,
  }));
  const first = receptionSearchResult(many, "כהן", 40);
  assert.equal(first.total, 105);
  assert.equal(first.rows.length, 40);
  assert.equal(first.rows.at(-1).id, "guest-39");
  const second = receptionSearchResult(many, "כהן", 80);
  assert.equal(second.rows.at(-1).id, "guest-79");
  const last = receptionSearchResult(many, "כהן", 120);
  assert.equal(last.rows.length, 105);
  assert.equal(last.rows.at(-1).id, "guest-104");
  assert.throws(() => receptionSearchResult(many, "", -1), /page size/);
});

test("default reception list retains only the open complete family and keeps its position", () => {
  const complete = { ...guests[0], arrived_count: 3 };
  const other = { ...complete, id: "other", full_name: "קבוצה אחרת" };
  const people = [guests[1], complete, other, { ...guests[0], id: "partial" }];
  const search = (open, limit = 40) =>
    receptionSearchResult(people, "   ", limit, undefined, undefined, undefined, open);
  assert.deepEqual(
    search(null).rows.map((g) => g.id),
    ["b", "partial"],
  );
  assert.deepEqual(
    search("a").rows.map((g) => g.id),
    ["b", "a", "partial"],
  );
  assert.deepEqual(
    search("other").rows.map((g) => g.id),
    ["b", "other", "partial"],
  );
  assert.deepEqual(search("missing"), search(null));
  assert.deepEqual(search("partial"), search(null));
  assert.equal(search("a", 2).total, 3);
  assert.equal(search("a", 2).rows.length, 2);
  assert.deepEqual(search("a").rows[1], complete);
});

test("returning to an open group past the first page uses its id and preserves the row limit", () => {
  const many = Array.from({ length: 105 }, (_, i) => ({
    ...guests[1],
    id: "g" + i,
    full_name: "שולחן 7",
  }));
  const search = (term, limit) => receptionSearchResult(many, term, limit, {}, {}, {}, "g104");
  const first = search("", 40);
  assert.equal(first.total, 105);
  assert.equal(first.rows.length, 40);
  assert.equal(first.rows.at(-1).id, "g104");
  assert.equal(search("", 80).rows.at(-1).id, "g104");
  assert.deepEqual(search("", 120).rows, many);
  assert.deepEqual(search("", 0).rows, []);
  assert.deepEqual(search("שולחן 7", 40).rows, []);
});

test("an open family never gets added to unrelated phone, member or table results", () => {
  const people = [{ ...guests[0], arrived_count: 3 }, guests[1]];
  const search = (term) =>
    receptionSearchResult(
      people,
      term,
      40,
      { a: [1], b: [2] },
      { b: ["דניאל"] },
      { a: ["אורנים"], b: ["פרחים"] },
      "a",
    ).rows.map((g) => g.id);
  for (const query of ["אורי", "054123", "דניאל", "שולחן 2", "פרחים"]) {
    assert.deepEqual(search(query), ["b"], query);
  }
  assert.deepEqual(search("#1"), ["a"]);
  assert.deepEqual(search("לא נמצא"), []);
});

test("arrival totals include partial groups and cannot exceed invited", () => {
  assert.deepEqual(receptionSummary(guests), {
    invited: 5,
    arrived: 1,
    missing: 4,
    partialGroups: 1,
  });
  assert.deepEqual(receptionSummary([{ ...guests[0], arrived_count: 10 }]), {
    invited: 3,
    arrived: 3,
    missing: 0,
    partialGroups: 0,
  });
});
