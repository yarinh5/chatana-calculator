import assert from "node:assert/strict";
import test from "node:test";
import {
  fromPickedContacts,
  parseContactCsv,
  parseVCardContacts,
  prepareContactPreview,
  sharedContactPhones,
} from "./contact-import.ts";
import {
  newContactImportRequestId,
  contactImportPayload,
  verifiedContactOutcomes,
  existingCampaignOptions,
  existingCampaignGreetings,
  matchImportedRecipients,
  reviewImportedRecipients,
} from "./contact-import-request.ts";

test("only the selected phone, approved greeting and guest/request fields leave the device", () => {
  const request = {
    _request_id: "r",
    _event_id: "e",
    _full_name: "משפחת כהן",
    _phone: "+972501234567",
    _group_size: 2,
    _side: "כלה",
    _group_category: "חברים",
  };
  const restored = {
    ...request,
    phones: ["other"],
    notes: "private",
    photo: "blob",
    _first_name: "unreviewed",
  };
  assert.deepEqual(contactImportPayload(restored, " יעל "), { ...request, _first_name: "יעל" });
  assert.deepEqual(contactImportPayload(restored, ""), { ...request, _first_name: null });
  assert.equal(contactImportPayload(restored, undefined)._first_name, null);
});

test("batch confirmation requires one matching answer per input and distinguishes skipped contacts", () => {
  const created = { input_index: 0, outcome: "created", imported_guest_id: "a" };
  const replayed = { input_index: 1, outcome: "replayed", imported_guest_id: "b" };
  const skipped = { input_index: 2, outcome: "duplicate", imported_guest_id: null };
  assert.deepEqual(verifiedContactOutcomes([created, replayed, skipped], 3), [
    { outcome: "created", guestId: "a" },
    { outcome: "replayed", guestId: "b" },
    { outcome: "duplicate", guestId: null },
  ]);
  for (const bad of [
    null,
    [],
    [created],
    [replayed, created],
    [created, created],
    [created, { ...replayed, imported_guest_id: null }],
    [created, { ...replayed, imported_guest_id: "a" }],
    [created, { ...replayed, outcome: "unknown" }],
    [created, { ...replayed, outcome: "expired" }],
    [created, null],
  ]) {
    assert.equal(verifiedContactOutcomes(bad, 2), null);
  }
});

test("only verified groups from the import appear in the campaign, independent of RSVP order", () => {
  const selected = [
    { guestId: "created", phone: "+972501234567" },
    { guestId: "replayed", phone: "+12025550106" },
  ];
  const previous = { guest_id: "previous", guest_phone: "+972509999999" };
  const rows = [
    previous,
    { guest_id: "replayed", guest_phone: "+1 (202) 555-0106" },
    { guest_id: "created", guest_phone: "050-1234567" },
  ];
  assert.deepEqual(matchImportedRecipients(selected, rows), ["created", "replayed"]);
  assert.equal(matchImportedRecipients([], rows), null);
  assert.equal(matchImportedRecipients([...selected, selected[0]], rows), null);
  assert.equal(matchImportedRecipients(selected, rows.slice(1, 2)), null);
  assert.equal(
    matchImportedRecipients(selected, [rows[2], { ...rows[1], guest_id: "replacement" }]),
    null,
  );
  assert.equal(
    matchImportedRecipients(selected, [rows[2], { ...rows[1], guest_phone: previous.guest_phone }]),
    null,
  );
  assert.equal(
    matchImportedRecipients(
      [{ guestId: "created", phone: "" }],
      [{ ...rows[2], guest_phone: null }],
    ),
    null,
  );
});

test("a partial import review never replaces missing groups by phone or accepts ambiguous records", () => {
  const imported = [
    { guestId: "kept", phone: "050-1234567" },
    { guestId: "gone", phone: "050-1234568" },
    { guestId: "changed", phone: "050-1234569" },
  ];
  const current = [
    { guest_id: "replacement", guest_phone: "050-1234568" },
    { guest_id: "kept", guest_phone: "+972501234567" },
    { guest_id: "changed", guest_phone: null },
  ];
  assert.equal(matchImportedRecipients(imported, current), null);
  assert.deepEqual(reviewImportedRecipients(imported, current), {
    ids: ["kept"],
    missing: 1,
    changed: 1,
  });
  assert.deepEqual(reviewImportedRecipients(imported, []), { ids: [], missing: 3, changed: 0 });
  assert.equal(reviewImportedRecipients([...imported, imported[1]], current), null);
  assert.equal(reviewImportedRecipients(imported, [...current, current[1]]), null);
  assert.equal(
    reviewImportedRecipients([...imported, { guestId: "invalid", phone: "" }], current),
    null,
  );
});

test("existing groups require a unique current match and never replace receipts or other groups", () => {
  const phone = "+972501234567";
  const individual = {
    status: "existing_guest",
    existingGuestId: "a",
    matchedPhone: phone,
    givenName: "פרטי",
  };
  const current = new Map([
    [phone, { id: "a", full_name: "משפחה" }],
    ["+972501234568", null],
    ["+972501234569", { id: "saved" }],
  ]);
  const contacts = [
    individual,
    { ...individual, status: "ready" },
    { ...individual, matchedPhone: "+972501234568" },
    { ...individual, matchedPhone: "+972501234569", existingGuestId: "saved" },
    { ...individual, existingGuestId: "old" },
    { ...individual, status: "import_unavailable" },
    { ...individual, matchedPhone: "050-1234567" },
  ];
  const options = existingCampaignOptions(contacts, current, [
    { guestId: "saved", phone: "0501234569" },
  ]);
  assert.deepEqual(
    [...options].map(([index, byPhone]) => [index, byPhone.get(phone)]),
    [
      [0, { guestId: "a", phone, existing: true }],
      [6, { guestId: "a", phone, existing: true }],
    ],
  );
  assert.equal(
    existingCampaignOptions(contacts, current, [{ guestId: "different", phone }]).has(0),
    false,
  );
});

test("a phone-only card can offer its unique existing group without suggesting a greeting", () => {
  const phone = "+972500000000";
  const group = { id: "original", phone, full_name: "משפחת לוי" };
  const current = new Map([[phone, group]]);
  const option = { guestId: group.id, phone, existing: true };
  const selected = new Map([[group.id, option]]);
  const results = [
    fromPickedContacts([{ tel: ["050-000-0000"] }]),
    parseVCardContacts("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:\r\nTEL:0500000000\r\nEND:VCARD"),
  ].map((contacts) => {
    const rows = prepareContactPreview(contacts, [group]);
    const unmatched = prepareContactPreview(
      [{ fullName: "דנה", phones: [phone] }, ...contacts],
      [],
    );
    assert.equal(unmatched[1].matchedPhone, phone);
    assert.equal(unmatched[1].existingGuestId, undefined);
    assert.equal(rows[0].status, "missing_name");
    assert.equal(existingCampaignOptions(unmatched, current, []).size, 0);
    assert.equal(existingCampaignOptions(rows, current, [option]).size, 0);
    assert.equal(existingCampaignOptions(rows, new Map(), []).size, 0);
    assert.equal(existingCampaignOptions(rows, new Map([[phone, null]]), []).size, 0);
    const reassigned = new Map([[phone, { id: "replacement" }]]);
    assert.equal(existingCampaignOptions(rows, reassigned, []).size, 0);
    assert.equal(existingCampaignGreetings(rows, selected, sharedContactPhones(rows)).size, 0);
    return existingCampaignOptions(rows, current, []).get(0)?.get(phone);
  });
  assert.deepEqual(results, [option, option]);
});

test("each distinct number on a family card must still point to its original group", () => {
  const phones = ["+97225000001", "+972501234567", "+972501234568"];
  const groups = phones.map((phone, index) => ({ phone, id: String(index) }));
  const rows = prepareContactPreview(
    [{ fullName: "משפחה", givenName: "רון", phones: [...phones, "050-123-4568"] }],
    groups,
  );
  const current = new Map(groups.map((group) => [group.phone, group]));
  current.set(phones[0], null);
  const options = () => existingCampaignOptions(rows, current, []).get(0);
  assert.deepEqual([...options().keys()], phones.slice(1));
  const selected = new Map([...options().values()].map((g) => [g.guestId, g]));
  assert.equal(existingCampaignGreetings(rows, selected, sharedContactPhones(rows)).size, 0);
  const remaining = existingCampaignOptions(rows, current, [selected.get("1")]);
  assert.deepEqual([...remaining.get(0).keys()], [phones[2]]);
  current.set(phones[1], { id: "replacement" });
  assert.deepEqual([...options().keys()], [phones[2]]);
  current.set(phones[2], null);
  assert.equal(options(), undefined);
  current.set(phones[2], groups[2]);
  rows[0].existingGuestId = undefined;
  assert.equal(options(), undefined);
});

test("greeting hints are scoped to explicitly chosen unique contacts, including hidden aliases", () => {
  const contacts = [
    { fullName: "דנה כהן", phones: ["0501234500"] },
    { fullName: "כינוי", phones: ["0501234501"], givenName: "דנה לי" },
    { fullName: "אורי", phones: ["0501234502"] },
    { fullName: "יואב", phones: ["0501234503"], givenName: "יואב" },
    { fullName: "שני", phones: ["0501234504", "0501234514"], givenName: "שני" },
    { fullName: "משפחת שמש", phones: ["0501234505"] },
    { fullName: "רון", phones: ["0501234506"], givenName: "" },
    { fullName: "גל", phones: ["0501234507"] },
    { fullName: "רות", phones: ["0501234508"] },
    { fullName: "עדי", phones: ["0501234509"] },
  ];
  const groups = contacts.map((_, i) => ({ id: "g" + i, phone: "+97250123450" + i }));
  const rows = prepareContactPreview(
    [...contacts, { fullName: "כינוי נוסף", phones: ["+972501234503"] }],
    groups,
  );
  rows[7].sharedPhoneIndexes = [0];
  const selected = new Map(
    groups.map(({ id, phone }) => [id, { guestId: id, phone, existing: true }]),
  );
  selected.delete("g2");
  selected.get("g8").phone = "+972501111111";
  selected.get("g9").guestId = "replacement";
  assert.deepEqual(
    [...existingCampaignGreetings(rows, selected, sharedContactPhones(rows))],
    [
      ["g0", { phone_snapshot: groups[0].phone, first_name: "דנה" }],
      ["g1", { phone_snapshot: groups[1].phone, first_name: "דנה לי" }],
    ],
  );
});

test("a selected existing group's hint respects surname-first exports and explicit given names", () => {
  const phone = "+972501234555";
  const group = { id: "group", phone };
  const selected = new Map([[group.id, { guestId: group.id, phone, existing: true }]]);
  const hints = (first) => {
    const contacts = parseContactCsv(
      "Name,First Name,Last Name,Phone\nלוי דנה," + first + ",לוי,0501234555",
    );
    const rows = prepareContactPreview(contacts, [group]);
    assert.equal(rows[0].status, "existing_guest");
    return existingCampaignGreetings(rows, selected, sharedContactPhones(rows));
  };
  assert.equal(hints("").size, 0);
  assert.deepEqual(hints("דנה").get(group.id), { phone_snapshot: phone, first_name: "דנה" });
});

test("an existing group cannot silently keep a number newly shared with another group", () => {
  const existing = { guestId: "a", phone: "0501234567", existing: true };
  const created = { guestId: "b", phone: "0501234568" };
  const original = [
    { guest_id: "a", guest_phone: "+972501234567" },
    { guest_id: "b", guest_phone: created.phone },
  ];
  assert.deepEqual(matchImportedRecipients([created, existing], original), ["b", "a"]);
  const shared = [...original, { guest_id: "new", guest_phone: "050-1234567" }];
  assert.equal(matchImportedRecipients([created, existing], shared), null);
  assert.deepEqual(reviewImportedRecipients([created, existing], shared), {
    ids: ["b"],
    missing: 0,
    changed: 1,
  });
  assert.equal(matchImportedRecipients([existing], shared.slice(1)), null);
});

test("contact import UUID v4 works with getRandomValues and without randomUUID", () => {
  let calls = 0;
  const source = {
    getRandomValues(bytes) {
      calls += 1;
      bytes.fill(calls);
      return bytes;
    },
  };
  const first = newContactImportRequestId(source);
  const second = newContactImportRequestId(source);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first, second);
  assert.equal(calls, 2);
});

test("contact import fails closed when secure randomness is unavailable", () => {
  assert.throws(() => newContactImportRequestId({}), /מזהה מאובטח/u);
});
