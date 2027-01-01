// node tests/local-existing-contact-campaign.mjs <qa-dir> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";
import { interruptSubscriptionRefresh } from "./subscription-refresh-timeout.mjs";

assert.ok(process.argv.includes("--realtime"), "Use the isolated wedding-os-qa-sync stack");
const { app, API_URL, account, chromium, webkit, cleanupAccounts, service, checked } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const saveDraft = "save_workspace_rsvp_campaign_draft";
const saveNames = "save_workspace_recipient_names";
const importContacts = "import_workspace_contacts";
const listRsvp = "list_workspace_rsvps_with_link_id";
let stage = "seed local guest groups";
try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const guests = () => owner.rpc("list_workspace_guests", event);
  const names = () => owner.rpc("list_workspace_guest_recipient_names", event);
  const draft = () => owner.rpc("get_workspace_rsvp_campaign_draft", event);
  const add = async (group, phone, greeting) => {
    const [guest] = await owner.rpc("create_workspace_guest", {
      ...event,
      _full_name: group,
      _phone: phone,
      _group_size: 2,
    });
    if (greeting)
      await owner.rpc("set_workspace_guest_recipient_name", {
        ...event,
        _guest_id: guest.id,
        _expected_phone: phone,
        _first_name: greeting,
      });
    return guest;
  };
  const first = await add("משפחת שקד", "+972501000801", "נועה");
  const second = await add("משפחת לב", "+972501000802", "אורי");
  await add("בית אחד", "050-100-0803");
  await add("בית שני", "+972501000803");
  await add("מחוץ לקובץ", "+972501000804", "הילה");
  const multi = await add("כמה קווים", "+972501000810", "שחר");
  const initialGroups = await guests();
  const initialNames = await names();

  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(12000);
  const writes = [];
  let savingNames = false;
  await page.routeWebSocket(/.*/, (ws) => ws.close());
  await page.route("**/*", (route) => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (origin === app) return route.continue();
    if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
    if (pathname.startsWith("/rest/") && !["GET", "HEAD", "OPTIONS"].includes(req.method())) {
      const rpc = pathname.split("/").at(-1);
      if (!/^(list|get|is|has|can)_/.test(rpc)) {
        writes.push(rpc);
        if (rpc !== importContacts && rpc !== saveDraft && !(savingNames && rpc === saveNames))
          return route.abort();
      }
    }
    return route.continue();
  });
  stage = "sign in";
  await page.goto(app + "/guests");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/guests");

  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const check = (group) =>
    dialog.getByRole("checkbox", {
      name: "צירוף לטיוטה · " + group.full_name,
      exact: true,
    });
  const selected = button(dialog, "הכנת הודעה לקבוצות שנבחרו");
  const preview = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  const save = button(dialog, "שמור טיוטה");
  const close = button(dialog, "סגירת הטיוטה");
  async function review(csv, header = "שם פרטי,טלפון") {
    await button(page, "ייבוא אנשי קשר מהטלפון").click();
    await dialog.getByLabel("בחירת קובצי אנשי קשר", { exact: true }).setInputFiles({
      name: "contacts.csv",
      mimeType: "text/csv",
      buffer: Buffer.from([header, ...csv].join("\r\n")),
    });
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  }
  async function verifyRecipients(expected, selectedCount = Object.keys(expected).length) {
    await preview.waitFor();
    const ids = Object.keys(expected);
    await dialog
      .getByRole("group", { name: "קבוצות הזמנה שנבחרו: " + selectedCount, exact: true })
      .waitFor();
    const values = await preview
      .locator("option")
      .evaluateAll((options) => options.map((o) => o.value));
    assert.deepEqual(values.sort(), ids.sort());
    for (const id of ids) {
      await preview.selectOption(id);
      await dialog
        .locator("pre")
        .filter({ hasText: "היי " + expected[id] + "," })
        .waitFor();
    }
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  }
  async function conflictOnOpen(change) {
    // Change the destination only once the host has confirmed the audience.
    // A cached RSVP list must never authorize the reopened preview.
    const gate = Promise.withResolvers();
    await page.route(
      API_URL + "/rest/v1/rpc/" + listRsvp + "**",
      async (route) => {
        await gate.promise;
        await route.fallback();
      },
      { times: 1 },
    );
    try {
      await selected.click();
      await save.waitFor();
      assert.ok(await save.isDisabled());
      await change();
    } finally {
      gate.resolve();
    }
    await button(dialog, "המשך עם קבוצה מאומתת אחת").waitFor();
    assert.ok(await save.isDisabled());
    assert.equal(await preview.count(), 0);
  }

  async function reviewPicker(selection) {
    await page.evaluate((contacts) => {
      Object.defineProperty(navigator, "contacts", {
        value: {
          async getProperties() {
            return ["name", "tel"];
          },
          async select(fields, options) {
            if (
              !navigator.userActivation.isActive ||
              fields.join() !== "name,tel" ||
              !options.multiple
            )
              throw Error("Unexpected picker");
            return contacts;
          },
        },
      });
    }, selection);
    await button(page, "ייבוא אנשי קשר מהטלפון").tap();
    await button(dialog, "בחרו אנשי קשר מהמכשיר").tap();
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).tap();
  }

  stage = "existing groups on phone-only cards";
  const numbers = ["050-100-0801", "+972501000802", "0501000803", "0501000899"];
  if (mobile) {
    await reviewPicker(numbers.map((phone) => ({ tel: [phone] })));
  } else {
    await button(page, "ייבוא אנשי קשר מהטלפון").click();
    await dialog.getByLabel("בחירת קובצי אנשי קשר", { exact: true }).setInputFiles({
      name: "numbers.vcf",
      mimeType: "text/vcard",
      buffer: Buffer.from(
        numbers
          .map((phone) =>
            ["BEGIN:VCARD", "VERSION:3.0", "FN:", "TEL:" + phone, "END:VCARD"].join("\r\n"),
          )
          .join("\r\n"),
      ),
    });
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  }
  await dialog.getByText(/המספר משויך לקבוצה משפחת שקד/).waitFor();
  await dialog.getByText("המספר משויך לכמה קבוצות באירוע.").waitFor();
  assert.equal(await dialog.getByRole("checkbox", { name: /^צירוף לטיוטה/ }).count(), 2);
  assert.equal(await check(first).isChecked(), false);
  assert.equal(await check(second).isChecked(), false);
  assert.ok(await selected.isDisabled());
  await button(dialog, "בחירת כל הקבוצות הקיימות (2)").click();
  await selected.click();
  await verifyRecipients({ [first.id]: "נועה", [second.id]: "אורי" });
  await close.click();
  assert.deepEqual(writes, []);
  assert.deepEqual(await guests(), initialGroups);
  assert.deepEqual(await names(), initialNames);
  console.log(
    "PASS phone-only cards offer just the two unique existing groups with saved greetings and no writes",
  );
  await page.reload();

  stage = "searching a rejected line must not bulk select an unrelated destination";
  if (mobile) {
    await reviewPicker([
      { name: ["אור לוי"], tel: ["050222222", "0521234567"] },
      { name: ["אור כהן"], tel: ["0501000802", "050222222"] },
    ]);
  } else {
    await review(
      ["אור לוי,050222222,0521234567", "אור כהן,0501000802,050222222"],
      "שם,טלפון,טלפון 2",
    );
  }
  const phoneSearch = dialog.getByLabel("חיפוש אנשי קשר לפי שם או טלפון");
  await phoneSearch.fill("050-222-222");
  await check(second).waitFor();
  const decision = dialog.getByLabel("החלטה עבור אור לוי");
  await decision.waitFor();
  assert.equal(await button(dialog, "סימון להזמנה (1)").count(), 0);
  assert.equal(await button(dialog, "בחירת הקבוצות הקיימות בתוצאות (1)").count(), 0);
  assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
  assert.equal(await decision.inputValue(), "");
  assert.equal(await check(second).isChecked(), false);
  assert.equal(await dialog.getByText(/החיפוש תואם למספר אחר בכרטיס/).count(), 2);
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await phoneSearch.fill("אור");
  await button(dialog, "סימון להזמנה (1)").waitFor();
  await button(dialog, "בחירת הקבוצות הקיימות בתוצאות (1)").waitFor();
  await phoneSearch.fill("+972 50 100 0802");
  await button(dialog, "בחירת הקבוצות הקיימות בתוצאות (1)").click();
  assert.ok(await check(second).isChecked());
  await check(second).uncheck();
  await phoneSearch.fill("050222222");
  await check(second).check();
  await selected.click();
  await verifyRecipients({ [second.id]: "אורי" });
  await close.click();
  await decision.selectOption("invite");
  assert.equal(await decision.inputValue(), "invite");
  assert.deepEqual(writes, []);
  assert.deepEqual(await guests(), initialGroups);
  console.log(
    "PASS rejected phone stays searchable, both bulk actions skip it, individual review works",
  );
  await page.reload();

  stage = "one contact with a shared line and two distinct existing destinations";
  if (mobile) {
    await reviewPicker([
      {
        name: ["בית משותף"],
        tel: ["0501000803", "0501000801", "+972501000802", "050-100-0802"],
      },
    ]);
  } else {
    await review(
      ["בית משותף,0501000803,0501000801,+972501000802"],
      "שם פרטי,טלפון,טלפון 2,טלפון 3",
    );
  }
  await dialog.getByText("המספר משויך לכמה קבוצות באירוע.").waitFor();
  assert.equal(await dialog.getByRole("checkbox", { name: /^צירוף לטיוטה/ }).count(), 2);
  assert.equal(await dialog.getByRole("button", { name: /^בחירת כל הקבוצות הקיימות/ }).count(), 0);
  for (const group of [first, second]) {
    const phone = await check(group).evaluate(
      (el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent,
    );
    assert.ok(phone === group.phone);
  }
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  assert.ok(await selected.isDisabled());
  if (mobile) await check(second).tap();
  else await check(second).check();
  assert.ok(!(await check(first).isChecked()));
  await selected.click();
  await verifyRecipients({ [second.id]: "אורי" });
  await close.click();
  await check(first).check();
  await selected.click();
  await verifyRecipients({ [first.id]: "נועה", [second.id]: "אורי" });
  await close.click();
  assert.deepEqual(writes, []);
  assert.deepEqual(await guests(), initialGroups);
  assert.deepEqual(await names(), initialNames);
  console.log("PASS one card, two separately chosen existing groups and one excluded shared phone");
  await page.reload();

  stage = "repeat phone, filtered selection and several destinations";
  await review(
    [
      "כינוי,0501000801,",
      "כינוי נוסף,+972501000801,",
      "חבר,0501000802,",
      "כמה קווים,0501000810,0501000811",
    ],
    "שם פרטי,טלפון,טלפון 2",
  );
  await check(multi).waitFor();
  assert.equal(await check(first).count(), 2);
  assert.equal(await button(dialog, "בחירת כל הקבוצות הקיימות (2)").count(), 1);
  const search = dialog.getByLabel("חיפוש אנשי קשר לפי שם או טלפון");
  await search.fill("כינוי");
  await button(dialog, "בחירת הקבוצות הקיימות בתוצאות (1)").click();
  await search.fill("");
  assert.ok(await check(first).first().isChecked());
  assert.ok(await check(first).last().isChecked());
  assert.ok(!(await check(multi).isChecked()) && !(await check(second).isChecked()));
  await check(multi).check();
  await selected.click();
  await verifyRecipients({ [first.id]: "נועה", [multi.id]: "שחר" });
  await close.click();
  await button(dialog, "ניקוי כל הבחירה בקבוצות קיימות").click();
  assert.ok(await selected.isDisabled());
  console.log(
    "PASS filtered matches count each group once and several numbers require an explicit choice",
  );
  await page.reload();
  stage = "only existing contacts, no implicit selection";
  await review(["כינוי,0501000801", "חבר,0501000802", "משותף,0501000803"]);
  await dialog.getByText("המספר משויך לכמה קבוצות באירוע.").waitFor();
  assert.equal(await dialog.getByRole("checkbox", { name: /^צירוף לטיוטה/ }).count(), 2);
  assert.ok(await selected.isDisabled());
  assert.ok(!(await check(first).isChecked()) && !(await check(second).isChecked()));
  await check(first).check();
  assert.ok(await selected.isEnabled());
  await check(first).uncheck();
  assert.ok(await selected.isDisabled());
  stage = "bulk choice preserves the two stored greetings and group identities";
  await button(dialog, "בחירת כל הקבוצות הקיימות (2)").click();
  assert.ok((await check(first).isChecked()) && (await check(second).isChecked()));
  await selected.click();
  await verifyRecipients({ [first.id]: "נועה", [second.id]: "אורי" });
  assert.deepEqual(writes, []);
  assert.deepEqual(await guests(), initialGroups);
  assert.deepEqual(await names(), initialNames);
  await close.click();
  stage = "another partner creates a duplicate while opening";
  await conflictOnOpen(() => add("שותף למספר", "050-100-0801"));
  assert.deepEqual(writes, []);
  console.log(
    "PASS existing-only opt-in, bulk selection, saved greetings, shared number exclusion and recheck",
  );

  stage = "one new and one existing contact";
  await page.reload();
  await review(["חבר,0501000802", "שירה,0501000805"]);
  await button(dialog, "סימון להזמנה (1)").click();
  await check(second).check();
  stage = "failed list refresh after a successful contact import";
  const guestRead = API_URL + "/rest/v1/rpc/list_workspace_guests**";
  const releaseRetry = Promise.withResolvers();
  let reads = 0;
  await page.route(guestRead, async (route) => {
    if (route.request().method() === "OPTIONS") return route.fallback();
    reads++;
    if (reads === 2) await releaseRetry.promise;
    if (reads <= 2) return route.fulfill({ status: 408, json: { message: "Local read timeout" } });
    return route.fallback();
  });
  await button(dialog, "שמור את המוזמן שנבחר").click();
  const retry = button(dialog, "רענון רשימת המוזמנים");
  const locked = async () => {
    assert.equal(await selected.count(), 0);
    assert.equal(await button(dialog, "הכנת הודעה לקבוצות שנשמרו").count(), 0);
    assert.deepEqual(writes, [importContacts]);
  };
  await retry.waitFor({ timeout: 4000 });
  await locked();
  assert.equal((await guests()).length, initialGroups.length + 2);
  stage = "one read on double click and another failed refresh";
  try {
    const request = page.waitForRequest(
      (req) => req.method() === "POST" && req.url().includes("/rpc/list_workspace_guests"),
    );
    await retry.evaluate((element) => {
      element.click();
      element.click();
    });
    await request;
    assert.ok(await retry.isDisabled());
    await locked();
  } finally {
    releaseRetry.resolve();
  }
  await retry.click();
  await selected.waitFor();
  assert.equal(reads, 3);
  await page.unroute(guestRead);
  assert.equal(await retry.count(), 0);
  assert.ok(await check(second).isChecked());
  assert.deepEqual(writes, [importContacts]);
  stage = "subscription interruption in the import review";
  const resume = button(dialog, "בדיקה חוזרת של המנוי");
  await interruptSubscriptionRefresh(page, API_URL, () => resume.waitFor({ timeout: 16000 }));
  await locked();
  await resume.click();
  await selected.waitFor();
  assert.ok(await check(second).isChecked());
  await selected.click();
  const imported = (await guests()).find((row) => row.full_name === "שירה");
  await verifyRecipients({ [second.id]: "אורי", [imported.id]: "שירה" });
  assert.deepEqual(writes, [importContacts]);
  await close.click();
  console.log(
    "PASS list retry, subscription recovery, one import and retained explicit recipients",
  );

  stage = "new-only audience after removing an existing contact";
  await check(second).uncheck();
  await button(dialog, "הכנת הודעה לקבוצות שנשמרו").click();
  const current = await guests();
  assert.equal(current.length, initialGroups.length + 2);
  const added = current.find((row) => row.full_name === "שירה");
  await verifyRecipients({ [added.id]: "שירה" });
  await close.click();
  stage = "mixed audience only after explicit selection";
  await check(second).check();
  await selected.click();
  await verifyRecipients({ [second.id]: "אורי", [added.id]: "שירה" });
  assert.deepEqual(writes, [importContacts]);
  await save.click();
  await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
  const saved = await draft();
  assert.equal(saved[0].draft.selectionKind, "manual");
  assert.deepEqual([...saved[0].draft.manualGuestIds].sort(), [second.id, added.id].sort());
  await close.click();
  stage = "second contact changes phone before revalidation";
  await conflictOnOpen(() =>
    owner.rpc("update_workspace_guest_details", {
      _guest_id: second.id,
      _phone: "+972501000806",
      _side: second.side ?? "משותף",
    }),
  );
  assert.deepEqual(await draft(), saved);
  assert.deepEqual(writes, [importContacts, saveDraft]);
  const replies = await owner.rpc(listRsvp, event);
  assert.equal(replies.length, current.length);
  assert.ok(
    replies.every(
      (row) => row.link_active === false && row.sent_at === null && row.responded_at === null,
    ),
  );
  console.log(
    "PASS new-only after deselection, explicit mixed audience, saved draft and changed number blocked",
  );

  stage = "review missing greetings for existing groups only";
  const structured = await add("משפחת גפן", "+972501000820");
  const inferred = await add("משפחת סלע", "+972501000821");
  const manual = await add("משפחת שמש", "+972501000822");
  const ambiguous = await add("משפחת ניר", "+972501000823");
  const beforeNames = await names();
  const beforeGroups = await guests();
  await page.reload();
  await review(
    [
      "כינוי גפן,דנה לי,0501000820",
      "עדי סלע,,0501000821",
      "דור שמש,דור,0501000822",
      "גל ניר,גל,0501000823",
      "תום ניר,תום,+972501000823",
      "כינוי שונה,אור,0501000810",
    ],
    "שם,שם פרטי,טלפון",
  );
  await button(dialog, "בחירת כל הקבוצות הקיימות (5)").click();
  await selected.click();
  const editor = dialog
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: "שמות פנייה אישיים" }) });
  await editor.locator("summary").click();
  const input = (group) =>
    editor.getByText(group.full_name, { exact: true }).locator("..").getByLabel("שם פרטי לפנייה");
  await button(editor, "מילוי שמות מאנשי הקשר (3)").waitFor();
  for (const group of [structured, inferred, manual, ambiguous])
    assert.equal(await input(group).inputValue(), "");
  assert.equal(await input(multi).inputValue(), "שחר");
  stage = "bulk fill preserves manual and saved names and skips conflicting cards";
  await input(manual).fill("דורון");
  await button(editor, "מילוי שמות מאנשי הקשר (2)").click();
  const edits = { [structured.id]: "דנה לי", [inferred.id]: "עדי", [manual.id]: "דורון" };
  await verifyRecipients({ ...edits, [multi.id]: "שחר" }, 5);
  assert.equal(await input(ambiguous).inputValue(), "");
  assert.deepEqual(writes, [importContacts, saveDraft]);
  assert.deepEqual(await names(), beforeNames);

  stage = "explicit names save persists only the three local edits";
  savingNames = true;
  await button(editor, "שמרו את כל השמות (3)").click();
  await button(editor, "שמרו את כל השמות (0)").waitFor();
  savingNames = false;
  assert.deepEqual(writes, [importContacts, saveDraft, saveNames]);
  const afterNames = await names();
  assert.equal(afterNames.length, beforeNames.length + 3);
  for (const prior of beforeNames)
    assert.deepEqual(
      afterNames.find((row) => row.guest_id === prior.guest_id),
      prior,
    );
  for (const [id, expected] of Object.entries(edits))
    assert.equal(afterNames.find((row) => row.guest_id === id)?.first_name, expected);
  assert.deepEqual(await guests(), beforeGroups);
  assert.deepEqual(await draft(), saved);
  console.log("PASS existing contact suggestions, explicit local fill, preview and separate save");

  stage = "one bulk action spans three pages and only the selected existing groups";
  const large = Array.from({ length: 101 }, (_, index) => ({
    ...event,
    _request_id: randomUUID(),
    _full_name: "קבוצה קיימת " + (index + 1),
    _phone: "+97250" + (3100000 + index),
    _side: "משותף",
    _group_size: 1,
    _first_name: null,
    _group_category: null,
  }));
  const existingIds = [];
  for (let start = 0; start < large.length; start += 100) {
    const batch = await owner.rpc(importContacts, {
      ...event,
      _contacts: large.slice(start, start + 100),
    });
    for (const row of batch) {
      assert.equal(row.outcome, "created");
      existingIds.push(row.imported_guest_id);
    }
  }
  const greetingAt = (index) => ["אביב", "רותם", "ספיר"][index % 3];
  await page.reload();
  await review(large.map(({ _phone }, index) => greetingAt(index) + "," + _phone));
  await button(dialog, "בחירת כל הקבוצות הקיימות (101)").click();
  await selected.click();
  await editor.locator("summary").click();
  await editor.getByText("עמוד 1 מתוך 3", { exact: true }).waitFor();
  await button(editor, "מילוי שמות מאנשי הקשר (101)").click();
  await preview.waitFor();
  assert.equal(await preview.locator("option").count(), 101);
  for (const i of [0, 50, 100]) {
    await preview.selectOption(existingIds[i]);
    await dialog
      .locator("pre")
      .filter({ hasText: "היי " + greetingAt(i) + "," })
      .waitFor();
  }
  assert.deepEqual(await names(), afterNames);
  assert.deepEqual(writes, [importContacts, saveDraft, saveNames]);
  savingNames = true;
  await button(editor, "שמרו את כל השמות (101)").click();
  await button(editor, "שמרו את כל השמות (0)").waitFor();
  savingNames = false;
  assert.deepEqual(writes, [importContacts, saveDraft, saveNames, saveNames]);
  const checkedNames = new Map((await names()).map((row) => [row.guest_id, row.first_name]));
  assert.equal(checkedNames.size, afterNames.length + 101);
  existingIds.forEach((id, i) => assert.equal(checkedNames.get(id), greetingAt(i)));
  console.log(
    "PASS one local fill, one explicit save, 101 distinct existing groups across three pages",
  );

  stage = "simulated device selection, filtered suggestions and phone normalization";
  const left = await add("בית הדר", "050-100-0830");
  const right = await add("בית כרמל", "+972501000831");
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "contacts", {
      value: {
        async getProperties() {
          return ["name", "tel"];
        },
        async select(fields, options) {
          if (fields.join() !== "name,tel" || !options.multiple) throw Error("Unexpected picker");
          return [
            { name: ["נעמה הדר"], tel: ["+972501000830"] },
            { name: ["תמר כרמל"], tel: ["0501000831"] },
          ];
        },
      },
    });
  });
  await page.reload();
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  await button(dialog, "בחרו אנשי קשר מהמכשיר").click();
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  await button(dialog, "בחירת כל הקבוצות הקיימות (2)").click();
  await selected.click();
  await editor.locator("summary").click();
  const nameSearch = editor.getByLabel("חיפוש שמות פנייה");
  await nameSearch.fill("הדר");
  await button(editor, "מילוי שמות מאנשי הקשר (1)").click();
  await nameSearch.fill("");
  assert.equal(await input(left).inputValue(), "נעמה");
  assert.equal(await input(right).inputValue(), "");
  await button(editor, "מילוי שמות מאנשי הקשר (1)").click();
  await verifyRecipients({ [left.id]: "נעמה", [right.id]: "תמר" });
  assert.deepEqual(writes, [importContacts, saveDraft, saveNames, saveNames]);

  stage = "a concurrent saved greeting stops the whole suggestion batch";
  await owner.rpc("set_workspace_guest_recipient_name", {
    ...event,
    _guest_id: right.id,
    _expected_phone: right.phone,
    _first_name: "רות",
  });
  savingNames = true;
  await button(editor, "שמרו את כל השמות (2)").click();
  await button(editor, "השתמשו בשם השמור").waitFor();
  savingNames = false;
  const finalNames = await names();
  assert.equal(finalNames.find((item) => item.guest_id === right.id)?.first_name, "רות");
  assert.equal(
    finalNames.some((item) => item.guest_id === left.id),
    false,
  );
  assert.equal(await input(left).inputValue(), "נעמה");
  assert.deepEqual(writes, [importContacts, saveDraft, saveNames, saveNames, saveNames]);
  assert.deepEqual(await draft(), saved);
  console.log("PASS simulated contact picker, filtered hints and concurrent edit protection");

  stage = "expired access after a failed subscription read clears the selected audience";
  await page.reload();
  await review(["טל,0501000810"]);
  await check(multi).check();
  const beforeExpiry = [...writes];
  const savedBeforeExpiry = await draft();
  const setExpiry = async (days) => {
    const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString();
    checked(
      await service
        .from("subscriptions")
        .update({ trial_started_at: day(-10), trial_expires_at: day(days) })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "move local trial date",
    );
  };
  await interruptSubscriptionRefresh(page, API_URL, () => resume.waitFor({ timeout: 16000 }));
  await setExpiry(-1);
  await resume.click();
  await dialog.getByText(/סביבת העבודה במצב צפייה בלבד/).waitFor();
  assert.equal(await resume.count(), 0);
  assert.equal(await selected.count(), 0);
  assert.equal(await check(multi).count(), 0);
  await setExpiry(11);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await check(multi).waitFor();
  assert.equal(await check(multi).isChecked(), false);
  assert.ok(await selected.isDisabled());
  assert.deepEqual(writes, beforeExpiry);
  assert.deepEqual(await draft(), savedBeforeExpiry);
  console.log("PASS confirmed expiry clears the selection, renewal requires a fresh choice");
} catch (error) {
  // Never print account details, group identifiers or phone numbers from browser traces.
  const line = error.stack?.match(/local-existing-contact-campaign\.mjs:(\d+)/)?.[1];
  throw Error(
    "Local contact test failed during " + stage + " (" + error.name + ", line " + line + ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
