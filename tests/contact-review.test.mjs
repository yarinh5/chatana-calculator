import assert from "node:assert/strict";
import test from "node:test";
import { makeContactDraft, readContactDraft } from "../src/lib/contact-import-draft.ts";
import {
  contactDuplicateOptions,
  fromPickedContacts,
  getPendingInvitedContactIndexes,
  inviteContactSelection,
  prepareContactPreview,
  reviewContactSelection,
  rewindContactDecision,
  separateContactNumbers,
  switchContactForPhone,
} from "../src/lib/contact-import.ts";

function expectedReview(matches, eligible, mismatches = []) {
  return { matches, eligible, phoneMismatches: new Set(mismatches) };
}

function sample() {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה לוי", phones: ["050-123-4567"] },
      { fullName: "Lee   Green", phones: ["+972 52 222 2222", "+1 415 555 2671"] },
      { fullName: "דנה   כהן", phones: ["+972501234567"] },
      { fullName: "יעל", phones: ["0531111111"] },
      { fullName: "", phones: ["0541111111"] },
      { fullName: "אורי", phones: [] },
      { fullName: "יובל", phones: ["1234"] },
      { fullName: "דן כהן", phones: ["0581111111", "+972581111111"] },
      { fullName: "שחר", phones: ["0509999999"] },
      { fullName: "רון", phones: ["0541234567"] },
    ],
    [{ id: "existing", phone: "+972531111111" }],
  );
  rows[9].status = "import_unavailable";
  rows[9].notes = "Private notes";
  return rows;
}

test("search preserves original indexes and excludes ambiguous destinations from bulk invites", () => {
  const rows = sample();
  const before = structuredClone(rows);
  const search = (value, filter = "all") =>
    reviewContactSelection(rows, {}, new Set(), value, filter);
  assert.deepEqual(search("  leE gREEN "), expectedReview([1], []));
  assert.deepEqual(search("דנה  כהן"), expectedReview([2], []));
  assert.deepEqual(search("כהן"), expectedReview([2, 7], [7]));
  assert.deepEqual(search("כהן", "undecided"), expectedReview([7], [7]));
  assert.deepEqual(search("כהן", "blocked"), expectedReview([2], []));
  assert.deepEqual(search("+1 415-555-2671"), expectedReview([1], [], [1]));
  assert.deepEqual(search("052-222 2222"), expectedReview([1], []));
  assert.deepEqual(search("+972 50 123-4567"), expectedReview([0, 2], []));
  assert.deepEqual(search("private"), expectedReview([], []));
  assert.deepEqual(search("  "), expectedReview([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [7, 8]));
  assert.deepEqual(rows, before);
});

test("phone search follows the chosen destination across filters without changing it", () => {
  const rows = sample();
  const chosen = { 1: "+14155552671" };
  const search = (query) =>
    reviewContactSelection(rows, { 1: "invite" }, new Set(), query, "invite", undefined, 1, chosen);
  assert.deepEqual(search("001 415-555-2671"), expectedReview([1], []));
  assert.deepEqual(search("052-222-2222"), expectedReview([1], [], [1]));
  assert.deepEqual(search("Lee"), expectedReview([1], []));
  assert.deepEqual(search(""), expectedReview([1], []));
  assert.deepEqual(chosen, { 1: "+14155552671" });
  assert.equal(rows[1].selectedPhone, "+972522222222");
});

test("a search hitting only a rejected number cannot bulk invite a different destination", () => {
  const rows = prepareContactPreview(
    fromPickedContacts([
      { name: ["אור לוי"], tel: ["050222222", "0521234567"] },
      { name: ["אור כהן"], tel: ["+972 50 100 0802", "050-222-222"] },
      { name: ["אור"], tel: ["0502222226", "+972 50 222 2226"] },
    ]),
    [{ id: "existing", phone: "0501000802" }],
  );
  const select = (query) => reviewContactSelection(rows, {}, new Set(), query, "all");
  const number = select("050-222-222");
  assert.deepEqual(number.matches, [0, 1, 2]);
  assert.deepEqual(number.eligible, [2]);
  assert.deepEqual(number.phoneMismatches, new Set([0, 1]));
  assert.deepEqual(select("אור").eligible, [0, 2]);
  assert.deepEqual(select("052-123-4567").eligible, [0]);
  assert.deepEqual(select("+972501000802").phoneMismatches, new Set());
  assert.deepEqual(select("0501000802").matches, [1]);
});

test("searching a valid international dialing prefix keeps equivalent lines selectable", () => {
  const rows = prepareContactPreview(
    [{ fullName: "Alex", phones: ["00441234567891", "+441234567891"] }],
    [],
  );
  assert.deepEqual(
    reviewContactSelection(rows, {}, new Set(), "0", "all"),
    expectedReview([0], [0]),
  );
});

test("a filtered-out duplicate still requires a manual decision for the first row", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "נועה", phones: ["050-111-2222"] },
      { fullName: "נועה שנייה", phones: ["0521112222", "+972 52 111 2222"] },
      { fullName: "מיכל", phones: ["0541112222", "+972 50 111 2222"] },
    ],
    [],
  );
  const result = reviewContactSelection(rows, {}, new Set(), "נועה", "undecided");
  assert.deepEqual(result.matches, [0, 1]);
  assert.deepEqual(result.eligible, [1]);
  assert.deepEqual(inviteContactSelection({}, [], result.eligible).choices, { 1: "invite" });
});

test("choosing a shared phone's other name needs a new decision and preserves separate undo", () => {
  const rows = sample();
  const before = structuredClone(rows);
  const { replacements: options } = contactDuplicateOptions(
    rows,
    new Map(),
    new Set(),
    new Set(),
    { 0: "invite" },
    {},
  );
  assert.deepEqual([...options], [[2, { previous: 0, phone: "+972501234567" }]]);
  const next = switchContactForPhone(
    rows,
    { 0: "invite", 7: "invite", 8: "invite" },
    [{ index: 0, previous: "maybe" }, { invited: [0, 7] }, { index: 8 }],
    {},
    2,
    options.get(2),
  );
  assert.deepEqual(rows, before);
  assert.equal(next.rows[0].status, "duplicate_import");
  assert.equal(next.rows[0].matchedPhone, "+972501234567");
  assert.equal(next.rows[2].status, "ready");
  assert.equal(next.rows[2].matchedPhone, undefined);
  assert.deepEqual(next.choices, { 7: "invite", 8: "invite" });
  assert.deepEqual(next.history, [{ invited: [7] }, { index: 8 }]);
  assert.deepEqual(getPendingInvitedContactIndexes(next.rows, next.choices, new Set()), [7, 8]);
  assert.deepEqual(reviewContactSelection(next.rows, next.choices, new Set(), "כהן", "undecided"), {
    matches: [2],
    eligible: [],
    phoneMismatches: new Set(),
  });
  const back = contactDuplicateOptions(
    next.rows,
    new Map(),
    new Set(),
    new Set(),
    next.choices,
    next.phones,
  ).replacements.get(0);
  assert.equal(back.previous, 2);
  const original = switchContactForPhone(
    next.rows,
    { ...next.choices, 2: "decline" },
    next.history,
    next.phones,
    0,
    back,
  );
  assert.deepEqual(original.choices, next.choices);
  assert.equal(original.rows[0].status, "ready");
  assert.equal(original.rows[2].status, "duplicate_import");
});

test("shared contacts cannot take over saved, pending, existing or multiple editable groups", () => {
  const a = "+972501234567";
  const b = "+972501234568";
  const c = "+972501234569";
  const contacts = [
    { fullName: "א", phones: [a] },
    { fullName: "ב", phones: [b] },
    { fullName: "ג", phones: [a, b] },
    { fullName: "ד", givenName: "דני", phones: [c, a] },
  ];
  const rows = prepareContactPreview(contacts, []);
  const options = (existing = new Map(), saved = new Set(), pending = new Set()) =>
    contactDuplicateOptions(rows, existing, saved, pending, {}, {}).replacements;
  assert.deepEqual([...options()], [[3, { previous: 0, phone: a }]]);
  assert.equal(options(new Map([[c, null]])).size, 0);
  assert.equal(options(new Map([[a, { id: "existing" }]])).size, 0);
  assert.equal(options(undefined, new Set([0])).size, 0);
  assert.equal(options(undefined, undefined, new Set([0])).size, 0);
  const next = switchContactForPhone(rows, {}, [], {}, 3, options().get(3));
  assert.equal(next.phones[3], a);
  assert.equal(next.rows[3].givenName, "", "Never move a greeting to the other destination");
  assert.equal(options().size, 1);
  const locked = prepareContactPreview(
    [contacts[0], { fullName: "ה", phones: [b, c] }, contacts[3]],
    [{ id: "existing", phone: b }],
  );
  assert.equal(
    contactDuplicateOptions(locked, new Map(), new Set(), new Set(), {}, {}).replacements.size,
    0,
  );
});

test("a shared home line does not displace an invitation on a different mobile", () => {
  const home = "+97233331234",
    first = "+972500123401",
    second = "+972500123402";
  const rows = prepareContactPreview(
    [
      { fullName: "דנה לוי", phones: ["03-3331234", first] },
      { fullName: "גיל לוי", givenName: "שם קודם", phones: [home, second] },
      { fullName: "יובל", phones: ["+972500123403"] },
    ],
    [],
  );
  const choices = { 0: "invite", 2: "maybe" },
    phones = { 0: first };
  const scope = { userId: "owner", eventId: "wedding" };
  const before = structuredClone(rows);
  const { separations, replacements } = contactDuplicateOptions(
    rows,
    new Map(),
    new Set(),
    new Set(),
    choices,
    phones,
  );
  const option = separations.get(1);
  assert.deepEqual(option, { previous: 0, keep: first, alternatives: [home, second] });
  assert.equal(replacements.size, 0);
  assert.equal(separateContactNumbers(rows, phones, 1, option, first), null);
  assert.equal(separateContactNumbers(rows, phones, 1, option, "+972500123499"), null);
  const next = separateContactNumbers(rows, phones, 1, option, second);
  assert.deepEqual(rows, before);
  assert.deepEqual(next.phones, { 0: first, 1: second });
  assert.deepEqual(
    next.rows.map((r) => r.normalizedPhones),
    [[first], [second], ["+972500123403"]],
  );
  assert.equal(next.rows[1].givenName, "");
  assert.equal(next.rows[1].matchedPhone, undefined);
  assert.equal(next.rows[2], rows[2]);
  assert.deepEqual(getPendingInvitedContactIndexes(next.rows, choices, new Set()), [0]);
  const draft = makeContactDraft({
    ...scope,
    ...next,
    choices,
    now: 1000,
    groupSizes: { 0: "3" },
    categoryIds: { 0: "family" },
    sides: { 0: "חתן" },
    requests: new Map(),
    saved: new Set(),
  });
  assert.ok(readContactDraft(draft, scope, 1200));
  assert.equal(draft.rows[0].categoryId, "family");
  assert.equal(draft.rows[1].decision, undefined);
  assert.deepEqual(
    prepareContactPreview(draft.rows, []).map((r) => r.status),
    ["ready", "ready", "ready"],
  );
  const other = separateContactNumbers(rows, phones, 1, option, home);
  assert.deepEqual(
    reviewContactSelection(other.rows, choices, new Set(), "", "undecided").eligible,
    [],
  );
});

test("only one locally editable invitation can be kept and both destinations must be distinct", () => {
  const x = "+972500123411",
    y = "+972500123412",
    z = "+972500123413";
  const a = { fullName: "יעל", phones: [x] },
    b = { fullName: "נועה", phones: [x, y] };
  const opts = ({
    contacts = [a, b],
    saved = [],
    pending = [],
    existing = [],
    choices = { 0: "invite" },
  } = {}) =>
    contactDuplicateOptions(
      prepareContactPreview(contacts, []),
      new Map(existing),
      new Set(saved),
      new Set(pending),
      choices,
      {},
    ).separations;
  assert.deepEqual(opts().get(1), { previous: 0, keep: x, alternatives: [y] });
  for (const input of [
    { saved: [0] },
    { pending: [0] },
    { pending: [1] },
    { saved: [1] },
    { existing: [[x, null]] },
    { existing: [[y, null]] },
    { choices: { 0: "skip" } },
    { choices: {} },
    { contacts: [a, { ...b, phones: [x] }] },
    { contacts: [a, { ...b, fullName: " יעל " }] },
    { contacts: [a, { fullName: "גיל", phones: [z] }, { ...b, phones: [x, y, z] }] },
  ])
    assert.equal(opts(input).size, 0);
});

test("recompute shared numbers after each choice without canceling a different destination", () => {
  const x = "+972501230001";
  const y = "+972501230002";
  const rows = prepareContactPreview(
    [[x, y], [x], [y], [y, x]].map((phones, i) => ({ phones, fullName: "איש קשר " + i })),
    [],
  );
  const options = (contacts, choices, phones) =>
    contactDuplicateOptions(contacts, new Map(), new Set(), new Set(), choices, phones)
      .replacements;
  const original = options(rows, { 0: "invite" }, { 0: y });
  assert.equal(original.has(1), false);
  assert.equal(original.get(3).phone, y);
  const select = options(rows, { 0: "invite" }, { 0: x });
  assert.equal(select.get(3).phone, x);
  const first = switchContactForPhone(rows, { 0: "invite" }, [], { 0: x }, 1, select.get(1));
  const after = options(first.rows, {}, first.phones);
  assert.deepEqual(after.get(3), { previous: 1, phone: x });
  assert.deepEqual(after.get(2), { previous: null, phone: y });
  const second = switchContactForPhone(
    first.rows,
    { 1: "invite" },
    [],
    first.phones,
    2,
    after.get(2),
  );
  assert.deepEqual(second.choices, { 1: "invite" });
  assert.deepEqual(
    second.rows.map((row) => row.status),
    ["duplicate_import", "ready", "ready", "duplicate_import"],
  );
  assert.equal(options(second.rows, second.choices, second.phones).size, 0);
  assert.deepEqual(
    reviewContactSelection(second.rows, second.choices, new Set(), "", "all").eligible,
    [],
  );
});

test("status filters separate unresolved choices from duplicates, existing guests and locked rows", () => {
  const rows = sample();
  const choices = Object.freeze({ 0: "invite", 7: "skip" });
  const locked = new Set([8]);
  const filter = (status) => reviewContactSelection(rows, choices, locked, "", status);
  assert.deepEqual(filter("undecided"), expectedReview([1], []));
  assert.deepEqual(filter("blocked"), expectedReview([2, 3, 4, 5, 6, 9], []));
  assert.deepEqual(filter("invite"), expectedReview([0], []));
  assert.deepEqual(filter("skip"), expectedReview([7], []));
  assert.deepEqual(filter("all").eligible, []);
  assert.deepEqual(locked, new Set([8]));
  for (const decision of ["decline", "maybe"]) {
    assert.deepEqual(reviewContactSelection(rows, { 7: decision }, locked, "כהן", decision), {
      matches: [7],
      eligible: [],
      phoneMismatches: new Set(),
    });
  }
});

test("an empty search result cannot add choices or consume the preceding undo", () => {
  const choices = { 0: "maybe" };
  const history = [{ index: 0, previous: "decline" }];
  const result = reviewContactSelection(sample(), choices, new Set(), "אין התאמה", "all");
  assert.deepEqual(result, expectedReview([], []));
  const next = inviteContactSelection(choices, history, result.eligible);
  assert.deepEqual(next.choices, choices);
  assert.deepEqual(rewindContactDecision(next.choices, next.history, new Set()).choices, {
    0: "decline",
  });
});

test("bulk invites preserve intervening decisions and undo as one step between single edits", () => {
  // The list was reviewed before several rows received explicit decisions.
  const eligible = Object.freeze([0, 1, 2, 3, 4, 5]);
  const choices = Object.freeze({ 0: "invite", 2: "decline", 3: "skip", 5: "maybe" });
  const history = Object.freeze([{ index: 5, previous: "decline" }]);
  const batch = inviteContactSelection(choices, history, eligible);
  assert.deepEqual(batch.choices, { ...choices, 1: "invite", 4: "invite" });
  const repeated = inviteContactSelection(batch.choices, batch.history, eligible);
  assert.deepEqual(repeated.choices, batch.choices);
  assert.deepEqual(
    rewindContactDecision(repeated.choices, repeated.history, new Set()).choices,
    choices,
  );
  const single = rewindContactDecision(
    { ...batch.choices, 4: "maybe" },
    [...batch.history, { index: 4, previous: "invite" }],
    new Set(),
  );
  assert.deepEqual(single.choices, batch.choices);
  const previous = rewindContactDecision(single.choices, single.history, new Set());
  assert.deepEqual(previous.choices, choices);
  assert.deepEqual(rewindContactDecision(previous.choices, previous.history, new Set()).choices, {
    ...choices,
    5: "decline",
  });
});

test("undo never changes contacts saved or pending verification since the batch", () => {
  const batch = inviteContactSelection(
    { 0: "maybe" },
    [{ index: 0, previous: undefined }],
    [1, 4, 6],
  );
  const locked = new Set([1, 6]);
  const partial = rewindContactDecision(batch.choices, batch.history, locked);
  assert.deepEqual(partial.choices, { 0: "maybe", 1: "invite", 6: "invite" });
  assert.deepEqual(rewindContactDecision(partial.choices, partial.history, locked).choices, {
    1: "invite",
    6: "invite",
  });
  const allLocked = rewindContactDecision(batch.choices, batch.history, new Set([1, 4, 6]));
  assert.deepEqual(allLocked.choices, { 1: "invite", 4: "invite", 6: "invite" });
});

test("one bulk decision covers all matching pages, preserving nonmatches and independent batches", () => {
  const rows = prepareContactPreview(
    Array.from({ length: 4000 }, (_, index) => ({
      fullName: index % 2 ? "צד אחד" : "צד שני",
      phones: ["050" + String(index).padStart(7, "0")],
    })),
    [],
  );
  const locked = new Set([999, 2501]);
  const choices = { 99: "decline", 100: "maybe" };
  const selected = reviewContactSelection(rows, choices, locked, "צד אחד", "undecided");
  const expected = Array.from({ length: 2000 }, (_, i) => 2 * i + 1).filter(
    (index) => ![99, 999, 2501].includes(index),
  );
  assert.deepEqual(selected.matches, expected);
  assert.deepEqual(selected.eligible, expected);
  const first = inviteContactSelection(choices, [], selected.eligible);
  assert.deepEqual(first.choices, {
    ...choices,
    ...Object.fromEntries(expected.map((index) => [index, "invite"])),
  });
  const other = reviewContactSelection(rows, first.choices, locked, "צד שני", "undecided");
  const second = inviteContactSelection(first.choices, first.history, other.eligible);
  assert.equal(Object.keys(second.choices).length, rows.length - locked.size);
  const previous = rewindContactDecision(second.choices, second.history, locked);
  assert.deepEqual(previous.choices, first.choices);
  assert.deepEqual(
    rewindContactDecision(previous.choices, previous.history, locked).choices,
    choices,
  );
});
