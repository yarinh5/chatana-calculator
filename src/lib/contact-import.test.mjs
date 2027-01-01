import assert from "node:assert/strict";
import test from "node:test";
import {
  assignCategoryToPendingInvites,
  buildInvitedContactDraft,
  classifyContactSwipe,
  contactGreetingSuggestion,
  correctContactPreview,
  fromPickedContacts,
  getPendingInvitedContactIndexes,
  getContactReviewWindow,
  normalizeDraftCategoryName,
  normalizePhone,
  normalizeRecipientFirstName,
  parseContactCsv,
  parsePastedContacts,
  parseVCardContacts,
  prepareContactPreview,
  reviewContactSelection,
  rewindContactDecision,
  summarizeContactDecisions,
  summarizeInvitedByCategory,
} from "./contact-import.ts";

test("vCard preference suggests a number without changing order or permitting bulk selection", () => {
  for (const line of [
    'TEL;TYPE="cell,PrEf":0501112222',
    "TEL;TYPE=CELL;type=pref:0501112222",
    "TEL;CELL;PREF:0501112222",
    "TEL;TYPE=cell;pr\r\n ef=1:tel:+972501112222",
  ]) {
    const cards = parseVCardContacts(
      ["BEGIN:VCARD", "FN:דנה", "TEL;TYPE=home:031112222", line, "END:VCARD"].join("\r\n"),
    );
    const [row] = prepareContactPreview(cards, []);
    assert.deepEqual(row.normalizedPhones, ["+97231112222", "+972501112222"]);
    assert.equal(row.preferredPhone, "+972501112222");
    assert.equal(row.selectedPhone, row.preferredPhone);
    assert.deepEqual(reviewContactSelection([row], {}, new Set(), "", "all").eligible, []);
    assert.equal(buildInvitedContactDraft(row, row.selectedPhone, 1, null).phone, "+972501112222");
    assert.equal(
      buildInvitedContactDraft(row, row.normalizedPhones[0], 1, null).phone,
      "+97231112222",
    );
    const [existing] = prepareContactPreview(cards, [{ id: "original", phone: "031112222" }]);
    assert.equal(existing.status, "existing_guest");
    assert.equal(existing.matchedPhone, "+97231112222");
    assert.equal(existing.selectedPhone, existing.matchedPhone);
    const [, duplicate] = prepareContactPreview([...cards, ...cards], []);
    assert.equal(duplicate.status, "duplicate_import");
    assert.equal(duplicate.matchedPhone, "+97231112222");
    const missing = prepareContactPreview([{ ...cards[0], fullName: "" }], []);
    const corrected = correctContactPreview(missing, 0, { fullName: "דנה", phone: "" }, []);
    assert.ok(corrected.ok);
    assert.equal(corrected.row.selectedPhone, row.preferredPhone);
  }
});

test("rank only distinct valid telephone numbers after exclusions, requiring an unambiguous preference", () => {
  const preview = (...fields) =>
    prepareContactPreview(
      parseVCardContacts(
        ["BEGIN:VCARD", "FN:דנה", "TEL:031112222", ...fields, "END:VCARD"].join("\n"),
      ),
      [],
    )[0];
  const row = preview(
    "TEL;PREF=100:0521112222",
    "TEL;PREF=10:0501112222",
    "TEL;PREF=2:0541112222",
    "TEL;PREF=2:tel:+972541112222",
    "TEL;PREF=1:00",
    "TEL;TYPE=pager;PREF=1:0521113333",
    "item1.TEL;PREF=1:031113333",
    "item1.X-ABLabel:fax",
  );
  assert.equal(row.selectedPhone, "+972541112222");
  assert.equal(row.normalizedPhones.length, 4);
  assert.equal(preview("TEL;PREF=100:0521112222").selectedPhone, "+972521112222");
  for (const fields of [
    ["TEL;PREF=1:0541112222", "TEL;PREF=1:0501112222"],
    ["TEL;TYPE=PREF:0541112222", "TEL;TYPE=PREF:0501112222"],
    ...["PREF=0", "PREF=101", "PREF=-1", "PREF=1x", "PREF=1;PREF=2", 'X-NOTE="x;PREF=1"'].map(
      (param) => ["TEL;" + param + ":0501112222"],
    ),
  ]) {
    const fallback = preview(...fields);
    assert.equal(fallback.preferredPhone, undefined);
    assert.equal(fallback.selectedPhone, "+97231112222");
  }
});

test("reviewing the latest import preserves draft indices and detects earlier numbers", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "גל", phones: ["0501128300"] },
      { fullName: "רעות", phones: ["0501128301"] },
      { fullName: "רותם", phones: ["0501128402"] },
      { fullName: "מספר קודם", phones: ["+972501128300"] },
      { fullName: "רחל", phones: ["0501128403"] },
    ],
    [],
  );
  const review = (search, filter) =>
    reviewContactSelection(rows, { 4: "maybe" }, new Set(), search, filter, undefined, 2);
  assert.deepEqual(review("", "all").matches, [2, 3, 4]);
  assert.deepEqual(review("", "all").eligible, [2]);
  assert.deepEqual(review("ר", "undecided").matches, [2]);
  assert.deepEqual(review("", "maybe").matches, [4]);
  assert.deepEqual(review("0501128300", "blocked").matches, [3]);
  assert.deepEqual(reviewContactSelection(rows, {}, new Set(), "", "all").eligible, [1, 2, 4]);
});

test("contact review reaches every row while rendering one bounded page", () => {
  const windows = Array.from({ length: 40 }, (_, page) => getContactReviewWindow(2_000, page, 50));
  assert.equal(windows[0].start, 0);
  assert.equal(windows.at(-1).end, 2_000);
  assert.ok(windows.every((window) => window.end - window.start <= 50));
  assert.ok(windows.slice(1).every((window, index) => window.start === windows[index].end));
  assert.deepEqual(getContactReviewWindow(51, 99, 50), {
    page: 1,
    pages: 2,
    start: 50,
    end: 51,
  });
  assert.deepEqual(getContactReviewWindow(0, 0, 50), {
    page: 0,
    pages: 1,
    start: 0,
    end: 0,
  });
});

test("normalizes Israeli and international phone numbers without inventing missing digits", () => {
  assert.equal(normalizePhone("050-123-4567"), "+972501234567");
  assert.equal(normalizePhone("+972 50 123 4567"), "+972501234567");
  assert.equal(normalizePhone("00972 50 123 4567"), "+972501234567");
  assert.equal(normalizePhone("972501234567"), "+972501234567");
  assert.equal(normalizePhone("03-1234567"), "+97231234567");
  assert.equal(normalizePhone("+1 (415) 555-2671"), "+14155552671");
  assert.equal(normalizePhone("12345"), null);
  assert.equal(normalizePhone("0501234567 ext 4"), null);
});

test("Israeli subscriber numbers must match their area prefix in every dialing format", () => {
  for (const prefix of ["2", "3", "4", "8", "9", "50", "55", "59", "72", "77"]) {
    const subscriber = prefix + "2345678";
    for (const dial of ["0", "+972", "00972", "972"]) {
      assert.equal(normalizePhone(dial + subscriber), "+972" + subscriber);
      assert.equal(normalizePhone(dial + subscriber.slice(0, -1)), null);
      assert.equal(normalizePhone(dial + subscriber + "9"), null);
    }
  }
  assert.equal(normalizePhone("+972 50 234"), null);
  assert.equal(normalizePhone("\u2066+972 72-234-5678\u2069"), "+972722345678");
  assert.equal(normalizePhone("00 44 7700 900123"), "+447700900123");
});

test("truncated mobile numbers do not become new guests or mask a usable contact number", () => {
  const [wrong, mixed] = prepareContactPreview(
    fromPickedContacts([
      { name: ["דנה"], tel: ["050-234567"] },
      { name: ["אורי"], tel: ["+972 50-234567", "052–2345678"] },
    ]),
    [],
  );
  assert.equal(wrong.status, "invalid_phone");
  assert.equal(wrong.selectedPhone, null);
  assert.equal(mixed.status, "ready");
  assert.deepEqual(mixed.normalizedPhones, ["+972522345678"]);
});

test("picker, vCard and pasted RTL numbers match the same invitation despite phone formatting", () => {
  const saved = [{ id: "family", phone: "050\u05be001\u05be5123" }];
  const entries = [
    ...fromPickedContacts([{ name: ["איילה"], tel: ["050\u2011001\u20115123"] }]),
    ...parseVCardContacts(
      "BEGIN:VCARD\r\nFN:איילה\r\nTEL;VALUE=uri:tel:+972\u202f50\u00a0001\u20075123\r\nEND:VCARD",
    ),
    { fullName: "איילה", phones: ["\u2066+972500015123\u2069"] },
  ];
  const preview = prepareContactPreview(entries, saved);
  assert.equal(preview.length, 3);
  for (const row of preview) {
    assert.equal(row.status, "existing_guest");
    assert.equal(row.existingGuestId, "family");
    assert.equal(row.matchedPhone, "+972500015123");
  }
  assert.deepEqual(
    prepareContactPreview(entries, []).map((row) => row.status),
    ["ready", "duplicate_import", "duplicate_import"],
  );
  assert.equal(normalizePhone("\u061c+1 (415) 555\u20102671"), "+14155552671");
  assert.equal(normalizePhone("050\u2011001\u20115123;ext=1"), null);
  assert.equal(normalizePhone("0500015123/0500015124"), null);
});

test("classifies horizontal touch swipes without taking over vertical scrolling", () => {
  assert.equal(classifyContactSwipe(90, 8, "touch"), "invite");
  assert.equal(classifyContactSwipe(-90, 8, "touch"), "decline");
  assert.equal(classifyContactSwipe(20, -110, "touch"), null);
  assert.equal(classifyContactSwipe(20, 110, "touch"), null);
  assert.equal(classifyContactSwipe(80, 75, "touch"), null);
  assert.equal(classifyContactSwipe(40, 4, "touch"), null);
  assert.equal(classifyContactSwipe(8, -90, "mouse"), "maybe");
  assert.equal(classifyContactSwipe(8, 90, "mouse"), "skip");
});

test("undo restores the previous decision and skips already saved rows", () => {
  const history = [
    { index: 0, previous: undefined },
    { index: 1, previous: undefined },
    { index: 1, previous: "decline" },
  ];
  assert.deepEqual(rewindContactDecision({ 0: "invite", 1: "maybe" }, history, new Set([0])), {
    choices: { 0: "invite", 1: "decline" },
    history: history.slice(0, 2),
  });
  assert.deepEqual(
    rewindContactDecision({ 0: "invite", 1: "decline" }, history.slice(0, 2), new Set([0])),
    {
      choices: { 0: "invite" },
      history: history.slice(0, 1),
    },
  );
  assert.equal(rewindContactDecision({ 0: "invite" }, history.slice(0, 1), new Set([0])), null);
});

test("summarizes swipe progress while keeping declined and maybe contacts local", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה", phones: ["0501234567"] },
      { fullName: "אורי", phones: ["0521234567"] },
      { fullName: "נועה", phones: ["0541234567"] },
      { fullName: "כפול", phones: ["0501234567"] },
    ],
    [],
  );
  assert.deepEqual(
    summarizeContactDecisions(rows, { 0: "invite", 1: "decline", 2: "maybe" }, new Set([0])),
    {
      eligible: 3,
      decided: 3,
      undecided: 0,
      percent: 100,
      invited: 1,
      declined: 1,
      maybe: 1,
      skipped: 0,
      blocked: 1,
      saved: 1,
    },
  );
});

test("saving selected invitees can happen before review ends and retry excludes confirmed rows", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה", phones: ["0501234567"] },
      { fullName: "אורי", phones: ["0521234567"] },
      { fullName: "נועה", phones: ["0541234567"] },
      { fullName: "רוני", phones: ["0581234567"] },
    ],
    [],
  );
  const choices = { 0: "invite", 2: "invite", 3: "invite" };
  assert.equal(summarizeContactDecisions(rows, choices, new Set()).undecided, 1);
  assert.deepEqual(getPendingInvitedContactIndexes(rows, choices, new Set()), [0, 2, 3]);
  assert.deepEqual(getPendingInvitedContactIndexes(rows, choices, new Set([0])), [2, 3]);
  // A response without confirmation is kept out of retry even if its DB commit is unknown.
  assert.deepEqual(getPendingInvitedContactIndexes(rows, choices, new Set([0]), new Set([2])), [3]);
  assert.deepEqual(
    getPendingInvitedContactIndexes(rows, choices, new Set([0, 3]), new Set([2])),
    [],
  );
});

test("progress handles undecided and zero eligible contacts", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה", phones: ["0501234567"] },
      { fullName: "אורי", phones: ["0521234567"] },
    ],
    [],
  );
  const partial = summarizeContactDecisions(rows, { 0: "invite" }, new Set());
  assert.equal(partial.undecided, 1);
  assert.equal(partial.percent, 50);
  const empty = summarizeContactDecisions([], {}, new Set());
  assert.equal(empty.undecided, 0);
  assert.equal(empty.percent, 0);
});

test("a large contact review is complete only after the final eligible decision", () => {
  const rows = prepareContactPreview(
    Array.from({ length: 201 }, (_, i) => ({ fullName: "אור", phones: ["050" + (1000000 + i)] })),
    [],
  );
  const choices = { 0: "invite" };
  const first = summarizeContactDecisions(rows, choices, new Set());
  assert.ok(first.percent > 0 && first.percent < 1);
  for (let i = 1; i < 200; i++) choices[i] = "skip";
  const almost = summarizeContactDecisions(rows, choices, new Set());
  assert.equal(almost.undecided, 1);
  assert.ok(almost.percent > 99 && almost.percent < 100);
  choices[200] = "decline";
  assert.equal(summarizeContactDecisions(rows, choices, new Set()).percent, 100);
});

test("invited category summary follows draft order and separates saved from pending", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה", phones: ["0501234567"] },
      { fullName: "אורי", phones: ["0521234567"] },
      { fullName: "נועה", phones: ["0541234567"] },
      { fullName: "רוני", phones: ["0581234567"] },
    ],
    [],
  );
  assert.deepEqual(
    summarizeInvitedByCategory(
      rows,
      { 0: "invite", 1: "invite", 2: "invite", 3: "decline" },
      { 0: "friends", 1: "family", 2: "deleted" },
      [
        { id: "family", name: "משפחה" },
        { id: "friends", name: "חברים" },
      ],
      new Set([0]),
    ),
    [
      { categoryId: "family", name: "משפחה", count: 1, saved: 0, uncertain: 0, pending: 1 },
      { categoryId: "friends", name: "חברים", count: 1, saved: 1, uncertain: 0, pending: 0 },
      { categoryId: null, name: "ללא קטגוריה", count: 1, saved: 0, uncertain: 0, pending: 1 },
    ],
  );
});

test("uncertain invited contacts require verification rather than counting as pending save", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה", phones: ["0501234567"] },
      { fullName: "אורי", phones: ["0521234567"] },
      { fullName: "נועה", phones: ["0541234567"] },
    ],
    [],
  );
  const [family] = summarizeInvitedByCategory(
    rows,
    { 0: "invite", 1: "invite", 2: "invite" },
    { 0: "family", 1: "family", 2: "family" },
    [{ id: "family", name: "משפחה" }],
    new Set([0]),
    new Set([1]),
  );
  assert.deepEqual(family, {
    categoryId: "family",
    name: "משפחה",
    count: 3,
    saved: 1,
    uncertain: 1,
    pending: 1,
  });
  assert.equal(family.count, family.saved + family.uncertain + family.pending);
});

test("bulk category assignment changes only unsaved invited contacts", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה", phones: ["0501234567"] },
      { fullName: "אורי", phones: ["0521234567"] },
      { fullName: "נועה", phones: ["0541234567"] },
      { fullName: "כפול", phones: ["0501234567"] },
    ],
    [],
  );
  const choices = { 0: "invite", 1: "invite", 2: "decline", 3: "invite" };
  const original = { 0: "old", 1: "old", 2: "old", 3: "old" };
  const available = new Set(["new"]);
  assert.deepEqual(
    assignCategoryToPendingInvites(rows, choices, original, new Set([0]), "new", available),
    {
      assignments: { 0: "old", 1: "new", 2: "old", 3: "old" },
      count: 1,
    },
  );
  assert.deepEqual(
    assignCategoryToPendingInvites(rows, choices, original, new Set([0]), null, available),
    {
      assignments: { 0: "old", 2: "old", 3: "old" },
      count: 1,
    },
  );
  assert.deepEqual(
    assignCategoryToPendingInvites(rows, choices, original, new Set([0, 1]), "new", available),
    {
      assignments: original,
      count: 0,
    },
  );
  assert.throws(() =>
    assignCategoryToPendingInvites(rows, choices, original, new Set(), "missing", available),
  );
});

test("builds an invited guest draft with chosen group size, category and default side", () => {
  const row = prepareContactPreview([{ fullName: " דנה ", phones: ["0501234567"] }], [])[0];
  assert.deepEqual(buildInvitedContactDraft(row, row.selectedPhone, 3, "חברים"), {
    full_name: "דנה",
    phone: "+972501234567",
    group_size: 3,
    group_category: "חברים",
    side: "משותף",
  });
  assert.throws(() => buildInvitedContactDraft(row, "+972541234567", 3, null));
  assert.throws(() => buildInvitedContactDraft(row, row.selectedPhone, 0, null));
});

test("keeps guest side independent of the chosen category", () => {
  const row = prepareContactPreview([{ fullName: "דנה", phones: ["0501234567"] }], [])[0];
  assert.deepEqual(buildInvitedContactDraft(row, row.selectedPhone, 2, "חברים", "חתן"), {
    full_name: "דנה",
    phone: "+972501234567",
    group_size: 2,
    group_category: "חברים",
    side: "חתן",
  });
  assert.equal(buildInvitedContactDraft(row, row.selectedPhone, 2, null, "כלה").side, "כלה");
  assert.throws(() => buildInvitedContactDraft(row, row.selectedPhone, 2, null, "אחר"));
});

test("category names reject empty, overlong and duplicate labels", () => {
  assert.equal(normalizeDraftCategoryName("  חברים טובים  ", []), "חברים טובים");
  assert.equal(normalizeDraftCategoryName(" ", []), null);
  assert.equal(normalizeDraftCategoryName("א".repeat(61), []), null);
  assert.equal(normalizeDraftCategoryName("חברים", ["חברים"]), null);
  assert.equal(normalizeDraftCategoryName("חברים", ["חברים"], "חברים"), "חברים");
});

test("manual paste accepts spreadsheet columns and RTL phone lines in selection order", () => {
  const parsed = parsePastedContacts(
    "\ufeffשם מלא\tטלפון\r\n\r\n דנה לוי  050-123-4567 \nמשפחת כהן, \u2066+972 50 1234567\u2069\rג׳ני\t0044 7700 900123\nאור (03) 1234567",
  );
  assert.ok(parsed.ok);
  const rows = prepareContactPreview(parsed.contacts, [{ id: "prior", phone: "031234567" }]);
  assert.deepEqual(
    rows.map(({ fullName, selectedPhone, status }) => [fullName, selectedPhone, status]),
    [
      ["דנה לוי", "+972501234567", "ready"],
      ["משפחת כהן", "+972501234567", "duplicate_import"],
      ["ג׳ני", "+447700900123", "ready"],
      ["אור", "+97231234567", "existing_guest"],
    ],
  );
  assert.ok(parsed.contacts.every((entry) => !("givenName" in entry)));
});

test("manual paste rejects an ambiguous line as a whole with only its physical line number", () => {
  for (const text of [
    "שם בלי טלפון",
    "רועי,",
    "0501234567",
    "שם0501234567",
    "שם\t0501234567\tהערה פרטית",
    "שם,0501234567,0521234567",
    "שם 0501234567 0521234567",
    "דנה 0500000001, 0520000002",
    "דנה +972 50-000-0001\t0520000002",
    "(03) 1234567 דנה;0520000002",
    "דנה +9720501234567",
    "דנה 0501234567 שלוחה 3",
    "0500000000,0521111111",
    "שם\tטלפון",
  ]) {
    assert.deepEqual(parsePastedContacts("סיון 0501234567\r\n\n" + text + "\nתום 0520001122"), {
      ok: false,
      line: 3,
    });
  }
  for (const empty of ["", "  \r\n", "Name,Phone\n"]) {
    assert.deepEqual(parsePastedContacts(empty), { ok: false, line: null });
  }
});

test("a simple column header preserves punctuation without breaking existing mixed pairs", () => {
  const contacts = [{ fullName: "כהן, דנה", phones: ["0501234567"] }];
  assert.deepEqual(parsePastedContacts("שם\tנייד\nכהן, דנה\t0501234567"), { ok: true, contacts });
  assert.deepEqual(parsePastedContacts('Name,Phone\n"כהן, דנה",0501234567'), {
    ok: true,
    contacts,
  });
  assert.equal(parsePastedContacts("שם\tנייד\nכהן, דנה 0521234567\t0501234567").ok, false);
});

test("pasting a phone spreadsheet keeps structured greetings, multiple destinations and order", () => {
  const table = [
    "שם פרטי\tשם משפחה\tנייד\tטלפון 2\tהערות",
    "רוני\tכהן\t0500010001\t+44 7700 900456\tסודי",
    'שירה\tרו"ח\t0520010002\t\t',
    "קבוצה\tנוספת\t+972500010001\t\t",
  ].join("\r\n");
  const result = parsePastedContacts("\uFEFF\n" + table);
  assert.deepEqual(result, { ok: true, contacts: parseContactCsv(table) });
  assert.deepEqual(result.contacts[0], {
    fullName: "רוני כהן",
    givenName: "רוני",
    phones: ["0500010001", "+44 7700 900456"],
  });
  assert.deepEqual(
    prepareContactPreview(result.contacts, []).map((r) => r.status),
    ["ready", "ready", "duplicate_import"],
  );
  assert.ok(!JSON.stringify(result).includes("סודי"));
});

test("direction marks around CSV fields preserve the personal name and exclude fax numbers", () => {
  for (const separator of [",", ";", "\t"]) {
    const table = [
      ["שם מלא", '\u200f"שם פרטי"\u200f', "Phone 1 - \u2066Type\u2069", "Phone 1 - Value", "טלפון"],
      ["כהן דנה", "דנה", "\u200eWork Fax", "030001234", "0500012345"],
      ["בר טל", "טל", "\u2067פקס בבית\u2069", "030001235", "0500012346"],
    ]
      .map((row) => row.join(separator))
      .join("\r\n");
    const contacts = [
      { fullName: "כהן דנה", givenName: "דנה", phones: ["0500012345"] },
      { fullName: "בר טל", givenName: "טל", phones: ["0500012346"] },
    ];
    assert.deepEqual(parsePastedContacts(table), { ok: true, contacts });
    const parsed = parseContactCsv(table);
    assert.deepEqual(parsed, contacts);
    const rows = prepareContactPreview(parsed, [{ id: "other", phone: "030001234" }]);
    assert.deepEqual(rows.map(contactGreetingSuggestion), ["דנה", "טל"]);
    assert.deepEqual(
      rows.map((row) => row.selectedPhone),
      ["+972500012345", "+972500012346"],
    );
  }
});

test("numbered export types apply only to the corresponding phone values", () => {
  const csv = [
    "Name,Phone 1 - Label,Phone 1 - Value,Email 1 - Label,Phone 2 - Value",
    "יעל,Fax ::: Mobile,030001234 ::: 0500012345,Fax,0520012345",
    "אור,Work Fax,030001234,Fax,",
    "טל,Voice/Fax,030001234,Fax,",
  ].join("\n");
  const raw = parseContactCsv(csv);
  assert.deepEqual(
    raw.map((row) => row.phones),
    [["0500012345", "0520012345"], [], ["030001234"]],
  );
  assert.deepEqual(parsePastedContacts(csv), { ok: false, line: 3, format: "table" });
});

test("column headers are required to infer more than one number and must match every pasted row", () => {
  const table = 'Phone 1 - Value,Name,First Name,Email\n0500010001,"כהן, דנה",דנה,private';
  assert.deepEqual(parsePastedContacts(table), {
    ok: true,
    contacts: [{ fullName: "כהן, דנה", givenName: "דנה", phones: ["0500010001"] }],
  });
  for (const broken of [
    "0500010002,שירה",
    '0500010002,"שירה,שירה,private',
    "0500010002,שירה 0500010003,שירה,private",
    "0521234567:::bad,שירה,שירה,private",
    "0521234567,שירה,שירה,private,0500010003",
    ",שירה,שירה,private",
  ]) {
    const result = parsePastedContacts(table + "\n\n" + broken);
    assert.equal(result.ok, false);
    assert.equal(result.line, 4);
    assert.ok(!JSON.stringify(result).includes("private"));
  }
});

test("multiple pasted vCards keep only contact fields and refuse a partial or mixed clipboard", () => {
  const card = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "N:לוי;טל;;;",
    "TEL:0500010001",
    "item1.TEL:tel:+972520010002",
    "NOTE:private",
    "EMAIL:private",
    "PHOTO:private",
    "END:VCARD",
  ].join("\r\n");
  assert.deepEqual(parsePastedContacts("\n" + card + "\n\n" + card), {
    ok: true,
    contacts: Array.from({ length: 2 }, () => ({
      givenName: "טל",
      fullName: "טל לוי",
      phones: ["0500010001", "+972520010002"],
    })),
  });
  for (const extra of [
    "BEGIN:VCARD\nFN:private",
    "private 0520010002",
    "END:VCARD",
    "BEGIN:VCARD\nEND:VCARD",
  ]) {
    const result = parsePastedContacts(card + "\n" + extra);
    assert.ok(!result.ok);
    assert.ok(!JSON.stringify(result).includes("private"));
  }
});

test("phone line separators cannot merge a prior guest's number into a different recipient", () => {
  const parsed = parsePastedContacts("אור 0500000001\u2028דנה,0520000002\u2029צוות 2\t0540000003");
  assert.ok(parsed.ok);
  assert.deepEqual(
    prepareContactPreview(parsed.contacts, [{ id: "prior", phone: "0500000001" }]).map(
      ({ fullName, status }) => [fullName, status],
    ),
    [
      ["אור", "existing_guest"],
      ["דנה", "ready"],
      ["צוות 2", "ready"],
    ],
  );
});

test("manual paste keeps thousands of selected rows without truncation", () => {
  const parsed = parsePastedContacts(
    Array.from({ length: 2100 }, (_, i) => "שם " + i + "\t050" + (1000000 + i)).join("\n"),
  );
  assert.ok(parsed.ok);
  assert.equal(parsed.contacts.length, 2100);
  assert.equal(parsed.contacts.at(-1).phones[0], "0501002099");
});

test("parses quoted CSV, Hebrew headers, and multiple phone columns", () => {
  const rows = parseContactCsv('שם,טלפון,Phone 2\n"כהן, דנה",0501234567,+972541234567\nאורי,,');
  assert.deepEqual(rows, [
    { fullName: "כהן, דנה", phones: ["0501234567", "+972541234567"] },
    { fullName: "אורי", phones: [] },
  ]);
});

test("Hebrew abbreviations never join a name to the next contact's number", () => {
  for (const separator of [",", ";", "\t"]) {
    const csv = [
      ['דוא"ל', "שם", "שם פרטי", "טלפון"],
      ["private", 'דנה רו"ח', "דנה", "0501000451"],
      ["private", 'נועם מנכ"ל', "נועם", "0501000452"],
      ["private", 'רות צה"ל', "רות", "0501000453"],
    ]
      .map((row) => row.join(separator))
      .join("\r\n");
    const rows = prepareContactPreview(parseContactCsv(csv), [
      { id: "existing", phone: "+972501000452" },
    ]);
    assert.deepEqual(
      rows.map(({ fullName, givenName, selectedPhone, status }) => [
        fullName,
        givenName,
        selectedPhone,
        status,
      ]),
      [
        ['דנה רו"ח', "דנה", "+972501000451", "ready"],
        ['נועם מנכ"ל', "נועם", "+972501000452", "existing_guest"],
        ['רות צה"ל', "רות", "+972501000453", "ready"],
      ],
    );
  }
});

test("unquoted Hebrew initials coexist with escaped quotes and multiline fields", () => {
  const csv = [
    '"שם";"טלפון";"הערה, פנימית"',
    '"לוי, דנה רו""ח";0501000451;"line one',
    'private;0501000450"',
    'נועם מנכ"ל;0501000452;private',
  ].join("\n");
  assert.deepEqual(parseContactCsv(csv), [
    { fullName: 'לוי, דנה רו"ח', phones: ["0501000451"] },
    { fullName: 'נועם מנכ"ל', phones: ["0501000452"] },
  ]);
});

test("a Hebrew mobile column is checked against existing guests even after a landline", () => {
  const csv =
    "שם מלא,טלפון,טלפון נייד,טלפון פקס,טלפון לחירום\nנועה לב,030001234,0501234567,040001234,0507654321";
  const expected = [{ fullName: "נועה לב", phones: ["030001234", "0501234567"] }];
  assert.deepEqual(parseContactCsv(csv), expected);
  assert.deepEqual(parsePastedContacts(csv.replaceAll(",", "\t")), {
    ok: true,
    contacts: expected,
  });
  const rows = prepareContactPreview(parseContactCsv(csv), [
    { id: "saved", phone: "+972501234567" },
  ]);
  assert.equal(rows[0].status, "existing_guest");
  assert.equal(rows[0].matchedPhone, "+972501234567");
  assert.deepEqual(reviewContactSelection(rows, {}, new Set(), "", "all").eligible, []);
  const fresh = prepareContactPreview(parseContactCsv(csv), []);
  assert.deepEqual(reviewContactSelection(fresh, {}, new Set(), "", "all").eligible, []);
});

test("Hebrew contact columns retain the first name, label pairing and source order", () => {
  const csv = [
    "שם פרטי,שם משפחה,טלפון 2 – ערך,טלפון 1 - סוג,טלפון 1 - ערך,טלפון 2 – תווית,הערות",
    "יעל,בר,0520012345,פקס בעבודה,030001234,נייד,0501234567",
    "גיל,לב,0520012346,נייד,0540012345,זימונית,0501234567",
  ].join("\n");
  const contacts = [
    { fullName: "יעל בר", givenName: "יעל", phones: ["0520012345"] },
    { fullName: "גיל לב", givenName: "גיל", phones: ["0540012345"] },
  ];
  assert.deepEqual(parseContactCsv(csv), contacts);
  assert.deepEqual(parsePastedContacts(csv.replaceAll(",", "\t")), { ok: true, contacts });
  assert.deepEqual(parseContactCsv("שם,טלפון נייד\nיעל,0520012345"), [
    { fullName: "יעל", phones: ["0520012345"] },
  ]);
});

test("numbered phone types cannot be overwritten by a second label or a different export", () => {
  const mixed = [
    "שם,טלפון 1 - סוג,טלפון 1,טלפון 1 - תווית,Phone 1 - Label,Phone 1 - Value",
    "אור,פקס,030001234,עבודה,Mobile,0501234567",
    "טל,עבודה,0501234568,נייד,Pager,030001235",
    "דנה,זימונית ::: נייד,030001236 ::: 0521234567,עבודה,Fax,030001237",
  ].join("\n");
  const contacts = [
    { fullName: "אור", phones: ["0501234567"] },
    { fullName: "טל", phones: ["0501234568"] },
    { fullName: "דנה", phones: ["0521234567"] },
  ];
  assert.deepEqual(parseContactCsv(mixed), contacts);
  assert.deepEqual(parsePastedContacts(mixed), { ok: true, contacts });
  for (const labels of ["טלפון 1 - סוג,טלפון 1 - תווית", "Phone 1 - Type,טלפון 1 - תווית"]) {
    const faxOnly = "שם,טלפון 1 - ערך," + labels + "\nאור,030001234,פקס,עבודה";
    assert.deepEqual(parseContactCsv(faxOnly), [{ fullName: "אור", phones: [] }]);
    assert.deepEqual(parsePastedContacts(faxOnly), { ok: false, line: 2, format: "table" });
  }
});

test("parses Google Contacts CSV and semicolon separated exports", () => {
  assert.deepEqual(
    parseContactCsv(
      "Given Name,Family Name,Phone 1 - Value,Phone 2 - Value\nדנה,כהן,0501234567,0521234567",
    ),
    [{ fullName: "דנה כהן", phones: ["0501234567", "0521234567"], givenName: "דנה" }],
  );
  assert.deepEqual(parseContactCsv("שם;טלפון\nאורי;0501234567"), [
    { fullName: "אורי", phones: ["0501234567"] },
  ]);
});

test("fax-only vCard destinations never become invitations, matches or duplicates", () => {
  const cards = [
    "BEGIN:VCARD",
    "VERSION:2.1",
    "FN:יעל",
    "TEL;WORK;FAX:030001234",
    "END:VCARD",
    "BEGIN:VCARD",
    "VERSION:3.0",
    "FN:נועה",
    "TEL;TYPE=work,Fax:030001234",
    "item1.TEL;TYPE=CELL,PREF:0500012345",
    "END:VCARD",
    "BEGIN:VCARD",
    "VERSION:4.0",
    "FN:שחר",
    'TEL;TYPE="work,f',
    ' ax":tel:+97230001234',
    'TEL;X-LABEL="fax;TYPE=FAX":0520012345',
    "END:VCARD",
  ].join("\r\n");
  const raw = parseVCardContacts(cards);
  assert.deepEqual(
    raw.map((row) => row.phones),
    [[], ["0500012345"], ["0520012345"]],
  );
  assert.deepEqual(parsePastedContacts(cards), { ok: true, contacts: raw });
  const rows = prepareContactPreview(raw, [{ id: "another", phone: "030001234" }]);
  assert.deepEqual(
    rows.map((row) => row.status),
    ["missing_phone", "ready", "ready"],
  );
  assert.deepEqual(reviewContactSelection(rows, {}, new Set(), "", "all").eligible, [1, 2]);
});

test("pager-only lines do not compete with a phone or match an existing guest", () => {
  const vcf = [
    "BEGIN:VCARD",
    "VERSION:2.1",
    "FN:דנה",
    "TEL;PAGER:030123456",
    "TEL;CELL:0501234567",
    "END:VCARD",
    "BEGIN:VCARD",
    "VERSION:3.0",
    "FN:נועם",
    'item1.TEL;TYPE="work,pa',
    ' ger":030123456',
    "END:VCARD",
    "BEGIN:VCARD",
    "FN:רועי",
    "TEL;TYPE=pager,voice:030123458",
    'TEL;X-LABEL="pager":0501234568',
    "END:VCARD",
  ].join("\r\n");
  const raw = parseVCardContacts(vcf);
  assert.deepEqual(
    raw.map((c) => c.phones),
    [["0501234567"], [], ["030123458", "0501234568"]],
  );
  assert.deepEqual(parsePastedContacts(vcf), { ok: true, contacts: raw });
  const rows = prepareContactPreview(raw, [{ id: "prior", phone: "030123456" }]);
  assert.equal(rows[0].status, "ready");
  assert.equal(rows[0].selectedPhone, "+972501234567");
  assert.equal(rows[1].status, "missing_phone");
});

test("grouped vCard labels apply to their number before matching guests or choosing a greeting", () => {
  const cards = [
    "BEGIN:VCARD",
    "FN:גל לוי",
    "item1.TEL;TYPE=WORK,PREF:030015863",
    "item2.TEL;TYPE=HOME:0520015863",
    "ITEM1.X-ABLabel:\u2067פקס בעבו",
    " דה\u2069",
    "END:VCARD",
    "BEGIN:VCARD",
    "FN:רון",
    "item1.X-ABLabel:Pager",
    "item1.TEL:0500015864",
    "END:VCARD",
    "BEGIN:VCARD",
    "FN:אור",
    "item1.TEL:0500015864",
    "END:VCARD",
  ].join("\r\n");
  const raw = parseVCardContacts(cards);
  assert.deepEqual(raw, [
    { fullName: "גל לוי", phones: ["0520015863"] },
    { fullName: "רון", phones: [] },
    { fullName: "אור", phones: ["0500015864"] },
  ]);
  assert.deepEqual(parsePastedContacts(cards), { ok: true, contacts: raw });
  const rows = prepareContactPreview(raw, [{ id: "unrelated", phone: "030015863" }]);
  assert.deepEqual(
    rows.map((row) => row.status),
    ["ready", "missing_phone", "ready"],
  );
  assert.equal(rows[0].selectedPhone, "+972520015863");
  assert.equal(contactGreetingSuggestion(rows[0]), "גל");
  assert.deepEqual(reviewContactSelection(rows, {}, new Set(), "", "all").eligible, [0, 2]);
});

test("group labels cannot hide an explicit phone, another group's line or an ungrouped number", () => {
  const [card] = parseVCardContacts(
    [
      "BEGIN:VCARD",
      "FN:זיו",
      "a.X-ABLabel:_$!<HomeFAX>!$_",
      "a.TEL:030015864",
      "a.TEL;TYPE=VOICE:030015865",
      "b.TEL:030015864",
      "b.X-ABLabel:Voice/Fax",
      "c.TEL;CELL:0500015866",
      "c.X-ABLabel:זימונית",
      "d.TEL:0500015867",
      "NOTE;ENCODING=QUOTED-PRINTABLE:private=",
      "d.X-ABLabel:Fax",
      "X-ABLabel:Pager",
      "TEL:0520015868",
      "END:VCARD",
    ].join("\n"),
  );
  assert.deepEqual(card, {
    fullName: "זיו",
    phones: ["030015865", "030015864", "0500015866", "0500015867", "0520015868"],
  });
});

test("pager labels in exported and pasted tables exclude only their corresponding number", () => {
  const csv = [
    "Name,Phone 1 - Type,Phone 1 - Value,Phone 2 - Value",
    "דנה,Work Pager ::: Mobile,030123456 ::: 0501234567,",
    "רועי,זימונית,030123456,0501234568",
    "נועם,Voice/Pager,030123457,",
  ].join("\n");
  const raw = parseContactCsv(csv);
  assert.deepEqual(
    raw.map((c) => c.phones),
    [["0501234567"], ["0501234568"], ["030123457"]],
  );
  assert.deepEqual(parsePastedContacts(csv), { ok: true, contacts: raw });
});

test("a phone explicitly shared with fax remains usable irrespective of parameter order", () => {
  for (const type of [
    'TYPE="voice,fax"',
    "TYPE=FAX;TYPE=cell",
    "VOICE;FAX",
    "TYPE=FAX,text",
    "TYPE=textphone,FAX",
  ]) {
    const [row] = parseVCardContacts(
      ["BEGIN:VCARD", "FN:גל", "TEL;" + type + ":030001234", "END:VCARD"].join("\n"),
    );
    assert.deepEqual(row.phones, ["030001234"]);
  }
});

test("parses folded vCards and N fallback without importing unrelated fields", () => {
  const rows = parseVCardContacts(
    "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:דנה כהן\r\nTEL;TYPE=CELL:050-123-4567\r\nTEL;TYPE=HOME:+972541234567\r\nNOTE:private\r\nEND:VCARD\r\nBEGIN:VCARD\r\nN:לוי;אורי;;;\r\nTEL:0521234567\r\nEND:VCARD",
  );
  assert.deepEqual(rows, [
    { fullName: "דנה כהן", phones: ["050-123-4567", "+972541234567"] },
    { fullName: "אורי לוי", phones: ["0521234567"], givenName: "אורי" },
  ]);
});

test("decodes Hebrew vCard 2.1 names across quoted-printable soft breaks", () => {
  const cards = [
    "\uFEFFBEGIN:VCARD",
    "VERSION:2.1",
    "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=D7=9C=D7=95=D7=99;=D7=93=D7=A0=D7=94;;;",
    "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=D7=93=D7=A0=",
    "=D7=94 =D7=9C=D7=95=D7=99",
    "TEL;CELL:0501234567",
    "item1.TEL;encoding=quoted-printable:tel=3A=2B97254=",
    " 1234567",
    "END:VCARD",
  ].join("\r\n");
  const rows = parseVCardContacts(cards);
  assert.deepEqual(rows, [
    { fullName: "דנה לוי", givenName: "דנה", phones: ["0501234567", "+972541234567"] },
  ]);
  const [preview] = prepareContactPreview(rows, []);
  assert.equal(preview.status, "ready");
  assert.equal(contactGreetingSuggestion(preview), "דנה");
});

test("encoded characters in a vCard 2.1 surname cannot become a recipient greeting", () => {
  for (const [surname, expected] of [
    ["לוי=3Bכהן", "לוי;כהן"],
    ["לוי=3=\r\nbכהן", "לוי;כהן"],
    ["לוי=5C", "לוי\\"],
  ]) {
    const vcf = [
      "BEGIN:VCARD",
      "VERSION:2.1",
      "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:" + surname + ";=D7=93=D7=A0=D7=94;;;",
      "TEL;CELL:0501234567",
      "END:VCARD",
    ].join("\r\n");
    const imported = parseVCardContacts(vcf);
    assert.deepEqual(imported, [
      { fullName: "דנה " + expected, givenName: "דנה", phones: ["0501234567"] },
    ]);
    assert.deepEqual(parsePastedContacts(vcf), { ok: true, contacts: imported });
    assert.equal(contactGreetingSuggestion(prepareContactPreview(imported, [])[0]), "דנה");
  }
  const invalid = "BEGIN:VCARD\nN;ENCODING=QUOTED-PRINTABLE:לוי;דנה;;;=FF\nEND:VCARD";
  assert.throws(() => parseVCardContacts(invalid), /קידוד.*VCF/);
});

test("keeps vCard folding, escaping and empty FN fallback local to each contact", () => {
  const cards = [
    "BEGIN:VCARD",
    "FN: ",
    "N;ENCODING=QUOTED-PRINTABLE;CHARSET=UTF-8:Levi\\;Cohen;=D7=",
    " =93=D7=A0=D7=94;;;",
    "NOTE;ENCODING=QUOTED-PRINTABLE:private=",
    "TEL:0501111111",
    "PHOTO;ENCODING=b:YmFk",
    " FN:private",
    "TEL:0502222222",
    "END:VCARD",
    "BEGIN:VCARD",
    "VERSION:4.0",
    "FN:יהלי\\, ",
    " כהן",
    "TEL;VALUE=uri:tel:+972503333333",
    "NOTE;ENCODING=QUOTED-PRINTABLE:=FF",
    "END:VCARD",
  ].join("\n");
  assert.deepEqual(parseVCardContacts(cards), [
    { fullName: "דנה Levi;Cohen", givenName: "דנה", phones: ["0502222222"] },
    { fullName: "יהלי, כהן", phones: ["+972503333333"] },
  ]);
});

test("vCard name delimiters distinguish escaped backslashes from literal semicolons", () => {
  const cases = [
    ["לוי;דנה;;;", "דנה לוי"],
    ["לוי\\;כהן;דנה;;;", "דנה לוי;כהן"],
    ["לוי\\\\;דנה;;;", "דנה לוי\\"],
    ["לוי\\\\\\;כהן;דנה;;;", "דנה לוי\\;כהן"],
  ];
  for (const [name, fullName] of cases) {
    const contacts = parseVCardContacts(
      ["BEGIN:VCARD", "N:" + name, "item1.TEL;TYPE=CELL:0501234567", "END:VCARD"].join("\r\n"),
    );
    assert.deepEqual(contacts, [{ fullName, givenName: "דנה", phones: ["0501234567"] }]);
    assert.equal(contactGreetingSuggestion(prepareContactPreview(contacts, [])[0]), "דנה");
  }
});

test("preserves percent signs in encoded names and accepts folded property parameters", () => {
  const vCard = [
    "BEGIN:VCARD",
    "FN;CHARSET=UTF-8;",
    ' encoding="quoted-printable":=D7=93=D7=A0=D7=94 %20 =3D',
    "TEL:0501234567",
    "END:VCARD",
  ].join("\r\n");
  assert.deepEqual(parseVCardContacts(vCard), [{ fullName: "דנה %20 =", phones: ["0501234567"] }]);
});

test("rejects malformed vCard name and phone encoding without disclosing private fields", () => {
  for (const field of [
    "FN;ENCODING=QUOTED-PRINTABLE:=D7",
    "TEL;ENCODING=QUOTED-PRINTABLE:=GG",
    "FN;ENCODING=QUOTED-PRINTABLE:name=",
    "N;ENCODING=QUOTED-PRINTABLE:name=\n PHOTO:private",
    "N;ENCODING=QUOTED-PRINTABLE:=00",
    "FN:\uFFFD",
  ]) {
    assert.throws(
      () => parseVCardContacts("BEGIN:VCARD\n" + field + "\nNOTE:private\nEND:VCARD"),
      (error) => /קידוד.*VCF/.test(error.message) && !error.message.includes("private"),
    );
  }
});

test("uses only structured given names for a recipient greeting", () => {
  assert.equal(normalizeRecipientFirstName(" דנה "), "דנה");
  assert.equal(normalizeRecipientFirstName("דנה כהן"), "דנה כהן");
  assert.equal(normalizeRecipientFirstName("דנה123"), null);
  assert.deepEqual(parseVCardContacts("BEGIN:VCARD\nFN:משפחת כהן\nTEL:0501234567\nEND:VCARD"), [
    { fullName: "משפחת כהן", phones: ["0501234567"] },
  ]);
});

test("suggests greetings only in review, preserving structured names and deliberate omissions", () => {
  const [contact] = fromPickedContacts([{ name: ["דנה כהן"], tel: ["0501234567"] }]);
  const [row] = prepareContactPreview([contact], []);
  assert.equal(contactGreetingSuggestion(row), "דנה");
  assert.equal(row.givenName, undefined);
  assert.equal(contactGreetingSuggestion({ ...row, givenName: "דנה לי" }), "דנה לי");
  assert.equal(contactGreetingSuggestion({ ...row, givenName: "" }), "");
  assert.equal(contactGreetingSuggestion({ ...row, fullName: "Anne-Marie Lévy" }), "Anne-Marie");
  assert.equal(contactGreetingSuggestion({ ...row, fullName: "אורי" }), "אורי");
});

test("direction marks cannot hide the usable picker name or make an empty contact eligible", () => {
  const contacts = fromPickedContacts([
    { name: ["\u200f\u200e", "\u2067ג׳ורג׳ לוי\u2069"], tel: ["0501112221"] },
    { name: ["\u061c \u202a\u202c"], tel: ["0501112222"] },
  ]);
  assert.deepEqual(
    contacts.map((item) => item.fullName),
    ["ג׳ורג׳ לוי", ""],
  );
  const rows = prepareContactPreview(
    [...contacts, { fullName: "\u200f", phones: ["0501112223"] }],
    [],
  );
  assert.deepEqual(
    rows.map((row) => row.status),
    ["ready", "missing_name", "missing_name"],
  );
  assert.equal(contactGreetingSuggestion(rows[0]), "ג׳ורג׳");
  assert.deepEqual(reviewContactSelection(rows, {}, new Set(), "", "all").eligible, [0]);
});

test("a structured family name alone is not a personal greeting in files or pasted tables", () => {
  const familyOnly = "Last Name,Phone\nSmith,0501112222";
  const family = [{ fullName: "Smith", phones: ["0501112222"], givenName: "" }];
  assert.deepEqual(parseContactCsv(familyOnly), family);
  assert.deepEqual(parsePastedContacts(familyOnly), { ok: true, contacts: family });
  const csv = [
    "Name,First Name,Last Name,Phone",
    ",,כהן,0501112221",
    "SMITH,,Smith,0501112222",
    "דנה לוי,,לוי,0501112223",
    "אורי בר,,,0501112224",
  ].join("\n");
  const contacts = parseContactCsv(csv);
  assert.deepEqual(parsePastedContacts(csv), { ok: true, contacts });
  const cards = parseVCardContacts(
    [
      "BEGIN:VCARD",
      "N:דה לוי;;;;",
      "TEL:0501112225",
      "END:VCARD",
      "BEGIN:VCARD",
      "N:כהן;;;;",
      "FN:\u200fכהן",
      "TEL:0501112226",
      "END:VCARD",
      "BEGIN:VCARD",
      "N:לוי;\u200fג׳ורג׳\u200f;;;",
      "TEL:0501112227",
      "END:VCARD",
    ].join("\r\n"),
  );
  const rows = prepareContactPreview([...contacts, ...cards], []);
  assert.deepEqual(
    rows.map((row) => row.fullName),
    ["כהן", "SMITH", "דנה לוי", "אורי בר", "דה לוי", "כהן", "ג׳ורג׳ לוי"],
  );
  assert.deepEqual(rows.map(contactGreetingSuggestion), ["", "", "דנה", "אורי", "", "", "ג׳ורג׳"]);
});

test("a leading structured surname is never offered as a first name, even in reversed display order", () => {
  const table = [
    "Name,First Name,Last Name,Phone",
    "\u200fלוי   דנה,,לוי,0501112221",
    "SMITH Dana,,Smith,0501112222",
    "לוי דנה,דנה,לוי,0501112223",
    "דנה לוי,,לוי,0501112224",
    "Levine Dana,,Levi,0501112225",
  ].join("\n");
  const csv = parseContactCsv(table);
  assert.deepEqual(parsePastedContacts(table), { ok: true, contacts: csv });
  const cards = parseVCardContacts(
    [
      "BEGIN:VCARD",
      "FN:Smith Dana",
      "N:Smith;;;;",
      "TEL:0501112226",
      "END:VCARD",
      "BEGIN:VCARD",
      "N:כהן;נועה;;;",
      "FN:כהן נועה",
      "TEL:0501112227",
      "END:VCARD",
    ].join("\r\n"),
  );
  const rows = prepareContactPreview([...csv, ...cards], []);
  assert.deepEqual(rows.map(contactGreetingSuggestion), [
    "",
    "",
    "דנה",
    "דנה",
    "Levine",
    "",
    "נועה",
  ]);
  assert.equal(rows[0].fullName, "לוי   דנה");
  assert.equal(contactGreetingSuggestion({ ...rows[0], givenName: "דנה" }), "דנה");
});

test("does not suggest a name for ambiguous contacts or unselectable numbers", () => {
  const [row] = prepareContactPreview([{ fullName: "דנה כהן", phones: ["0501234567"] }], []);
  for (const fullName of [
    "משפחת לוי",
    "יואב ומיכל כהן",
    "דנה & גל",
    "מר לוי",
    "Cohen Family",
    "נועה 2",
  ]) {
    assert.equal(contactGreetingSuggestion({ ...row, fullName }), "", fullName);
  }
  assert.equal(
    contactGreetingSuggestion({ ...row, normalizedPhones: ["+972501234567", "+972521234567"] }),
    "",
  );
  assert.equal(contactGreetingSuggestion({ ...row, status: "existing_guest" }), "");
});

test("parses grouped Apple vCard telephone properties", () => {
  assert.deepEqual(
    parseVCardContacts("BEGIN:VCARD\nFN:דנה\nitem1.TEL;TYPE=CELL:0501234567\nEND:VCARD"),
    [{ fullName: "דנה", phones: ["0501234567"] }],
  );
});

test("flags duplicate imported and existing guest numbers before any save", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה כהן", phones: ["0501234567"] },
      { fullName: "דנה אחרת", phones: ["+972501234567"] },
      { fullName: "אורי", phones: ["0521234567"] },
      { fullName: "בלי מספר", phones: [] },
      { fullName: "", phones: ["0531234567"] },
      { fullName: "שגוי", phones: ["12345"] },
    ],
    [{ id: "guest-1", phone: "+972521234567" }],
  );
  assert.deepEqual(
    rows.map((row) => row.status),
    [
      "ready",
      "duplicate_import",
      "existing_guest",
      "missing_phone",
      "missing_name",
      "invalid_phone",
    ],
  );
  assert.equal(rows[2].existingGuestId, "guest-1");
});

test("an unusable contact does not reserve its phone against a later valid contact", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "", phones: ["0501234567"] },
      { fullName: "דנה", phones: ["+972501234567"] },
      { fullName: "דנה נוספת", phones: ["0501234567"] },
    ],
    [],
  );
  assert.deepEqual(
    rows.map((row) => row.status),
    ["missing_name", "ready", "duplicate_import"],
  );
});

test("review identifies the phone that actually overlapped even if it was the second number", () => {
  const [original, duplicate, existing] = prepareContactPreview(
    [
      { fullName: "ראשון", phones: ["0500000101"] },
      { fullName: "שני", phones: ["0500000102", "00972500000101"] },
      { fullName: "שלישי", phones: ["0500000103", "+972500000104"] },
    ],
    [{ id: "guest-a", phone: "050-0000104" }],
  );
  assert.equal(original.matchedPhone, undefined);
  assert.equal(duplicate.matchedPhone, "+972500000101");
  assert.equal(existing.matchedPhone, "+972500000104");
  assert.equal(existing.existingGuestId, "guest-a");
  assert.equal(existing.selectedPhone, "+972500000103");
});

test("an existing guest still reserves all imported phones for duplicate detection", () => {
  const rows = prepareContactPreview(
    [
      { fullName: "דנה קיימת", phones: ["0501234567", "0521234567"] },
      { fullName: "דנה כפולה", phones: ["0521234567"] },
    ],
    [{ id: "guest-1", phone: "0501234567" }],
  );
  assert.deepEqual(
    rows.map((row) => row.status),
    ["existing_guest", "duplicate_import"],
  );
});

test("maps only selected name and telephone data from the browser contact picker", () => {
  assert.deepEqual(
    fromPickedContacts([
      { name: [" דנה כהן "], tel: [" 0501234567 ", ""] },
      { name: [], tel: ["0521234567"] },
    ]),
    [
      { fullName: "דנה כהן", phones: ["0501234567"] },
      { fullName: "", phones: ["0521234567"] },
    ],
  );
});

test("ignores unrequested photos and uses the first nonblank shared display name", () => {
  const icon = [new Blob(["photo"], { type: "image/png" })];
  assert.deepEqual(
    fromPickedContacts([
      { name: ["  ", " דנה כהן "], tel: ["0501234567"], icon },
      { name: ["יובל"], tel: [], icon },
    ]),
    [
      { fullName: "דנה כהן", phones: ["0501234567"] },
      { fullName: "יובל", phones: [] },
    ],
  );
});

test("keeps a selected contact image only in the local preview, not in the guest draft", () => {
  const photo = new Blob(["image"], { type: "image/png" });
  const svg = new Blob(["<svg />"], { type: "image/svg+xml" });
  const picked = fromPickedContacts(
    [
      { name: ["דנה"], tel: ["0501234567"], icon: [svg, photo] },
      { name: ["אורי"], tel: ["0521234567"], icon: [svg] },
    ],
    { includePhotos: true },
  );
  assert.equal(picked[0].photo, photo);
  assert.equal("photo" in picked[1], false);
  const preview = prepareContactPreview(picked, []);
  assert.equal(preview[0].photo, photo);
  assert.deepEqual(buildInvitedContactDraft(preview[0], preview[0].selectedPhone, 1, null), {
    full_name: "דנה",
    phone: "+972501234567",
    group_size: 1,
    group_category: null,
    side: "משותף",
  });
});
