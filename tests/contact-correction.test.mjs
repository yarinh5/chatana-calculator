import assert from "node:assert/strict";
import test from "node:test";
import {
  canCorrectContact,
  contactGreetingSuggestion,
  correctContactPreview,
  getPendingInvitedContactIndexes,
  inviteContactSelection,
  parseContactCsv,
  prepareContactPreview,
  reviewContactSelection,
} from "../src/lib/contact-import.ts";
import { makeContactDraft, readContactDraft } from "../src/lib/contact-import-draft.ts";
import { contactImportPayload } from "../src/lib/contact-import-request.ts";

const input = { fullName: "נועה לוי", phone: "050-123-4567" };

test("a correction needs a visible name and keeps a surname-only greeting empty through resume", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "\u200f", phones: ["0501112221"] },
      ...parseContactCsv("First Name,Last Name,Phone\n,כהן,"),
    ],
    [],
  );
  assert.deepEqual(correctContactPreview(rows, 0, { ...input, fullName: "\u2067 \u2069" }, []), {
    ok: false,
    reason: "missing_name",
  });
  const name = correctContactPreview(rows, 0, { ...input, fullName: "\u200fנועה לוי\u200f" }, []);
  const number = correctContactPreview(rows, 1, input, []);
  assert.ok(name.ok && number.ok);
  assert.equal(name.row.fullName, input.fullName);
  assert.equal(number.row.fullName, "כהן");
  assert.equal(contactGreetingSuggestion(number.row), "");
  const scope = { eventId: "event", userId: "user" };
  const draft = makeContactDraft({
    ...scope,
    now: 1000,
    rows: [name.row, number.row],
    choices: { 0: "invite", 1: "invite" },
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  const restored = prepareContactPreview(readContactDraft(draft, scope, 1001).rows, []);
  assert.deepEqual(restored.map(contactGreetingSuggestion), ["נועה", ""]);
  assert.equal(contactImportPayload({}, restored[1].givenName)._first_name, null);
  assert.equal(contactGreetingSuggestion({ ...restored[1], givenName: "יעל" }), "יעל");
});

test("only incomplete rows can be corrected, including when a missing name hides a guest match", () => {
  const guests = [{ id: "guest", phone: "+972521111111" }];
  const rows = prepareContactPreview(
    [
      { fullName: "יעל", phones: ["0531111111"] },
      { fullName: "יעל לוי", phones: ["+972531111111"] },
      { fullName: "שי", phones: ["0521111111"] },
      { fullName: "", phones: ["0521111111"] },
    ],
    guests,
  );
  rows.push({ ...rows[0], status: "import_unavailable" });
  const before = structuredClone(rows);
  rows.forEach((row, index) => {
    assert.equal(canCorrectContact(row), false);
    assert.equal(correctContactPreview(rows, index, input, guests).ok, false);
  });
  assert.deepEqual(correctContactPreview(rows, rows.length, input, guests), {
    ok: false,
    reason: "locked",
  });
  assert.deepEqual(rows, before);
});

test("filling a missing name keeps the selected contact's numbers and local photo", () => {
  const photo = new Blob(["image"], { type: "image/png" });
  const phones = ["052-111-1111", "+1 415 555 2671"];
  const rows = prepareContactPreview([{ fullName: "", phones, photo }], []);
  assert.ok(canCorrectContact(rows[0]));
  const result = correctContactPreview(rows, 0, input, []);
  assert.ok(result.ok);
  assert.equal(result.row.fullName, input.fullName);
  assert.equal(result.row.status, "ready");
  assert.equal(result.row.photo, photo);
  assert.deepEqual(result.row.phones, phones);
  assert.deepEqual(result.row.normalizedPhones, ["+972521111111", "+14155552671"]);
  assert.equal(result.row.selectedPhone, "+972521111111");
  assert.equal(rows[0].fullName, "");
  assert.deepEqual(reviewContactSelection([result.row], {}, new Set(), "", "undecided"), {
    matches: [0],
    eligible: [],
    phoneMismatches: new Set(),
  });
});

test("a new destination keeps the person's name but cannot inherit an old RSVP greeting", () => {
  for (const phones of [[], ["1234"]]) {
    const rows = prepareContactPreview([{ fullName: "גל כהן", givenName: "גל", phones }], []);
    const before = structuredClone(rows);
    assert.ok(canCorrectContact(rows[0]));
    const result = correctContactPreview(rows, 0, input, []);
    assert.ok(result.ok);
    assert.equal(result.row.fullName, "גל כהן");
    assert.deepEqual(result.row.normalizedPhones, ["+972501234567"]);
    assert.equal(result.row.selectedPhone, "+972501234567");
    assert.equal(contactImportPayload({}, result.row.givenName)._first_name, null);
    assert.equal(contactGreetingSuggestion(result.row), "");
    assert.deepEqual(rows, before);
  }
});

test("correcting the phone cannot turn a structured greeting into a surname suggestion on resume", () => {
  const rows = prepareContactPreview(
    parseContactCsv("Name,First Name,Last Name,Phone\nלוי דנה,דנה,לוי,"),
    [],
  );
  const corrected = correctContactPreview(rows, 0, input, []);
  assert.ok(corrected.ok);
  const scope = { eventId: "event", userId: "user" };
  const draft = makeContactDraft({
    ...scope,
    now: 1000,
    rows: [corrected.row],
    choices: { 0: "invite" },
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  const [restored] = prepareContactPreview(readContactDraft(draft, scope, 1001).rows, [], "saved");
  assert.equal(restored.fullName, "לוי דנה");
  assert.equal(contactGreetingSuggestion(restored), "");
  assert.equal(contactGreetingSuggestion({ ...restored, givenName: "דנה" }), "דנה");
});

test("both missing fields are required and invalid submissions leave the original row intact", () => {
  const rows = prepareContactPreview([{ fullName: "", phones: [] }], []);
  const before = structuredClone(rows);
  assert.deepEqual(correctContactPreview(rows, 0, { ...input, fullName: "  " }, []), {
    ok: false,
    reason: "missing_name",
  });
  for (const phone of ["", "123", "+9720501234567"]) {
    assert.deepEqual(correctContactPreview(rows, 0, { ...input, phone }, []), {
      ok: false,
      reason: "invalid_phone",
    });
  }
  const result = correctContactPreview(rows, 0, input, []);
  assert.ok(result.ok);
  assert.equal(result.row.fullName, input.fullName);
  assert.equal(result.row.selectedPhone, "+972501234567");
  assert.deepEqual(rows, before);
});

test("a correction cannot claim a second number on a later contact or a newly added guest", () => {
  for (const phones of [[], ["0501234567"]]) {
    const rows = prepareContactPreview(
      [
        { fullName: "", phones },
        { fullName: "רון", phones: ["0541111111", "00972 50 123 4567"] },
      ],
      [],
    );
    const before = structuredClone(rows);
    assert.deepEqual(correctContactPreview(rows, 0, input, []), {
      ok: false,
      reason: "duplicate_import",
    });
    const guests = [{ id: "new", phone: "+972501234567" }];
    assert.deepEqual(correctContactPreview(rows.slice(0, 1), 0, input, guests), {
      ok: false,
      reason: "existing_guest",
    });
    assert.deepEqual(rows, before);
  }
});

test("corrected contacts stay undecided until explicit bulk selection and resume without photos", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה", phones: ["0541111111"] },
      { fullName: "", phones: [], photo: new Blob(["private"]) },
      { fullName: "אורי", phones: [] },
    ],
    [],
  );
  const result = correctContactPreview(rows, 1, input, []);
  assert.ok(result.ok);
  const revised = rows.with(1, result.row);
  const choices = { 0: "decline" };
  const locked = new Set([2]);
  const review = reviewContactSelection(revised, choices, locked, "0501234567", "undecided");
  assert.deepEqual(review, { matches: [1], eligible: [1], phoneMismatches: new Set() });
  assert.deepEqual(getPendingInvitedContactIndexes(revised, choices, new Set()), []);
  const scope = { eventId: "event", userId: "user" };
  const draft = makeContactDraft({
    ...scope,
    now: 1000,
    rows: revised,
    choices,
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  const restored = readContactDraft(draft, scope, 1001);
  assert.equal(restored.rows.length, 2);
  assert.equal(restored.rows[0].decision, "decline");
  assert.equal(restored.rows[1].fullName, input.fullName);
  assert.deepEqual(restored.rows[1].phones, ["+972501234567"]);
  assert.equal(restored.rows[1].decision, undefined);
  assert.equal(restored.rows[1].photo, undefined);
  const batch = inviteContactSelection(choices, [], review.eligible);
  assert.deepEqual(batch.choices, { 0: "decline", 1: "invite" });
  assert.deepEqual(getPendingInvitedContactIndexes(revised, batch.choices, new Set()), [1]);
});
