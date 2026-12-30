import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contactGreetingSuggestion,
  fromPickedContacts,
  parseContactCsv,
  parseVCardContacts,
  prepareContactPreview,
} from "../src/lib/contact-import.ts";
import { contactImportPayload } from "../src/lib/contact-import-request.ts";
import { normalizePhoneForWhatsapp } from "../src/lib/rsvp.ts";
import {
  campaignNameChanges,
  campaignEditorTemplate,
  campaignVariableInsertion,
  campaignVariableOptions,
  campaignNameForPhone,
  campaignRecipientReview,
  manualCampaignChanges,
  keepCampaignGroupForPhone,
  manualCampaignKinds,
  manualFilterForKind,
  campaignEmptySelectionMessage,
  plannedCampaignInstant,
  matchesCurrentRsvpLink,
  nextCampaignLinkExpiryDelay,
  normalizeCampaignFirstName,
  prepareCampaignPreview,
  reconcileCampaignDate,
  reconcileManualCampaignGuestIds,
  summarizeCampaignDraftRecipients,
} from "../src/lib/rsvp-campaign.ts";

const candidate = (overrides = {}) => ({
  guestId: "g1",
  firstName: "דנה",
  fullName: "דנה כהן",
  phone: "0501234567",
  category: "משפחה",
  side: "כלה",
  rsvpStatus: "awaiting",
  lastInvitationSentAt: null,
  rsvpLink: { issuedForGuestId: "g1", url: "https://example.test/rsvp/one" },
  ...overrides,
});

const variables = { coupleNames: "דנה ואורי", weddingDate: "12/06/2027", venueName: "גן האירועים" };

test("individual links and batch messages exclude malformed Israeli destinations from stored guests", () => {
  const invalid = ["050-234567", "+972 50 234", "03-23456789", "00972 72 234567"];
  const rows = [...invalid, "03-2345678"].map((phone, i) =>
    candidate({ guestId: String(i), phone }),
  );
  const preview = prepareCampaignPreview(rows, { kind: "all" }, "היי $שם_פרטי $קישור", variables, {
    linkMode: "placeholder",
  });
  for (const [i, phone] of invalid.entries()) {
    assert.equal(normalizePhoneForWhatsapp(phone), null);
    assert.deepEqual(preview[i].problems, ["invalid_phone"]);
    assert.equal(preview[i].message, null);
  }
  assert.equal(normalizePhoneForWhatsapp("03-2345678"), "97232345678");
  assert.equal(summarizeCampaignDraftRecipients(preview).eligibleCount, 1);
});

test("structured first names with geresh reach personal RSVP messages in their original spelling", () => {
  for (const name of ["ג׳ני", "ג׳ורג׳", "ג'ורג'", "ג’ורג’", "O’Neal", "ג׳ון־פול"]) {
    const fullName = "לוי " + name;
    const tel = "0501234567";
    for (const source of [
      parseVCardContacts(
        `BEGIN:VCARD\r\nFN:${fullName}\r\nN:לוי;${name};;;\r\nTEL:${tel}\r\nEND:VCARD`,
      ),
      parseContactCsv(`Display Name,Given Name,Phone\n${fullName},${name},${tel}`),
    ]) {
      const [row] = prepareContactPreview(source, []);
      assert.equal(contactGreetingSuggestion(row), name);
      const payload = contactImportPayload(
        { _phone: row.selectedPhone, _full_name: row.fullName },
        row.givenName,
      );
      assert.equal(payload._first_name, name);
      const [preview] = prepareCampaignPreview(
        [candidate({ fullName, firstName: payload._first_name, phone: payload._phone })],
        { kind: "all" },
        campaignEditorTemplate("היי $שם פרטי, נשמח לראותך! $קישור"),
        variables,
      );
      assert.deepEqual(preview.problems, []);
      assert.equal(preview.message, `היי ${name}, נשמח לראותך! https://example.test/rsvp/one`);
    }
    const [picked] = prepareContactPreview(
      fromPickedContacts([{ name: [name + " לוי"], tel: [tel] }]),
      [],
    );
    assert.equal(contactGreetingSuggestion(picked), name);
    assert.equal(picked.givenName, undefined, "A display name is only a hint until approved");
  }
});

test("a name still needs letters and cannot contain repeated quotes or template markers", () => {
  for (const invalid of ["׳", "׳שם", "ג׳׳ורג", "ג׳ורג׳׳", "O’", "דנה $קישור", "ג׳ני3", "’”", "ְ"])
    assert.equal(normalizeCampaignFirstName(invalid), null);
});

test("natural Hebrew placeholders use the existing canonical grammar for preview and storage", () => {
  const raw = "היי $שם פרטי! $שמות הזוג מזמינים אותך ב־$תאריך החתונה ל$שם האולם. $קישור";
  const template = campaignEditorTemplate(raw);
  assert.equal(
    template,
    "היי $שם_פרטי! $שמות_הזוג מזמינים אותך ב־$תאריך_החתונה ל$שם_האולם. $קישור",
  );
  assert.equal(campaignEditorTemplate(template), template);
  assert.equal(campaignEditorTemplate("$שם   פרטי, $שם\u00a0פרטי"), "$שם_פרטי, $שם_פרטי");
  assert.equal(
    campaignEditorTemplate("$שם פרטיים $שם פרטי2 $שם פרטי_מלא $שם\nפרטי"),
    "$שם פרטיים $שם פרטי2 $שם פרטי_מלא $שם\nפרטי",
  );
  const [a, b] = prepareCampaignPreview(
    [
      candidate(),
      candidate({
        guestId: "g2",
        firstName: "רן",
        phone: "0501234568",
        rsvpLink: { issuedForGuestId: "g2", url: "https://example.test/rsvp/two" },
      }),
    ],
    { kind: "all" },
    template,
    variables,
  );
  assert.equal(
    a.message,
    "היי דנה! דנה ואורי מזמינים אותך ב־12/06/2027 לגן האירועים. https://example.test/rsvp/one",
  );
  assert.equal(
    b.message,
    "היי רן! דנה ואורי מזמינים אותך ב־12/06/2027 לגן האירועים. https://example.test/rsvp/two",
  );
  assert.throws(
    () =>
      prepareCampaignPreview(
        [],
        { kind: "all" },
        campaignEditorTemplate("היי $שם אחר $קישור"),
        variables,
      ),
    /לא מוכר/,
  );
});

test("template field buttons preserve custom text, punctuation and a typed dollar sign", () => {
  assert.deepEqual(
    campaignVariableOptions.map(({ token }) => token),
    ["$שם_פרטי", "$שמות_הזוג", "$תאריך_החתונה", "$שם_האולם", "$קישור"],
  );
  const input = "היי $, מה נשמע?";
  assert.deepEqual(campaignVariableInsertion(input, 5, 5, "$שם_פרטי"), {
    value: "היי $שם_פרטי, מה נשמע?",
    cursor: "היי $שם_פרטי".length,
  });
  assert.deepEqual(campaignVariableInsertion("🤍 כאן!", 3, 6, "$קישור"), {
    value: "🤍 $קישור!",
    cursor: "🤍 $קישור".length,
  });
  assert.equal(
    campaignVariableInsertion("היי!מחכים", 4, 4, "$שם_פרטי").value,
    "היי! $שם_פרטי מחכים",
  );
  assert.equal(campaignVariableInsertion("אישור", 5, 5, "$קישור").value, "אישור $קישור");
});

test("personal edits follow the verified phone even before save, including intentional clears", () => {
  const edit = { first_name: "תמר", phone_snapshot: "+972501234567" };
  assert.equal(campaignNameForPhone("050-123-4567", edit), "תמר");
  assert.equal(campaignNameForPhone("00972501234567", edit), "תמר");
  assert.equal(campaignNameForPhone("0501234568", edit), null);
  assert.equal(campaignNameForPhone("0501234567", { ...edit, first_name: "" }), "");
  assert.equal(campaignNameForPhone(null, edit), null);
  assert.equal(campaignNameForPhone("abc", { ...edit, phone_snapshot: "abc" }), null);
  assert.equal(campaignNameForPhone("0501234567", undefined), null);
});

test("saving greetings follows selected IDs across pages, independent of the visible search", () => {
  const groups = Array.from({ length: 1250 }, (_, i) =>
    candidate({ guestId: "p" + i, phone: "+97250" + (1000000 + i) }),
  );
  const edit = (i, first_name, expected_name = null) => ({
    phone_snapshot: groups[i].phone,
    first_name,
    expected_name,
  });
  const edits = {
    p0: edit(0, " נוי "),
    p1: edit(1, "אורי"),
    p455: edit(455, "לי", "לי"),
    p1249: edit(1249, "חן", "אור"),
  };
  const saved = { p455: edit(455, "לי"), p1249: edit(1249, "אור") };
  const review = campaignNameChanges(
    groups.filter((row) => row.guestId !== "p1"),
    edits,
    saved,
  );
  assert.equal(review.invalid.size + review.conflicts.size, 0);
  assert.deepEqual(review.changes, [
    { guest_id: "p0", first_name: "נוי", expected_name: null, expected_phone: groups[0].phone },
    {
      guest_id: "p1249",
      first_name: "חן",
      expected_name: "אור",
      expected_phone: groups[1249].phone,
    },
  ]);
});

test("changed numbers and concurrent names require review before accepting a batch", () => {
  const groups = ["phone", "renamed", "removed", "empty", "invalid", "already"].map((guestId) =>
    candidate({ guestId }),
  );
  const prior = { first_name: "לירון", phone_snapshot: groups[0].phone };
  const edit = { ...prior, first_name: "נועם", expected_name: "לירון" };
  const review = campaignNameChanges(
    groups,
    {
      phone: { ...edit, phone_snapshot: "0501234568" },
      renamed: edit,
      removed: edit,
      empty: { ...edit, first_name: "" },
      invalid: { ...edit, first_name: "123" },
      already: edit,
    },
    {
      phone: prior,
      renamed: { ...prior, first_name: "אדם" },
      empty: prior,
      invalid: prior,
      already: edit,
    },
  );
  assert.deepEqual([...review.conflicts], ["phone", "renamed", "removed"]);
  assert.deepEqual([...review.invalid], ["empty", "invalid"]);
  assert.deepEqual(review.changes, []);
});

test("recipient review searches only the checked audience without changing duplicate decisions", () => {
  const candidates = [
    candidate({ guestId: "dup1", fullName: "משפחת לוי", firstName: "מור" }),
    candidate({ guestId: "dup2", fullName: "משפחת שלו", phone: "+972501234567" }),
    candidate({ guestId: "invalid", fullName: "משפחת כהן", phone: "123", firstName: null }),
    candidate({ guestId: "valid", fullName: "משפחת גפן", phone: "+972543333333" }),
    candidate({ guestId: "other", side: "חתן", phone: "0525555555" }),
  ];
  const preflight = prepareCampaignPreview(
    candidates,
    { kind: "side", value: "כלה" },
    "שלום $שם_פרטי $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  const review = (query, filter = "all") =>
    campaignRecipientReview(candidates, preflight, query, filter);
  assert.deepEqual(review("").eligibleIds, ["valid"]);
  assert.deepEqual(review("לוי").eligibleIds, []);
  assert.deepEqual(
    review("מור").rows.map((r) => r.guestId),
    ["dup1"],
  );
  assert.deepEqual(review("לוי").rows[0].problems, ["duplicate_phone"]);
  assert.equal(review("מור").rows[0].matchedFirstName, "מור");
  assert.equal(review("לוי").rows[0].matchedFirstName, undefined);
  assert.deepEqual(
    review("", "duplicate").rows.map((row) => row.guestId),
    ["dup1", "dup2"],
  );
  assert.deepEqual(
    review("מור", "duplicate").rows.map((row) => row.guestId),
    ["dup1"],
  );
  assert.deepEqual(review("כהן").rows[0].problems, ["invalid_phone", "missing_name"]);
  assert.deepEqual(
    review("123").rows.map((r) => r.guestId),
    ["dup1", "dup2", "invalid"],
  );
  assert.deepEqual(review("0525555555").rows, []);
  for (const phone of ["054-333", "+972 54 333", "0097254333", "333333"]) {
    assert.deepEqual(review(phone).eligibleIds, ["valid"]);
  }
  assert.deepEqual(review("", "blocked").eligibleIds, []);
  assert.deepEqual(
    review("", "blocked").rows.map((r) => r.guestId),
    ["dup1", "dup2", "invalid"],
  );
  assert.deepEqual(
    review("", "eligible").rows.map((r) => r.guestId),
    ["valid"],
  );
  assert.deepEqual(review("none"), { rows: [], eligibleIds: [] });
});

test("bulk review includes every eligible match across pages without adding hidden guests", () => {
  const guests = Array.from({ length: 1200 }, (_, index) =>
    candidate({
      guestId: String(index),
      fullName: index % 3 === 0 ? "משפחת גפן" : "משפחת ורד",
      firstName: index % 5 === 0 ? null : "טל",
      phone: `052${1000000 + index}`,
      rsvpLink: null,
    }),
  );
  const preflight = prepareCampaignPreview(
    guests,
    { kind: "all" },
    "שלום $שם_פרטי $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  const { rows, eligibleIds } = campaignRecipientReview(guests, preflight, "גפן", "all");
  assert.equal(rows.length, 400);
  assert.equal(eligibleIds.length, 320);
  assert.equal(eligibleIds.at(-1), "1197");
  assert.deepEqual(
    eligibleIds,
    guests.filter((_, i) => i % 3 === 0 && i % 5 !== 0).map((g) => g.guestId),
  );
});

test("manual changes cover every matching page and preserve groups outside the search", () => {
  const list = Array.from({ length: 2000 }, (_, i) =>
    candidate({
      guestId: String(i),
      fullName: i % 2 ? "משפחת מלמד" : "משפחת זית",
      phone: `050${1000000 + i}`,
    }),
  );
  const current = new Set(["0", "1", "1999"]);
  const matches = campaignRecipientReview(list, null, "מלמד", "all").rows;
  const { add, remove } = manualCampaignChanges(matches, current);
  assert.deepEqual(remove, ["1", "1999"]);
  assert.deepEqual(
    add,
    Array.from({ length: 998 }, (_, i) => String(2 * i + 3)),
  );
  assert.deepEqual([...current], ["0", "1", "1999"]);
  assert.deepEqual(manualCampaignChanges([], current), { add: [], remove: [] });
});

test("manual bulk selection preserves the reply filter and duplicate phone checks", () => {
  const list = [
    candidate({ guestId: "a", fullName: "משפחת כהן" }),
    candidate({ guestId: "b", phone: "+972501234567", fullName: "משפחת לוי" }),
    candidate({ guestId: "c", phone: "0501234568", rsvpStatus: "confirmed" }),
  ];
  const selected = new Set(["a"]);
  const matches = campaignRecipientReview(list, null, "050-123", "all").rows;
  const { add, remove } = manualCampaignChanges(matches, selected);
  assert.deepEqual(remove, ["a"]);
  assert.deepEqual(add, ["b", "c"]);
  const preview = prepareCampaignPreview(
    list,
    { kind: "manual", guestIds: new Set([...selected, ...add]), filter: { kind: "awaiting_only" } },
    "$שם_פרטי $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  assert.deepEqual(
    preview.map((row) => row.guestId),
    ["a", "b"],
  );
  assert.ok(preview.every((row) => row.problems.includes("duplicate_phone")));
});

test("the manual picker includes unselected groups, but an empty review never falls back to all", () => {
  const guests = [candidate(), candidate({ guestId: "other", phone: "0551234567" })];
  assert.equal(campaignRecipientReview(guests, null, "", "all").rows.length, 2);
  assert.deepEqual(campaignRecipientReview(guests, null, "055", "all").eligibleIds, []);
  assert.deepEqual(campaignRecipientReview(guests, [], "", "all"), { rows: [], eligibleIds: [] });
  const rows = prepareCampaignPreview(
    guests,
    { kind: "all" },
    "$שם_האולם $שמות_הזוג $קישור",
    { ...variables, venueName: "", coupleNames: "" },
    { linkMode: "placeholder" },
  );
  assert.deepEqual(rows[0].problems, ["missing_variable"]);
});

test("workspace date refresh updates untouched campaign date and preserves a manual date", () => {
  assert.equal(reconcileCampaignDate("2027-06-12", "2027-06-12", "2027-06-13"), "2027-06-13");
  assert.equal(reconcileCampaignDate("2027-06-20", "2027-06-12", "2027-06-13"), "2027-06-20");
  assert.equal(reconcileCampaignDate("", null, "2027-06-13"), "2027-06-13");
});

test("a real calendar date is required when the message includes the wedding date", () => {
  const preview = (weddingDate, template = "$תאריך_החתונה $קישור") =>
    prepareCampaignPreview([candidate()], { kind: "all" }, template, {
      ...variables,
      weddingDate,
    })[0];
  for (const invalid of [
    "30/02/2028",
    "29/02/2027",
    "31/04/2028",
    "01/13/2028",
    "01/01/0000",
    "2028-02-29",
  ]) {
    assert.throws(() => preview(invalid), /תאריך החתונה/);
  }
  assert.match(preview("29/02/2028").message, /^29\/02\/2028 /);
  assert.deepEqual(preview("").problems, ["missing_variable"]);
  assert.deepEqual(preview("30/02/2027", "נשמח לראותך $קישור").problems, []);
});

test("renders every supported placeholder for a real recipient preview", () => {
  const [row] = prepareCampaignPreview(
    [candidate()],
    { kind: "all" },
    "היי $שם_פרטי, $שמות_הזוג מזמינים אותך ב־$תאריך_החתונה אל $שם_האולם: $קישור",
    variables,
  );
  assert.equal(row.normalizedPhone, "+972501234567");
  assert.deepEqual(row.problems, []);
  assert.equal(
    row.message,
    "היי דנה, דנה ואורי מזמינים אותך ב־12/06/2027 אל גן האירועים: https://example.test/rsvp/one",
  );
});

test("strictly unanswered audiences exclude partial replies without changing saved legacy drafts", () => {
  const people = [null, "awaiting", "partial", "confirmed", "declined", "unknown"].map(
    (rsvpStatus, index) =>
      candidate({
        guestId: "guest-" + index,
        rsvpStatus,
        phone: "050123456" + index,
        lastInvitationSentAt: index ? "2026-12-29" : null,
      }),
  );
  const ids = (kind) =>
    prepareCampaignPreview(people, { kind }, "שלום $קישור", variables, {
      linkMode: "placeholder",
    }).map((person) => person.guestId);
  assert.deepEqual(ids("awaiting_only"), ["guest-0", "guest-1"]);
  assert.deepEqual(ids("unanswered"), ["guest-0", "guest-1", "guest-2"]);
  assert.deepEqual(ids("not_sent"), ["guest-0"]);
  assert.match(campaignEmptySelectionMessage({ kind: "awaiting_only" }, 2), /כבר השיבו/);
  assert.match(campaignEmptySelectionMessage({ kind: "awaiting_only" }, 0), /אין קבוצות הזמנה/);
});

test("manual filters intersect the selected groups with live answers and invitation history", () => {
  const people = [
    candidate({ guestId: "outside" }),
    candidate({ guestId: "partial", phone: "0521234567", rsvpStatus: "partial" }),
    candidate({ guestId: "queued", phone: "0531234567" }),
    candidate({ guestId: "new", phone: "0541234567" }),
  ];
  const manual = { kind: "manual", guestIds: new Set(["partial", "queued", "new"]) };
  const ids = (filter) =>
    prepareCampaignPreview(people, { ...manual, filter }, "שלום $קישור", variables, {
      linkMode: "placeholder",
    }).map((person) => person.guestId);
  assert.deepEqual(ids(), ["partial", "queued", "new"]);
  assert.deepEqual(ids({ kind: "awaiting_only" }), ["queued", "new"]);
  assert.deepEqual(ids({ kind: "unanswered" }), ["partial", "queued", "new"]);
  assert.deepEqual(ids({ kind: "not_sent", previousInvitations: new Set(["queued"]) }), [
    "partial",
    "new",
  ]);
  assert.match(
    campaignEmptySelectionMessage({ ...manual, filter: { kind: "awaiting_only" } }, 4),
    /בלי לאבד/,
  );
  assert.equal(manualFilterForKind("manual"), "all");
  assert.equal(manualFilterForKind("manual_unknown"), undefined);
  for (const filter of ["not_sent", "unanswered", "awaiting_only"]) {
    assert.equal(manualCampaignKinds[filter], "manual_" + filter);
    assert.equal(manualFilterForKind("manual_" + filter), filter);
  }
});

test("first invitations exclude both manual contact and earlier campaign handoffs", () => {
  const people = [
    candidate({ guestId: "pending" }),
    candidate({ guestId: "manual", phone: "0521234567", lastInvitationSentAt: "2026-12-29" }),
    candidate({ guestId: "eligible", phone: "0531234567" }),
  ];
  const ids = (selection) =>
    prepareCampaignPreview(people, selection, "שלום $קישור", variables, {
      linkMode: "placeholder",
    }).map((person) => person.guestId);
  const first = { kind: "not_sent", previousInvitations: new Set(["pending"]) };
  assert.deepEqual(ids(first), ["eligible"]);
  assert.deepEqual(ids({ kind: "not_sent" }), ["pending", "eligible"]);
  assert.deepEqual(ids({ kind: "all" }), ["pending", "manual", "eligible"]);
  assert.deepEqual(ids({ kind: "manual", guestIds: new Set(["pending"]) }), ["pending"]);
  assert.match(campaignEmptySelectionMessage(first, 1), /להזמנה ראשונה/);
});

test("filters unanswered and manually selected invitation groups", () => {
  const rows = [
    candidate(),
    candidate({ guestId: "g2", rsvpStatus: "confirmed", phone: "0521234567" }),
  ];
  assert.deepEqual(
    prepareCampaignPreview(rows, { kind: "unanswered" }, "היי $שם_פרטי $קישור", variables).map(
      (row) => row.guestId,
    ),
    ["g1"],
  );
  assert.deepEqual(
    prepareCampaignPreview(
      rows,
      { kind: "manual", guestIds: new Set(["g2"]) },
      "היי $שם_פרטי $קישור",
      variables,
    ).map((row) => row.guestId),
    ["g2"],
  );
});

test("personal links and standalone tokens never enter shared messages through variables", () => {
  const people = [candidate(), candidate({ guestId: "g2", phone: "0521234567" })];
  for (const value of ["https://example.test/RSVP/one", "קוד " + "a".repeat(43), "%2Frsvp%2Fone"]) {
    for (const field of ["venueName", "coupleNames", "weddingDate", "template"]) {
      assert.throws(
        () =>
          prepareCampaignPreview(
            people,
            { kind: "all" },
            (field === "template" ? value : "") + " $שם_האולם $שמות_הזוג $תאריך_החתונה $קישור",
            { ...variables, [field]: value },
            { linkMode: "placeholder" },
          ),
        /קישור האישי/,
      );
    }
  }
  const [row] = prepareCampaignPreview(
    people,
    { kind: "all" },
    "ניווט https://example.test/map $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  assert.match(row.message, /example\.test\/map/);
});

test("campaign planning uses the Israeli clock and rejects skipped or repeated minutes", () => {
  assert.equal(plannedCampaignInstant("2027-01-01T10:30"), Date.parse("2027-01-01T08:30Z"));
  assert.equal(plannedCampaignInstant("2027-07-01T10:30"), Date.parse("2027-07-01T07:30Z"));
  for (const local of ["2027-03-26T02:15", "2027-10-31T01:15", "2027-02-30T15:50", "invalid"]) {
    assert.equal(plannedCampaignInstant(local), null);
  }
});

test("blocks duplicate phone, invalid phone, and absent RSVP link", () => {
  const rows = prepareCampaignPreview(
    [
      candidate(),
      candidate({
        guestId: "g2",
        phone: "+972501234567",
        rsvpLink: { issuedForGuestId: "g2", url: "https://example.test/rsvp/two" },
      }),
      candidate({ guestId: "g3", phone: "123", rsvpLink: null }),
    ],
    { kind: "all" },
    "שלום $שם_פרטי $קישור",
    variables,
  );
  assert.deepEqual(rows[0].problems, ["duplicate_phone"]);
  assert.equal(rows[0].message, null);
  assert.deepEqual(rows[1].problems, ["duplicate_phone"]);
  assert.equal(rows[1].message, null);
  assert.deepEqual(rows[2].problems, ["invalid_phone", "missing_link"]);
});

test("previews a whole draft campaign without issuing individual RSVP links", () => {
  const contacts = Array.from({ length: 100 }, (_, index) =>
    candidate({
      guestId: `g${index}`,
      firstName: "אורח",
      fullName: `אורח ${index}`,
      phone: `050${String(1_000_000 + index)}`,
      rsvpLink: null,
    }),
  );
  const rows = prepareCampaignPreview(
    contacts,
    { kind: "all" },
    "שלום $שם_פרטי, אשרו הגעה: $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  assert.equal(rows.length, 100);
  assert.equal(rows.filter((row) => row.problems.length === 0).length, 100);
  assert.equal(rows[0].message, "שלום אורח, אשרו הגעה: [קישור אישי ייווצר בעת שליחה]");
  assert.equal(rows[99].message, rows[0].message);
  assert.equal(
    contacts.every((contact) => contact.rsvpLink === null),
    true,
  );
});

test("distinguishes an empty or stale selection from selected recipients who are blocked", () => {
  const empty = prepareCampaignPreview(
    [candidate({ rsvpLink: null })],
    { kind: "manual", guestIds: new Set(["removed-guest"]) },
    "שלום $שם_פרטי $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  const missingCategory = prepareCampaignPreview(
    [candidate({ rsvpLink: null })],
    { kind: "category", value: "קטגוריה שנמחקה" },
    "שלום $שם_פרטי $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  for (const rows of [empty, missingCategory]) {
    assert.deepEqual(summarizeCampaignDraftRecipients(rows), {
      selectedCount: 0,
      eligibleCount: 0,
      blockedCount: 0,
      state: "empty",
    });
  }

  const blocked = prepareCampaignPreview(
    [candidate({ phone: "123", rsvpLink: null })],
    { kind: "all" },
    "שלום $שם_פרטי $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  assert.deepEqual(summarizeCampaignDraftRecipients(blocked), {
    selectedCount: 1,
    eligibleCount: 0,
    blockedCount: 1,
    state: "all_blocked",
  });
});

test("a group title is never inferred as a personal greeting name", () => {
  const family = candidate({ fullName: "משפחת לוי", firstName: null });
  const [personal] = prepareCampaignPreview(
    [family],
    { kind: "all" },
    "היי $שם_פרטי, אשרו הגעה: $קישור",
    variables,
  );
  assert.deepEqual(personal.problems, ["missing_name"]);
  assert.equal(personal.message, null);

  const [generic] = prepareCampaignPreview(
    [family],
    { kind: "all" },
    "שלום, אשרו הגעה: $קישור",
    variables,
  );
  assert.deepEqual(generic.problems, []);
  assert.equal(generic.message, "שלום, אשרו הגעה: https://example.test/rsvp/one");

  const [confirmed] = prepareCampaignPreview(
    [{ ...family, firstName: "נועה" }],
    { kind: "all" },
    "היי $שם_פרטי, אשרו הגעה: $קישור",
    variables,
  );
  assert.deepEqual(confirmed.problems, []);
  assert.match(confirmed.message, /^היי נועה,/u);
  assert.equal(normalizeCampaignFirstName("0501234567"), null);
  assert.equal(normalizeCampaignFirstName("דנה@example.com"), null);
});

test("manual campaign IDs persist through a failed refresh and prune only against ready rows", () => {
  const original = new Set(["g1", "deleted-guest"]);
  const current = new Set(["g1", "g2"]);
  assert.equal(reconcileManualCampaignGuestIds(original, current, false), original);
  const verified = reconcileManualCampaignGuestIds(original, current, true);
  assert.deepEqual([...verified], ["g1"]);
  assert.deepEqual([...original], ["g1", "deleted-guest"]);
  assert.equal(reconcileManualCampaignGuestIds(verified, current, true), verified);

  const rows = prepareCampaignPreview(
    [candidate(), candidate({ guestId: "g2", phone: "0521234567" })],
    { kind: "manual", guestIds: verified },
    "שלום $שם_פרטי $קישור",
    variables,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].guestId, "g1");
});

test("empty campaign copy reflects no guests, no manual choice, and unmatched filters", () => {
  assert.match(campaignEmptySelectionMessage({ kind: "all" }, 0), /אין קבוצות הזמנה באירוע/);
  assert.match(
    campaignEmptySelectionMessage({ kind: "manual", guestIds: new Set() }, 2),
    /לא נבחרו קבוצות/,
  );
  assert.match(campaignEmptySelectionMessage({ kind: "category", value: "" }, 2), /בחרו קטגוריה/);
  assert.match(
    campaignEmptySelectionMessage({ kind: "category", value: "משפחה" }, 2),
    /אין קבוצות הזמנה בקטגוריה/,
  );
  assert.match(
    campaignEmptySelectionMessage({ kind: "side", value: "חתן" }, 2),
    /אין קבוצות הזמנה בצד/,
  );
  assert.match(campaignEmptySelectionMessage({ kind: "not_sent" }, 2), /שטרם סומנו/);
  assert.match(campaignEmptySelectionMessage({ kind: "unanswered" }, 2), /ממתינות לתשובה/);
});

test("only a nonempty fully valid selection receives the all-valid preview state", () => {
  const selected = prepareCampaignPreview(
    [candidate({ rsvpLink: null }), candidate({ guestId: "g2", phone: "123", rsvpLink: null })],
    { kind: "all" },
    "שלום $שם_פרטי $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  assert.deepEqual(summarizeCampaignDraftRecipients(selected), {
    selectedCount: 2,
    eligibleCount: 1,
    blockedCount: 1,
    state: "partially_valid",
  });
  assert.deepEqual(summarizeCampaignDraftRecipients([selected[0]]), {
    selectedCount: 1,
    eligibleCount: 1,
    blockedCount: 0,
    state: "all_valid",
  });
});

test("draft campaign preflight still blocks duplicate or invalid phone numbers", () => {
  const rows = prepareCampaignPreview(
    [
      candidate({ guestId: "g1", rsvpLink: null }),
      candidate({ guestId: "g2", phone: "+972501234567", rsvpLink: null }),
      candidate({ guestId: "g3", phone: "123", rsvpLink: null }),
    ],
    { kind: "all" },
    "היי $שם_פרטי $קישור",
    variables,
    { linkMode: "placeholder" },
  );
  assert.deepEqual(
    rows.map((row) => row.problems),
    [["duplicate_phone"], ["duplicate_phone"], ["invalid_phone"]],
  );
  assert.deepEqual(
    rows.map((row) => row.message),
    [null, null, null],
  );
});

test("a shared number is resolved only for one chosen group across the entire draft", () => {
  const guests = [
    candidate({ guestId: "one" }),
    ...Array.from({ length: 27 }, (_, i) =>
      candidate({ guestId: "solo" + i, phone: "05410000" + String(i).padStart(2, "0") }),
    ),
    candidate({ guestId: "other1", phone: "0527654321" }),
    candidate({ guestId: "other2", phone: "+972527654321" }),
    candidate({ guestId: "invalid", phone: null }),
    candidate({ guestId: "two", phone: "00972501234567" }),
    candidate({ guestId: "keep", phone: "+972-50-123-4567", firstName: null }),
    candidate({ guestId: "outside", side: "חתן" }),
  ];
  const prepare = (selection) =>
    prepareCampaignPreview(guests, selection, "היי $שם_פרטי $קישור", variables, {
      linkMode: "placeholder",
    });
  const rows = prepare({ kind: "side", value: "כלה" });
  for (const id of ["outside", "invalid", "solo1", "missing"]) {
    assert.equal(keepCampaignGroupForPhone(rows, id), null);
  }
  const choice = keepCampaignGroupForPhone(rows, "keep");
  assert.deepEqual(
    choice.removed.map((row) => row.guestId),
    ["one", "two"],
  );
  assert.equal(choice.chosen.normalizedPhone, "+972501234567");
  assert.deepEqual(choice.ids, [
    ...Array.from({ length: 27 }, (_, i) => "solo" + i),
    "other1",
    "other2",
    "invalid",
    "keep",
  ]);
  const after = prepare({ kind: "manual", guestIds: new Set(choice.ids) });
  assert.equal(after.filter((r) => r.message).length, 27);
  assert.deepEqual(
    after.slice(-4).map((r) => r.problems),
    [["duplicate_phone"], ["duplicate_phone"], ["invalid_phone"], ["missing_name"]],
  );
  assert.equal(keepCampaignGroupForPhone(after, "keep"), null);
  assert.equal(rows.filter((r) => r.problems.includes("duplicate_phone")).length, 5);
});

test("checks duplicate numbers only among the selected recipients", () => {
  const rows = prepareCampaignPreview(
    [
      candidate(),
      candidate({ guestId: "g2", phone: "+972501234567", lastInvitationSentAt: "2026-01-01" }),
    ],
    { kind: "not_sent" },
    "שלום $שם_פרטי $קישור",
    variables,
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].problems, []);
});

test("a link issued for another guest cannot make a recipient ready", () => {
  const [recipient] = prepareCampaignPreview(
    [
      candidate({
        guestId: "g2",
        rsvpLink: { issuedForGuestId: "g1", url: "https://example.test/rsvp/one" },
      }),
    ],
    { kind: "all" },
    "שלום $שם_פרטי $קישור",
    variables,
  );
  assert.deepEqual(recipient.problems, ["missing_link"]);
  assert.equal(recipient.message, null);
});

test("a reissued, revoked or expired link cannot make a campaign message ready", () => {
  const issued = {
    expiresAt: "2027-01-15T10:00:00+00:00",
    linkId: "version-1",
    issuedForGuestId: "group",
    phone: "0501000451",
    guestName: "משפחת לוי",
  };
  const now = Date.parse("2027-01-01T00:00:00Z");
  const current = {
    link_active: true,
    link_expires_at: issued.expiresAt,
    active_link_id: "version-1",
    guest_id: "group",
    guest_phone: "0501000451",
    guest_name: "משפחת לוי",
  };
  assert.equal(matchesCurrentRsvpLink(issued, current, now), true);
  for (const changed of [
    { active_link_id: "version-2" },
    { active_link_id: null },
    { guest_id: "other-group" },
    { guest_phone: "0501000452" },
    { guest_name: "קבוצה אחרת" },
  ])
    assert.equal(matchesCurrentRsvpLink(issued, { ...current, ...changed }, now), false);
  assert.equal(
    matchesCurrentRsvpLink(
      issued,
      { ...current, link_expires_at: "2027-01-15T10:01:00+00:00" },
      now,
    ),
    false,
  );
  assert.equal(matchesCurrentRsvpLink(issued, { ...current, link_active: false }, now), false);
  assert.equal(matchesCurrentRsvpLink(issued, current, Date.parse("2027-01-16T00:00:00Z")), false);
  const [recipient] = prepareCampaignPreview(
    [
      candidate({
        rsvpLink: matchesCurrentRsvpLink(issued, { ...current, link_active: false }, now)
          ? candidate().rsvpLink
          : null,
      }),
    ],
    { kind: "all" },
    "היי $שם_פרטי $קישור",
    variables,
  );
  assert.deepEqual(recipient.problems, ["missing_link"]);
  assert.equal(recipient.message, null);
});

test("schedules a preview recheck at the next link expiry", () => {
  const now = Date.parse("2027-01-01T00:00:00Z");
  assert.equal(
    nextCampaignLinkExpiryDelay(
      [
        { expiresAt: "2026-12-31T23:59:59Z" },
        { expiresAt: "2027-01-01T00:00:10Z" },
        { expiresAt: "2027-01-01T00:00:02Z" },
      ],
      now,
    ),
    2001,
  );
  assert.equal(nextCampaignLinkExpiryDelay([{ expiresAt: "2026-12-31T23:59:59Z" }], now), null);
  assert.equal(nextCampaignLinkExpiryDelay([{ expiresAt: "not-a-date" }], now), null);
  assert.equal(
    nextCampaignLinkExpiryDelay([{ expiresAt: "2028-01-01T00:00:00Z" }], now),
    2_147_483_647,
  );
});

test("rejects unknown variables and duplicate group IDs", () => {
  assert.throws(
    () => prepareCampaignPreview([candidate()], { kind: "all" }, "היי $שגוי", variables),
    /לא מוכר/,
  );
  assert.throws(
    () =>
      prepareCampaignPreview([candidate()], { kind: "all" }, "היי $שם_פרטי $קישור123", variables),
    /לא מוכר/,
  );
  assert.throws(
    () =>
      prepareCampaignPreview(
        [candidate(), candidate()],
        { kind: "all" },
        "היי $שם_פרטי",
        variables,
      ),
    /כפולה/,
  );
});
