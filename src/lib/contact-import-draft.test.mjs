import assert from "node:assert/strict";
import test from "node:test";
import {
  contactGreetingSuggestion,
  parseVCardContacts,
  prepareContactPreview,
  reviewContactSelection,
} from "./contact-import.ts";
import {
  makeContactDraft,
  readContactDraft,
  contactDraftKey,
  shouldPurgeContactDraft,
  saveContactDraft,
  ContactDraftConflict,
  deleteContactDraft,
  loadContactDraft,
  clearAllContactDrafts,
  frozenContactCategoryIsCurrent,
} from "./contact-import-draft.ts";

const scope = { userId: "user-a", eventId: "event-a" };

test("an opted-in draft keeps the vCard suggestion separate from the chosen destination", () => {
  const cards = parseVCardContacts(
    "BEGIN:VCARD\nFN:דנה\nTEL:031112222\nTEL;TYPE=CELL,PREF:0501112222\nEND:VCARD",
  );
  const rows = prepareContactPreview(cards, []);
  for (const selected of [undefined, "+97231112222"]) {
    const draft = makeContactDraft({
      ...scope,
      now: 1000,
      rows,
      phones: selected ? { 0: selected } : {},
      choices: { 0: "invite" },
      groupSizes: {},
      categoryIds: {},
      sides: {},
      requests: new Map(),
      saved: new Set(),
    });
    const [restored] = readContactDraft(draft, scope, 1001).rows;
    assert.equal(restored.selectedPhone, selected ?? "+972501112222");
    assert.equal(restored.preferredPhoneIndex, 1);
    for (const invalid of [-1, 2, 0.5, "1"]) {
      assert.equal(
        readContactDraft(
          { ...draft, rows: [{ ...restored, preferredPhoneIndex: invalid }] },
          scope,
          1001,
        ),
        null,
      );
    }
  }
  assert.equal(prepareContactPreview(cards, [], "saved")[0].selectedPhone, "+97231112222");
});
const request = {
  _event_id: "event-a",
  _request_id: "d77288a2-1f2e-4aa2-8b4f-6a3c229adfed",
  _full_name: "דנה לוי",
  _group_size: 2,
  _phone: "+972541234567",
  _group_category: "חברים",
  _side: "כלה",
};

test("retains only a valid structured given name in an opted-in draft", () => {
  const draft = makeContactDraft({
    ...scope,
    now: 1_000,
    rows: [
      {
        fullName: "דנה לוי",
        givenName: " דנה ",
        phones: ["054-1234567"],
        normalizedPhones: ["+972541234567"],
        status: "ready",
        selectedPhone: "+972541234567",
      },
    ],
    choices: { 0: "invite" },
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  assert.equal(draft.rows[0].givenName, "דנה");
  assert.equal(readContactDraft(draft, scope, 1_001)?.rows[0].givenName, "דנה");
  assert.equal(
    readContactDraft({ ...draft, rows: [{ ...draft.rows[0], givenName: 123 }] }, scope, 1_001),
    null,
  );
});

const firstReceipt = {
  guestId: "ca391818-6f43-4aca-986d-fb361a242c04",
  phone: "+972547654321",
};
const pendingImport = {
  ...scope,
  now: 1_000,
  rows: [
    {
      fullName: "כבר נשמרה",
      normalizedPhones: [firstReceipt.phone],
      status: "ready",
    },
    {
      fullName: request._full_name,
      normalizedPhones: [request._phone],
      status: "ready",
    },
    {
      fullName: "שורה לעריכה",
      normalizedPhones: ["+972502000701"],
      status: "ready",
    },
  ],
  choices: { 0: "invite", 1: "invite", 2: "maybe" },
  phones: {},
  groupSizes: {},
  categoryIds: {},
  sides: {},
  requests: new Map([[1, request]]),
  saved: new Set([0]),
  receipts: [{ ...firstReceipt, index: 0, fullName: "כבר נשמרה" }],
};

test("bulk invitation still excludes shared numbers after device draft compaction and reload", () => {
  const contacts = [
    { fullName: "ראשונה", phones: ["0500001001"] },
    { fullName: "ייחודית", phones: ["0500001002"] },
    { fullName: "כמה מספרים", phones: ["0500001003", "0500001004"] },
  ];
  const omitted = [
    { fullName: "כפולה", phones: ["+972 50-000-1001", "0500001005"] },
    { fullName: "", phones: ["0500001004"] },
  ];
  const input = {
    ...pendingImport,
    choices: {},
    saved: new Set(),
    requests: new Map(),
    receipts: [],
  };
  const unique = prepareContactPreview(contacts, []);
  const additions = prepareContactPreview([...contacts, ...omitted], []).slice(contacts.length);
  let rows = [...unique, ...additions];
  for (let cycle = 0; cycle < 3; cycle++) {
    const review = reviewContactSelection(rows, {}, new Set(), "", "undecided");
    assert.deepEqual(review.eligible, [1]);
    assert.deepEqual(review.matches, [0, 1, 2]);
    const draft = readContactDraft(makeContactDraft({ ...input, rows }), scope, 1_001);
    assert.equal(draft.rows.length, 3);
    assert.doesNotMatch(JSON.stringify(draft), /כפולה|500001005/);
    assert.deepEqual(
      draft.rows.map((row) => row.sharedPhoneIndexes),
      [[0], undefined, [1]],
    );
    rows = prepareContactPreview(draft.rows, []);
  }
  assert.deepEqual(reviewContactSelection(unique, {}, new Set(), "", "all").eligible, [0, 1]);
});

test("restoring phone conflict flags requires valid positions within that contact", () => {
  const draft = makeContactDraft(pendingImport);
  const row = draft.rows[0];
  for (const sharedPhoneIndexes of [false, "0", [-1], [1], [0, 0], [0.1], ["0"]]) {
    assert.equal(
      readContactDraft({ ...draft, rows: [{ ...row, sharedPhoneIndexes }] }, scope, 1_001),
      null,
    );
  }
});

test("partial import keeps only group IDs and destinations apart from compacted draft rows", () => {
  const draft = makeContactDraft(pendingImport);
  assert.deepEqual(draft.receipts, [firstReceipt]);
  assert.ok(!JSON.stringify(draft).includes("כבר נשמרה"));
  assert.equal(draft.rows.length, 2);
  const restored = readContactDraft(structuredClone(draft), scope, 1_001);
  assert.deepEqual(restored.receipts, [firstReceipt]);
  assert.deepEqual(restored.rows[0].request, request);
  assert.equal(readContactDraft(draft, { ...scope, eventId: "other" }, 1_001), null);
  assert.equal(readContactDraft(draft, { ...scope, userId: "other" }, 1_001), null);
  assert.equal(readContactDraft(draft, scope, draft.expiresAt), null);
  const { receipts: _previous, ...legacy } = draft;
  assert.deepEqual(readContactDraft(legacy, scope, 1_001), legacy);
});

test("a completed import retains no destination even when undecided contacts remain", () => {
  const finished = makeContactDraft({ ...pendingImport, saved: new Set([0, 1]) });
  assert.equal(finished.rows.length, 1);
  assert.equal(finished.receipts, undefined);
  assert.ok(!JSON.stringify(finished).includes(firstReceipt.phone));
  assert.ok(!JSON.stringify(finished).includes(firstReceipt.guestId));
  const none = makeContactDraft({ ...pendingImport, receipts: [] });
  assert.equal(none.receipts, undefined);
});

test("malformed or repeated group references cannot silently change the resumed audience", () => {
  const draft = makeContactDraft(pendingImport);
  for (const receipts of [
    false,
    [null],
    [{ ...firstReceipt, guestId: "not-a-group" }],
    [{ ...firstReceipt, phone: "0547654321" }],
    [{ ...firstReceipt, phone: "+9720547654321" }],
    [{ ...firstReceipt, index: 1 }],
    [firstReceipt, firstReceipt],
  ]) {
    assert.equal(readContactDraft({ ...draft, receipts }, scope, 1_001), null);
  }
});

test("an unfinished group size never drops earlier receipts or changes an empty input to one", () => {
  for (const groupSize of ["", "1.5", "-2", "0", "1e2", "03"]) {
    const draft = makeContactDraft({ ...pendingImport, groupSizes: { 2: groupSize } });
    const resumed = readContactDraft(structuredClone(draft), scope, 1_001);
    assert.equal(resumed?.rows[1]?.groupSize, groupSize);
    assert.deepEqual(resumed.rows[0].request, request);
    assert.deepEqual(resumed.receipts, [firstReceipt]);
  }
});

test("resuming a card with an unusable given name never promotes its surname to a greeting", () => {
  const contacts = parseVCardContacts(
    "BEGIN:VCARD\r\nFN:כהן\r\nN:כהן;דנה 😊;;;\r\nTEL:0541234567\r\nEND:VCARD",
  );
  const rows = prepareContactPreview(
    [...contacts, { fullName: "רוני לוי", phones: ["0541234568"] }],
    [],
  );
  assert.deepEqual(rows.map(contactGreetingSuggestion), ["", "רוני"]);
  const draft = makeContactDraft({
    ...scope,
    now: 1_000,
    rows,
    choices: {},
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  assert.doesNotMatch(JSON.stringify(draft), /דנה/);
  const restored = readContactDraft(structuredClone(draft), scope, 1_001);
  assert.ok(restored);
  assert.deepEqual(prepareContactPreview(restored.rows, []).map(contactGreetingSuggestion), [
    "",
    "רוני",
  ]);
});

test("a deliberately cleared greeting stays empty after restoring the device draft", () => {
  const draft = makeContactDraft({
    ...scope,
    now: 1_000,
    rows: [
      {
        fullName: "דנה לוי",
        givenName: "",
        phones: ["0541234567"],
        normalizedPhones: ["+972541234567"],
        selectedPhone: "+972541234567",
        status: "ready",
      },
    ],
    choices: { 0: "invite" },
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  assert.equal(readContactDraft(draft, scope, 1_001)?.rows[0].givenName, "");
});

test("stores only unsaved normalized contacts and preserves an exact pending RPC request", () => {
  const photo = new Blob(["private photo"], { type: "image/png" });
  const draft = makeContactDraft({
    ...scope,
    now: 1_000,
    rows: [
      {
        fullName: "דנה לוי",
        phones: ["054-1234567"],
        normalizedPhones: ["+972541234567"],
        status: "ready",
        selectedPhone: "+972541234567",
        photo,
      },
      {
        fullName: "שמורה",
        phones: ["054-7654321"],
        normalizedPhones: ["+972547654321"],
        status: "ready",
        selectedPhone: "+972547654321",
      },
      {
        fullName: "לא תקין",
        phones: ["bad"],
        normalizedPhones: [],
        status: "invalid_phone",
        selectedPhone: null,
      },
    ],
    choices: { 0: "invite", 1: "invite" },
    phones: { 0: "+972541234567" },
    groupSizes: { 0: "2" },
    categoryIds: { 0: "category-a" },
    sides: { 0: "כלה" },
    requests: new Map([[0, request]]),
    saved: new Set([1]),
  });
  assert.equal(draft.rows.length, 1);
  assert.equal(draft.rows[0].fullName, "דנה לוי");
  assert.deepEqual(draft.rows[0].phones, ["+972541234567"]);
  assert.equal(draft.rows[0].decision, "invite");
  assert.equal(draft.rows[0].categoryId, "category-a");
  assert.deepEqual(draft.rows[0].request, request);
  assert.equal(JSON.stringify(draft).includes("private photo"), false);
  assert.equal(JSON.stringify(draft).includes("054-"), false);
  assert.equal(JSON.stringify(draft).includes("שמורה"), false);
  assert.equal(JSON.stringify(draft).includes("לא תקין"), false);
});

test("drafts are scoped to the user and event and expire after 30 days", () => {
  const draft = makeContactDraft({
    ...scope,
    now: 1_000,
    rows: [],
    choices: {},
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  assert.notEqual(
    contactDraftKey(scope),
    contactDraftKey({ userId: "user-b", eventId: "event-a" }),
  );
  assert.notEqual(
    contactDraftKey(scope),
    contactDraftKey({ userId: "user-a", eventId: "event-b" }),
  );
  assert.equal(readContactDraft(draft, scope, 1_001)?.schemaVersion, 1);
  assert.equal(readContactDraft(draft, { userId: "user-b", eventId: "event-a" }, 1_001), null);
  assert.equal(readContactDraft(draft, scope, draft.expiresAt), null);
});

test("restored pending request is frozen and rejected if it belongs to a different event", () => {
  const draft = makeContactDraft({
    ...scope,
    now: 1_000,
    rows: [
      {
        fullName: "דנה לוי",
        phones: ["054-1234567"],
        normalizedPhones: ["+972541234567"],
        status: "ready",
        selectedPhone: "+972541234567",
      },
    ],
    choices: { 0: "invite" },
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map([[0, request]]),
    saved: new Set(),
  });
  const loaded = readContactDraft(draft, scope, 1_001);
  assert.deepEqual(loaded?.rows[0].request, request);
  const corrupted = structuredClone(draft);
  corrupted.rows[0].request._event_id = "event-b";
  assert.equal(readContactDraft(corrupted, scope, 1_001), null);
});

test("an unresolved request stays durable when its phone later appears in the guest list", () => {
  const draft = makeContactDraft({
    ...scope,
    now: 1_000,
    rows: [
      {
        fullName: "דנה לוי",
        phones: ["+972541234567"],
        normalizedPhones: ["+972541234567"],
        status: "existing_guest",
        selectedPhone: "+972541234567",
      },
    ],
    choices: { 0: "invite" },
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map([[0, request]]),
    saved: new Set(),
  });
  assert.deepEqual(draft.rows[0].request, request);
});

test("a confirmed request disappears from the next persisted draft snapshot", () => {
  const draft = makeContactDraft({
    ...scope,
    now: 1_000,
    rows: [
      {
        fullName: "דנה לוי",
        phones: ["+972541234567"],
        normalizedPhones: ["+972541234567"],
        status: "ready",
        selectedPhone: "+972541234567",
      },
    ],
    choices: { 0: "invite" },
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map([[0, request]]),
    saved: new Set([0]),
  });
  assert.deepEqual(draft.rows, []);
});

test("expired and malformed drafts from other accounts are marked for cleanup", () => {
  const otherScope = { userId: "user-b", eventId: "event-b" };
  const other = makeContactDraft({
    ...otherScope,
    now: 1_000,
    rows: [],
    choices: {},
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  assert.equal(shouldPurgeContactDraft(other, 1_001), false);
  assert.equal(shouldPurgeContactDraft(other, other.expiresAt), true);
  assert.equal(shouldPurgeContactDraft({ ...other, schemaVersion: 2 }, 1_001), true);
});

function installDraftStorage(t) {
  const original = globalThis.indexedDB;
  t.after(() => {
    globalThis.indexedDB = original;
  });
  const records = new Map();
  const database = {
    objectStoreNames: { contains: () => true },
    close() {},
    transaction() {
      const transaction = { oncomplete: null, onerror: null, onabort: null };
      const complete = () => queueMicrotask(() => transaction.oncomplete?.());
      transaction.objectStore = () => ({
        put(value) {
          queueMicrotask(() => {
            records.set(value.key, structuredClone(value));
            complete();
          });
        },
        get(key) {
          const request = { result: undefined, onsuccess: null };
          queueMicrotask(() => {
            request.result = records.get(key);
            request.onsuccess?.();
            complete();
          });
          return request;
        },
        delete(key) {
          queueMicrotask(() => {
            records.delete(key);
            complete();
          });
        },
        clear() {
          queueMicrotask(() => {
            records.clear();
            complete();
          });
        },
        openCursor() {
          const keys = [...records.keys()];
          const request = { result: null, onsuccess: null };
          let index = 0;
          const next = () =>
            queueMicrotask(() => {
              const key = keys[index++];
              request.result =
                key === undefined
                  ? null
                  : {
                      value: records.get(key),
                      delete() {
                        records.delete(key);
                      },
                      continue: next,
                    };
              request.onsuccess?.();
              if (key === undefined) complete();
            });
          next();
          return request;
        },
      });
      return transaction;
    },
  };
  globalThis.indexedDB = {
    open() {
      const request = { result: database, onsuccess: null };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  };
  return records;
}

test("IndexedDB loading purges expired drafts across accounts, retains pending requests, and supports clearing all", async (t) => {
  const records = installDraftStorage(t);
  const live = makeContactDraft({
    ...scope,
    now: Date.now(),
    rows: [
      {
        fullName: "דנה לוי",
        phones: ["+972541234567"],
        normalizedPhones: ["+972541234567"],
        status: "ready",
        selectedPhone: "+972541234567",
      },
    ],
    choices: { 0: "invite" },
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map([[0, request]]),
    saved: new Set(),
  });
  const expired = makeContactDraft({
    userId: "old-user",
    eventId: "old-event",
    now: 1_000,
    rows: [],
    choices: {},
    phones: {},
    groupSizes: {},
    categoryIds: {},
    sides: {},
    requests: new Map(),
    saved: new Set(),
  });
  await saveContactDraft(expired);
  await saveContactDraft(live);
  const loaded = await loadContactDraft(scope);
  assert.deepEqual(loaded?.rows[0].request, request);
  assert.equal(records.has(expired.key), false);
  assert.equal(records.size, 1);
  await clearAllContactDrafts();
  assert.equal(records.size, 0);
});

test("closing another tab cannot restore a removed device draft or its pending requests", async (t) => {
  const records = installDraftStorage(t);
  const snapshot = makeContactDraft({ ...pendingImport, now: Date.now() });
  for (const remove of [deleteContactDraft, clearAllContactDrafts]) {
    const first = await saveContactDraft(snapshot);
    const other = await loadContactDraft(scope);
    assert.deepEqual(other, first);
    assert.deepEqual(await saveContactDraft(snapshot, other), first);
    await remove(scope, first);
    assert.equal(await loadContactDraft(scope), null);
    await assert.rejects(saveContactDraft(other), ContactDraftConflict);
    await assert.rejects(
      saveContactDraft(snapshot, other),
      (e) => e instanceof ContactDraftConflict && e.latest === null,
    );
    await assert.rejects(
      saveContactDraft({ ...snapshot, receipts: undefined }, other),
      ContactDraftConflict,
    );
    assert.equal(records.size, 0);
  }
});

test("a different tab cannot overwrite or delete an updated, replaced or recreated draft with the same timestamps", async (t) => {
  installDraftStorage(t);
  const snapshot = makeContactDraft({ ...pendingImport, now: Date.now() });
  const first = await saveContactDraft(snapshot);
  const edited = makeContactDraft({
    ...pendingImport,
    now: snapshot.createdAt,
    groupSizes: { 2: "3" },
  });
  const updated = await saveContactDraft(edited, first);
  assert.notEqual(updated.revision, first.revision);
  await assert.rejects(
    saveContactDraft(snapshot, first),
    (e) => e instanceof ContactDraftConflict && e.latest?.revision === updated.revision,
  );
  await assert.rejects(deleteContactDraft(scope, first), ContactDraftConflict);
  assert.deepEqual((await loadContactDraft(scope)).rows[1].groupSize, "3");
  const restored = await saveContactDraft(snapshot, updated);
  assert.notEqual(restored.revision, first.revision);
  await assert.rejects(deleteContactDraft(scope, first), ContactDraftConflict);
  const replaced = await saveContactDraft(snapshot, restored, true);
  assert.notEqual(replaced.revision, restored.revision);
  await assert.rejects(saveContactDraft(snapshot, restored), ContactDraftConflict);
  await deleteContactDraft(scope, replaced);
  const recreated = await saveContactDraft(snapshot);
  assert.notEqual(recreated.revision, replaced.revision);
  await assert.rejects(saveContactDraft(edited, replaced), ContactDraftConflict);
  await assert.rejects(deleteContactDraft(scope, replaced), ContactDraftConflict);
  await assert.rejects(saveContactDraft(edited), ContactDraftConflict);
  assert.deepEqual(await loadContactDraft(scope), recreated);
});

test("unversioned drafts retain pending requests and receive a revision on the first edit", async (t) => {
  const records = installDraftStorage(t);
  const snapshot = makeContactDraft({ ...pendingImport, now: Date.now() });
  records.set(snapshot.key, structuredClone(snapshot));
  const original = await loadContactDraft(scope);
  assert.deepEqual(original, snapshot);
  const edited = makeContactDraft({
    ...pendingImport,
    now: snapshot.createdAt,
    groupSizes: { 2: "4" },
  });
  const updated = await saveContactDraft(edited, original);
  assert.ok(updated.revision);
  assert.deepEqual(updated.rows[0].request, request);
  assert.deepEqual(updated.receipts, [firstReceipt]);
  await assert.rejects(deleteContactDraft(scope, original), ContactDraftConflict);
  assert.deepEqual(await loadContactDraft(scope), updated);
});

test("save checks the target user and event before writing a revision", async (t) => {
  const records = installDraftStorage(t);
  const draft = makeContactDraft({ ...pendingImport, now: Date.now() });
  await assert.rejects(
    saveContactDraft({ ...draft, key: "another:user" }),
    /LOCAL_DRAFT_SCOPE_MISMATCH/,
  );
  assert.equal(records.size, 0);
});

test("unavailable IndexedDB rejects instead of presenting a saved draft", async () => {
  const original = globalThis.indexedDB;
  globalThis.indexedDB = undefined;
  try {
    const draft = makeContactDraft({
      ...scope,
      now: Date.now(),
      rows: [],
      choices: {},
      phones: {},
      groupSizes: {},
      categoryIds: {},
      sides: {},
      requests: new Map(),
      saved: new Set(),
    });
    await assert.rejects(saveContactDraft(draft), /LOCAL_DRAFT_STORAGE_UNAVAILABLE/);
  } finally {
    globalThis.indexedDB = original;
  }
});

test("pending request retry stops when its selected category was renamed or deleted", () => {
  const categories = [{ id: "category-a", name: "חברים" }];
  assert.equal(frozenContactCategoryIsCurrent("category-a", "חברים", true, categories), true);
  assert.equal(
    frozenContactCategoryIsCurrent("category-a", "חברים", true, [
      { id: "category-a", name: "משפחה" },
    ]),
    false,
  );
  assert.equal(frozenContactCategoryIsCurrent("category-a", "חברים", true, []), false);
  assert.equal(frozenContactCategoryIsCurrent("category-a", "חברים", false, categories), false);
  assert.equal(frozenContactCategoryIsCurrent(undefined, undefined, true, categories), true);
});
