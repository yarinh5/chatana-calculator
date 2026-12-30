// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-contact-greetings.mjs <local QA directory> [Playwright package root] [--webkit] [--realtime]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { checkCampaignRecovery } from "./campaign-subscription-recovery.mjs";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, app, service, chromium, webkit } = localAuthFixture(false);
const admin = service.auth.admin;
const owner = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const browserType = engine === "webkit" ? webkit : chromium;
const contacts = [
  { name: "ג׳ני כהן", phone: "+972501000101", greeting: "ג׳ני" },
  { name: "משפחת לוי", phone: "+972501000102", greeting: "ג׳ורג׳" },
  { name: "יוסי הררי", phone: "+972501000103", greeting: null },
];
const invited = contacts.filter((contact) => contact.greeting);
const corrected = [{ ...invited[0], greeting: "עדן" }, invited[1]];
// Adjacent CSV records on opposite sides of the 100-contact retry boundary.
const csvRecipients = [
  { name: 'דנה רו"ח בדיקה 99', greeting: "דנה", phone: "0501130099" },
  { name: 'נועם מנכ"ל בדיקה 100', greeting: "נועם", phone: "0501130100" },
];
const importRpc = "import_workspace_contacts";
const draftRpc = "save_workspace_rsvp_campaign_draft";
const prepareMessage = "הכנת הודעה לקבוצות שנשמרו";
const customTemplate = "שלום $שם_פרטי, נשמח להיפגש! לאישור הגעה $קישור";
const writes = [];
const requests = [];
let firstCommitted = false;
let failShortBatch = false;

function checked({ error, data }) {
  if (error) throw Error("Local account or workspace request failed");
  return data;
}
const button = (root, name) => root.getByRole("button", { name, exact: true });
async function checkWidth(locator) {
  assert.ok(await locator.evaluate((el) => el.scrollWidth <= el.clientWidth), "Mobile overflow");
}

async function qaPage(browser, mobile, selection) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.route("**/*", async (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== app && origin !== API_URL) return route.abort();
    if (
      origin === API_URL &&
      route.request().method() !== "OPTIONS" &&
      pathname.startsWith("/rest/v1/rpc/")
    ) {
      const rpc = pathname.split("/").at(-1);
      if (!/^(get|list|has|can|is)_/.test(rpc)) {
        writes.push(rpc);
        if (route.request().method() !== "POST") return route.abort();
        if (rpc === draftRpc) return route.continue();
        if (rpc !== importRpc) return route.abort();
        requests.push(route.request().postDataJSON());
        if (failShortBatch && requests.at(-1)._contacts.length === 2) {
          failShortBatch = false;
          return route.abort("failed");
        }
        if (requests.length === 1) {
          // Commit the real batch, then drop only its response before the app can see it.
          const response = await route.fetch({ maxRedirects: 0 });
          firstCommitted = response.ok();
          await response.dispose();
          return route.abort("failed");
        }
      }
    }
    return route.continue();
  });
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|45321)\/)/, (ws) =>
    ws.close(),
  );
  if (mobile && selection !== null)
    await context.addInitScript(
      (picked) => {
        Object.defineProperty(navigator, "contacts", {
          value: {
            async getProperties() {
              return ["name", "tel"];
            },
            async select(fields, options) {
              if (!options.multiple || !fields.includes("name") || !fields.includes("tel"))
                throw Error("Expected a multi-contact selection");
              return picked;
            },
          },
        });
      },
      selection ?? contacts.map(({ name, phone }) => ({ name: [name], tel: [phone] })),
    );
  return context.newPage();
}

async function navigateToGuests(page) {
  await button(page, "תפריט").tap();
  await page.getByRole("menuitem", { name: "מוזמנים", exact: true }).tap();
  await page.waitForURL(app + "/guests");
}

async function stayInImport(page, action, type, pattern) {
  const wait = page.waitForEvent("dialog", { timeout: 4000 });
  const attempt = action();
  const prompt = await wait.catch(() => null);
  assert.ok(prompt, "Missing " + type + " at " + new URL(page.url()).pathname);
  await prompt.dismiss();
  await attempt;
  assert.equal(prompt.type(), type);
  if (pattern) assert.match(prompt.message(), pattern);
  for (const person of contacts) assert.ok(!prompt.message().includes(person.name));
  await page.waitForURL(app + "/guests", { timeout: 4000 });
}

async function incompleteDraft(browser, email, password) {
  const page = await qaPage(browser, true, [{ name: ["תמר גפן"], tel: [] }]);
  try {
    page.setDefaultTimeout(8000);
    await signIn(page, email, password);
    await navigateToGuests(page);
    const trigger = button(page, "ייבוא אנשי קשר מהטלפון");
    await trigger.tap();
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    await button(dialog, "בחרו אנשי קשר מהמכשיר").tap();
    const field = dialog.getByLabel("השלמת מספר טלפון");
    await field.fill("050-001-4315");
    const search = dialog.getByLabel("חיפוש אנשי קשר לפי שם או טלפון");
    await search.fill("אחר");
    await field.waitFor({ state: "hidden" });
    await search.fill("");
    assert.equal(await field.inputValue(), "050-001-4315", "Filtering cannot drop a correction");
    await stayInImport(page, () => page.evaluate(() => history.back()), "confirm", /תיקונ|תיקון/);
    await stayInImport(
      page,
      () => button(dialog, "סגור וזרוק בחירות שלא נשמרו").tap(),
      "confirm",
      /תיקונ|תיקון/,
    );
    assert.equal(await field.inputValue(), "050-001-4315");
    await button(dialog, "סגור וזרוק בחירות שלא נשמרו").focus();
    await page.keyboard.press("Shift+Tab");
    assert.ok(
      await dialog.evaluate((el) => el.contains(document.activeElement)),
      "Tab reached the background page",
    );
    assert.deepEqual(await deviceDrafts(page), []);
    assert.deepEqual(writes, []);
    page.once("dialog", (d) => d.accept());
    await button(dialog, "סגור וזרוק בחירות שלא נשמרו").tap();
    await dialog.waitFor({ state: "hidden" });
    await trigger.tap();
    assert.equal(await dialog.getByLabel("השלמת מספר טלפון").count(), 0);
    await button(dialog, "סגור וזרוק בחירות שלא נשמרו").tap();
    await dialog.waitFor({ state: "hidden" });
  } finally {
    await page.context().close();
  }
}

async function importContacts(page, eventId) {
  await navigateToGuests(page);
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  await button(dialog, "בחרו אנשי קשר מהמכשיר").click();
  await dialog.getByRole("tab", { name: "בוחרים את המוזמנים", selected: true }).waitFor();
  const firstCard = dialog.getByText(contacts[0].name, { exact: true });
  await firstCard.waitFor();
  const box = await firstCard.boundingBox();
  assert.ok(
    box && box.y >= 0 && box.y + box.height < page.viewportSize().height,
    "First card visible without scrolling",
  );
  await button(dialog, "להזמין").click();
  await button(dialog, "בטל בחירה אחרונה").click();
  await firstCard.waitFor();
  const swipe = async (name, delta) => {
    const heading = dialog.getByRole("heading", { name, exact: true });
    await heading.waitFor();
    const rect = await heading.boundingBox();
    const x = page.viewportSize().width / 2;
    const y = rect.y + rect.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y, { steps: 6 });
    await page.mouse.up();
  };
  await swipe(contacts[0].name, 105);
  await swipe(contacts[1].name, -105);
  await dialog.getByRole("heading", { name: contacts[2].name }).waitFor();
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  const decision = (i) => dialog.getByLabel("החלטה עבור " + contacts[i].name);
  assert.equal(await decision(0).inputValue(), "invite");
  assert.equal(await decision(1).inputValue(), "decline");
  assert.equal(await decision(2).inputValue(), "");
  await button(dialog, "סימון להזמנה (1)").tap();
  assert.equal(await decision(0).inputValue(), "invite");
  assert.equal(await decision(1).inputValue(), "decline");
  assert.equal(await decision(2).inputValue(), "invite");
  await button(dialog, "ביטול סימון מרוכז").tap();
  assert.equal(await decision(2).inputValue(), "");
  await stayInImport(page, () => page.evaluate(() => history.back()), "confirm", /בחיר|ייבוא/);
  await stayInImport(page, () => page.close({ runBeforeUnload: true }), "beforeunload");
  await stayInImport(
    page,
    () => button(dialog, "סגור וזרוק בחירות שלא נשמרו").tap(),
    "confirm",
    /בחיר|ייבוא/,
  );
  assert.equal(await decision(0).inputValue(), "invite");
  assert.equal(await decision(1).inputValue(), "decline");
  assert.equal(await decision(2).inputValue(), "");
  assert.deepEqual(
    await deviceDrafts(page),
    [],
    "Cancelled navigation cannot opt into contact storage",
  );
  assert.equal(requests.length, 0, "Picker and bulk actions must not post contacts");
  await decision(1).selectOption("invite");
  await decision(2).selectOption("decline");
  const review = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  const fields = contacts.map(({ name }) => review.getByLabel("שם לפנייה עבור " + name));
  const openReview = async () => {
    await button(dialog, "בדיקת שמות לפנייה").click();
    await review.waitFor();
    assert.equal(await fields[0].inputValue(), "ג׳ני");
    assert.equal(await fields[1].inputValue(), "");
    assert.equal(await fields[2].count(), 0);
  };
  await openReview();
  await checkWidth(review);
  await fields[0].fill("נועה");
  await fields[1].fill("עמית");
  await button(review, "ביטול").click();
  await review.waitFor({ state: "hidden" });
  await dialog.getByText("0 מתוך 2 עם שם לפנייה בטיוטה").waitFor();
  await openReview();
  for (const [i, person] of invited.entries()) await fields[i].fill(person.greeting);
  await button(review, "החילו על הטיוטה").click();
  await review.waitFor({ state: "hidden" });
  await dialog.getByText("2 מתוך 2 עם שם לפנייה בטיוטה").waitFor();
  await checkWidth(dialog);
  await dialog.getByRole("tab", { name: "ייבוא" }).click();
  await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר").waitFor();
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  await button(dialog, "בדיקת שמות לפנייה").click();
  const protectedDraft = () =>
    page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  await review.getByRole("searchbox").fill(contacts[0].name);
  assert.equal(await protectedDraft(), false, "Searching a saved draft must not block leaving");
  // Sample the first input turn, before the browser can paint or process Back.
  await page.evaluate(() => {
    window.addEventListener(
      "input",
      () =>
        queueMicrotask(() => {
          window.protectedOnFirstEdit = !window.dispatchEvent(
            new Event("beforeunload", { cancelable: true }),
          );
        }),
      { once: true },
    );
  });
  await fields[0].fill("הילה");
  assert.equal(await page.evaluate(() => window.protectedOnFirstEdit), true);
  await stayInImport(page, () => page.evaluate(() => history.back()), "confirm", /שמות/);
  assert.equal(await fields[0].inputValue(), "הילה");
  assert.ok(!JSON.stringify(await deviceDrafts(page)).includes("הילה"));
  await fields[0].fill(invited[0].greeting);
  assert.equal(await protectedDraft(), false, "Reverting the name must release the exit guard");
  await button(review, "ביטול").click();
  await review.waitFor({ state: "hidden" });
  assert.deepEqual(writes, [], "Reviewing names must never save guest or recipient data");
  const save = button(dialog, "שמור 2 מוזמנים שנבחרו");
  await save.click();
  await dialog.getByRole("alert").first().waitFor();
  assert.ok(firstCommitted, "The first batch must succeed on the local server");
  await dialog.getByText(/2 ממתינות לאימות/).waitFor();
  const category = dialog.getByLabel("קטגוריה לשיוך קבוצתי");
  assert.equal(await category.count(), 0);
  await decision(2).selectOption("invite");
  await category.selectOption({ label: "ללא קטגוריה (הסרת שיוך)" });
  await button(dialog, "החל על קבוצה אחת").click();
  await dialog.getByText("השינוי הוחל על קבוצה אחת", { exact: false }).waitFor();
  await button(dialog, "בטל בחירה אחרונה").click();
  assert.equal(await decision(2).inputValue(), "decline");
  assert.equal(await category.count(), 0);
  assert.equal(
    await dialog.getByRole("button", { name: prepareMessage, disabled: false }).count(),
    0,
  );
  assert.deepEqual(writes, [importRpc]);
  assert.equal(requests[0]._event_id, eventId);
  const batch = requests[0]._contacts;
  assert.equal(batch.length, invited.length);
  assert.equal(new Set(batch.map((item) => item._request_id)).size, invited.length);
  for (const { name, phone, greeting } of invited) {
    const item = batch.find((row) => row._phone === phone);
    assert.ok(item?._request_id);
    assert.equal(item._full_name, name);
    assert.equal(item._first_name, greeting);
  }
  const original = await verifySaved(eventId, invited);
  // A later name edit must win over the importer's frozen, previously committed payload.
  const changes = checked(
    await owner.rpc("save_workspace_recipient_names", {
      _event_id: eventId,
      _changes: [
        {
          guest_id: original.find((guest) => guest.phone === invited[0].phone).id,
          expected_phone: invited[0].phone,
          expected_name: invited[0].greeting,
          first_name: corrected[0].greeting,
        },
      ],
    }),
  );
  assert.equal(changes, 1);
  await verifySaved(eventId, corrected);

  await page.reload();
  for (const person of invited)
    await page.getByText(person.name, { exact: true }).filter({ visible: true }).waitFor();
  // The reload starts a new document. Open guests again through the actual app menu.
  await button(page, "תפריט").tap();
  await page.getByRole("menuitem", { name: "סקירה ותקציב", exact: true }).tap();
  await page.waitForURL(app + "/dashboard");
  await page.getByRole("region", { name: "סקירת האירוע", exact: true }).waitFor({ timeout: 7000 });
  await navigateToGuests(page);
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  await button(dialog, "המשך טיוטה שמורה במכשיר").click();
  await dialog.getByRole("tab", { name: "סקירה ושמירה", selected: true }).waitFor();
  await save.waitFor();
  await dialog.getByText(/2 ממתינות לאימות/).waitFor();
  assert.equal(await category.count(), 0);
  assert.deepEqual(writes, [importRpc], "Restoring the draft must not auto-submit it");
  await save.click();
  await dialog.getByText("2 מוזמנים כבר נשמרו במערכת").waitFor();
  assert.deepEqual(writes, [importRpc, importRpc]);
  assert.deepEqual(
    requests[1],
    requests[0],
    "Retry must reuse both original request IDs and payloads",
  );
  const guests = await verifySaved(eventId, corrected);
  assert.deepEqual(new Set(guests.map((g) => g.id)), new Set(original.map((g) => g.id)));
  await checkImportedDraft(page, dialog, eventId, guests);
  await button(dialog, "סגור ושמור טיוטה במכשיר").click();
  await dialog.waitFor({ state: "hidden" });
  return guests;
}

async function verifySaved(eventId, expected) {
  const args = { _event_id: eventId };
  const guests = checked(await owner.rpc("list_workspace_guests", args));
  const names = checked(await owner.rpc("list_workspace_guest_recipient_names", args));
  assert.equal(guests.length, invited.length);
  assert.equal(names.length, invited.length);
  for (const { name, phone, greeting } of expected) {
    const guest = guests.find((row) => row.full_name === name);
    assert.equal(guest?.phone, phone);
    const recipient = names.find((row) => row.guest_id === guest.id);
    assert.equal(recipient?.phone_snapshot, phone);
    assert.equal(recipient.first_name, greeting);
  }
  return guests;
}

async function checkPersonalGreetings(root, guests) {
  const picker = root.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  for (const { name, greeting } of corrected) {
    await picker.selectOption(guests.find((row) => row.full_name === name).id);
    const text = root.locator("pre").filter({ hasText: "היי " + greeting + "," });
    await text.waitFor();
    assert.ok((await text.innerText()).includes("[קישור אישי ייווצר בעת שליחה]"));
    await checkWidth(text);
  }
}

async function checkImportedDraft(page, dialog, eventId, guests, hasSavedDraft = false) {
  const read = async () =>
    checked(await owner.rpc("get_workspace_rsvp_campaign_draft", { _event_id: eventId }));
  const before = await read();
  assert.equal(before.length, hasSavedDraft ? 1 : 0);
  const offset = writes.length;
  const expectedIds = guests.map((g) => g.id).sort();
  assert.equal(await dialog.getByRole("button", { name: "שמור 0 מוזמנים שנבחרו" }).count(), 0);
  await button(dialog, prepareMessage).click();
  const picker = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  await picker.waitFor();
  assert.equal(page.url(), app + "/guests");
  assert.equal(await dialog.getByLabel("בחרו נמענים").inputValue(), "manual");
  const optionIds = await picker
    .locator("option")
    .evaluateAll((options) => options.map((o) => o.value));
  assert.equal(
    optionIds.length,
    expectedIds.length,
    "Every imported group must be in the RSVP preview",
  );
  assert.deepEqual(optionIds.sort(), expectedIds);
  const message = dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
  const couple = dialog.getByRole("radio", { name: /מספר WhatsApp Business של הזוג/ });
  if (hasSavedDraft) {
    assert.equal(await message.inputValue(), customTemplate);
    assert.ok(await couple.isChecked());
    for (const { name, phone, greeting } of csvRecipients) {
      const guest = guests.find((g) => g.full_name === name);
      assert.equal(guest?.phone, "+972" + phone.slice(1));
      await picker.selectOption(guest.id);
      await dialog
        .locator("pre")
        .filter({ hasText: "שלום " + greeting + "," })
        .waitFor();
    }
    console.log("PASS separate Hebrew CSV names, phone numbers and personal previews across retry");
  } else {
    assert.ok((await message.inputValue()).includes("$שם_פרטי"));
    await checkPersonalGreetings(dialog, guests);
    // A natural greeting must work on the phone without typing underscores.
    await message.fill("היי $שם פרטי, מחכים לך! $קישור");
    await checkPersonalGreetings(dialog, guests);
    await message.fill("שלום $, נתראה!");
    await message.evaluate((el) => el.setSelectionRange(6, 6));
    await button(dialog, "הוספת שם פרטי").tap();
    assert.equal(await message.inputValue(), "שלום $שם_פרטי, נתראה!");
    await page.waitForFunction(
      () => {
        const el = document.activeElement;
        return (
          el instanceof HTMLTextAreaElement &&
          el.selectionStart === "שלום $שם_פרטי".length &&
          el.selectionStart === el.selectionEnd
        );
      },
      null,
      { timeout: 3000 },
    );
    await message.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
    await button(dialog, "הוספת קישור").tap();
    assert.equal(await message.inputValue(), "שלום $שם_פרטי, נתראה! $קישור");
    const fieldInputs = [
      ["שמות הזוג", "$שמות_הזוג"],
      ["תאריך החתונה", "$תאריך_החתונה"],
      ["שם האולם", "$שם_האולם"],
    ];
    for (const [label, token] of fieldInputs) {
      await message.fill("לפני מיקום אחרי $קישור");
      await message.evaluate((el) => el.setSelectionRange(5, 10));
      await button(dialog, "הוספת " + label).tap();
      assert.equal(await message.inputValue(), "לפני " + token + " אחרי $קישור");
    }
    await message.fill(customTemplate.replace("$שם_פרטי", "$שם פרטי"));
    await dialog.locator("pre").filter({ hasText: "נשמח להיפגש!" }).waitFor();
    await couple.check();
    await checkCampaignRecovery(page, API_URL);
    const prompts = [];
    const reject = async (prompt) => {
      prompts.push(prompt.type());
      await prompt.dismiss();
    };
    page.on("dialog", reject);
    try {
      await button(dialog, "סגירת הטיוטה").tap();
    } finally {
      page.off("dialog", reject);
    }
    assert.deepEqual(prompts, ["confirm"]);
    await stayInImport(page, () => page.evaluate(() => history.back()), "confirm", /טיוטה|הודעה/);
    assert.equal(await message.inputValue(), customTemplate.replace("$שם_פרטי", "$שם פרטי"));
    assert.ok(await couple.isChecked());
    assert.deepEqual(
      (await picker.locator("option").evaluateAll((options) => options.map((o) => o.value))).sort(),
      expectedIds,
    );
  }
  await checkWidth(dialog);
  assert.deepEqual(await read(), before, "Preview must not replace a saved audience");
  assert.deepEqual(writes.slice(offset), [], "Opening or editing the draft cannot write or send");
  await button(dialog, "שמור טיוטה").click();
  await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
  const [saved] = await read();
  assert.equal(saved.version, (before[0]?.version ?? 0) + 1);
  assert.equal(saved.draft.selectionKind, "manual");
  assert.deepEqual(saved.draft.manualGuestIds.sort(), expectedIds);
  assert.equal(saved.draft.template, customTemplate);
  assert.equal(saved.draft.senderSource, "couple");
  await button(dialog, "סגירת הטיוטה").click();
  await dialog.getByRole("tab", { name: "סקירה ושמירה", selected: true }).waitFor();
  await dialog.getByText(guests.length + " הקבוצות שנשמרו בייבוא הזה", { exact: false }).waitFor();
  assert.deepEqual(
    writes.slice(offset),
    [draftRpc],
    "Only a single explicit draft save is allowed",
  );
}

async function preview(page, guests) {
  await page.goto(app + "/rsvp");
  const open = button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד");
  await open.waitFor();
  await page.reload();
  await open.click();
  await button(page, "נוסח עם שם פרטי").click();
  await checkPersonalGreetings(page, guests);
  await checkWidth(page.locator("html"));
  assert.deepEqual(
    writes,
    [importRpc, importRpc, draftRpc],
    "Preview must not issue links or record messages",
  );
}

async function signIn(page, email, password) {
  try {
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
  } catch {
    throw Error("Local browser login failed");
  }
}

async function reviewPhoneFiles(page, email, password) {
  const before = writes.length;
  await signIn(page, email, password);
  // Exercise the real fallback on secure loopback before simulating a LAN page.
  await navigateToGuests(page);
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const tab = (name) => dialog.getByRole("tab", { name, exact: true });
  await button(page, "ייבוא אנשי קשר מהטלפון").tap();
  assert.equal(await page.evaluate(() => window.isSecureContext), true);
  if (!(await page.evaluate(() => "contacts" in navigator))) {
    await dialog.getByText(/בחירת אנשי קשר מהמכשיר דורשת דפדפן תומך/).waitFor();
    await dialog.getByText("הדבקת רשימת אנשי קשר", { exact: true }).waitFor();
    assert.ok(await dialog.getByLabel("מספר טלפון להזנה ידנית").isEnabled());
    assert.equal(await button(dialog, "בחרו אנשי קשר מהמכשיר").count(), 0);
  }
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 5000 }),
    dialog.getByText("בחרו קובץ אחד או כמה קובצי אנשי קשר", { exact: true }).tap(),
  ]);
  assert.ok(chooser.isMultiple());
  await chooser.setFiles({
    name: "contacts.vcf",
    mimeType: "text/vcard",
    buffer: Buffer.from(
      [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "N:לוי\\\\;דנה;;;",
        'FN;X-LABEL="office:family":משפחת לוי',
        // This apparent TEL is part of a private note, not another destination.
        'NOTE;X-LABEL="a:b";ENCODING=QUOTED-PRINTABLE:private=',
        "TEL:0500000009",
        'item1.TEL;type=CELL;type=VOICE;type=pref;X-LABEL="family:',
        ' mobile":050-001-4300',
        "item1.X-ABLabel:private-label",
        "END:VCARD",
      ].join("\r\n"),
    ),
  });
  await dialog.getByRole("heading", { name: "משפחת לוי", exact: true }).waitFor();
  await button(dialog, "להזמין").tap();
  await tab("סקירה ושמירה").tap();
  await dialog.getByText("1 בייבוא", { exact: true }).waitFor();
  await dialog.getByText("+972500014300", { exact: true }).waitFor();
  assert.equal(await dialog.getByLabel("מספר להזמנה").count(), 0);
  assert.doesNotMatch(await dialog.innerText(), /500000009|private|office:family/);
  await button(dialog, "בדיקת שמות לפנייה").tap();
  const nameReview = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  await nameReview.getByText("+972500014300", { exact: true }).waitFor();
  assert.equal(await nameReview.getByLabel("שם לפנייה עבור משפחת לוי").inputValue(), "דנה");
  await button(nameReview, "ביטול").tap();
  await nameReview.waitFor({ state: "hidden" });
  page.once("dialog", (d) => d.accept());
  await button(dialog, "סגור וזרוק בחירות שלא נשמרו").tap();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(writes.length, before);
  assert.deepEqual(await deviceDrafts(page), []);
  console.log(
    "PASS unmodified browser, file chooser, quoted labels, private note, grouped phone, structured Hebrew greeting, discard",
  );

  // Loopback is trusted. Simulate an HTTP LAN page with no secure-context APIs.
  await page.addInitScript(() => {
    Object.defineProperty(window, "isSecureContext", { value: false });
  });
  await page.goto(app + "/guests");
  assert.equal(await page.evaluate(() => window.isSecureContext), false);
  await button(page, "ייבוא אנשי קשר מהטלפון").tap();
  await dialog.getByText(/הקישור הזה נפתח ב־HTTP/).waitFor();
  assert.equal(await button(dialog, "בחרו אנשי קשר מהמכשיר").count(), 0);
  await dialog.getByText("איך שומרים אנשי קשר מהטלפון בקובץ?").tap();
  await dialog.getByText("באייפון", { exact: true }).waitFor();
  await dialog.getByText("באנדרואיד", { exact: true }).waitFor();
  await checkWidth(dialog);
  const input = dialog.getByLabel("בחירת קובצי אנשי קשר");
  const card = (name, ...fields) => ({
    name,
    mimeType: "text/x-vcard",
    buffer: Buffer.from(
      ["BEGIN:VCARD", "VERSION:2.1", ...fields, "NOTE:omit-this-note", "END:VCARD"].join("\r\n"),
    ),
  });
  await input.setInputFiles([
    card("missing-name.vcf", "TEL:050-001-4311"),
    card("missing-phone.vcf", "FN:שקד פרץ", "N:פרץ;שקד;;;", "TEL:050"),
    card("reserved.vcf", "FN:רוני כהן", "TEL:050-001-4312"),
  ]);
  await tab("סקירה ושמירה").tap();
  await dialog.getByText("2 לבדיקה").waitFor();
  const nameInput = dialog.getByLabel("השלמת שם מלא");
  assert.equal(await nameInput.count(), 1, "The unnamed contact needs an editable name in review");
  await nameInput.fill("אור לוי");
  await button(dialog, "עדכון בטיוטה").first().tap();
  const firstChoice = dialog.getByLabel("החלטה עבור אור לוי");
  assert.equal(await firstChoice.inputValue(), "");
  await firstChoice.selectOption("maybe");

  await dialog.getByLabel("סינון לפי החלטה").selectOption("blocked");
  const phoneInput = dialog.getByLabel("השלמת מספר טלפון");
  assert.equal(await phoneInput.inputValue(), "050");
  await button(dialog, "עדכון בטיוטה").tap();
  await dialog.getByRole("alert").filter({ hasText: "טלפון תקין" }).waitFor();
  await phoneInput.fill("+972500014312");
  await button(dialog, "עדכון בטיוטה").tap();
  await dialog.getByRole("alert").filter({ hasText: "כבר מופיע בייבוא" }).waitFor();
  await phoneInput.fill("050-001-4313");
  await button(dialog, "עדכון בטיוטה").tap();
  await dialog.getByText("0 לבדיקה").waitFor();
  await dialog.getByText(/הפרטים עודכנו בטיוטה/).waitFor();
  await button(dialog, "ניקוי חיפוש וסינון").tap();
  assert.equal(await firstChoice.inputValue(), "maybe");
  assert.equal(await dialog.getByLabel("החלטה עבור שקד פרץ").inputValue(), "");
  await dialog.getByText("+972500014313", { exact: true }).waitFor();
  await checkWidth(dialog);

  await tab("ייבוא").tap();
  await input.setInputFiles([
    card("first.vcf", "FN:ניסיון נוסף", "TEL:0500014314"),
    {
      name: "broken.csv",
      mimeType: "text/csv",
      buffer: Buffer.from('שם,טלפון\n"דנה,0501130099\nנועם מנכ"ל,0501130100'),
    },
  ]);
  const csvError = dialog.getByRole("alert").filter({ hasText: /קובץ 2 מתוך 2.*מרכאות/ });
  await csvError.waitFor({ timeout: 5000 });
  assert.doesNotMatch(await csvError.innerText(), /דנה|נועם|0501130/);
  await tab("סקירה ושמירה").tap();
  await dialog.getByText("3 בייבוא", { exact: true }).waitFor();
  assert.equal(await firstChoice.inputValue(), "maybe");
  assert.equal(writes.length, before);

  // An ambiguous legacy file must not silently change the existing draft.
  const legacy = {
    name: "legacy.csv",
    mimeType: "text/csv",
    buffer: Buffer.concat([
      Buffer.from("Name,Phone\n"),
      Buffer.from([0xe3, 0xf0, 0xe4]),
      Buffer.from(",0500014314"),
    ]),
  };
  const addLegacy = async (accept) => {
    await tab("ייבוא").tap();
    const answer = page.waitForEvent("dialog", { timeout: 5000 }).then(async (question) => {
      const text = question.message();
      if (accept) await question.accept();
      else await question.dismiss();
      assert.match(text, /2 מתוך 2.*Windows-1255/);
      assert.doesNotMatch(text, /דנה|0500014314|legacy/);
    });
    await input.setInputFiles([card("first.vcf", "FN:רבקה", "TEL:0500014315"), legacy]);
    await answer;
  };
  await addLegacy(false);
  await dialog.getByRole("alert").filter({ hasText: "UTF-8" }).waitFor();
  await tab("סקירה ושמירה").tap();
  assert.equal(await firstChoice.inputValue(), "maybe");
  assert.equal(await dialog.getByLabel("החלטה עבור רבקה").count(), 0);
  await addLegacy(true);
  await dialog.getByText("5 אנשי קשר · 0 להזמנה").waitFor();
  await tab("סקירה ושמירה").tap();
  assert.equal(await firstChoice.inputValue(), "maybe");
  assert.equal(await dialog.getByLabel("החלטה עבור רבקה").inputValue(), "");
  assert.equal(await dialog.getByLabel("החלטה עבור דנה").inputValue(), "");
  assert.ok(!(await dialog.innerText()).includes("\uFFFD"));
  await checkWidth(dialog);
  console.log("PASS Hebrew CSV approval, cancel and retry preserve choices and avoid writes");
  assert.equal(writes.length, before);
  page.once("dialog", (d) => d.accept());
  await button(dialog, "סגור וזרוק בחירות שלא נשמרו").tap();
  await dialog.waitFor({ state: "hidden" });
  await button(page, "ייבוא אנשי קשר מהטלפון").tap();

  const first = card(
    "01.vcf",
    "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=D7=9C=D7=95=D7=99;=D7=93=D7=A0=D7=94;;;",
    "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=D7=93=D7=A0=",
    "=D7=94 =D7=9C=D7=95=D7=99",
    "TEL;CELL:0500013401",
  );
  const second = card("02.VCARD", "N:הלוי;נועם;;;", "TEL:0500013402");
  const duplicate = card("03.vcf", "FN:מספר נוסף", "TEL:+972500013401");
  await input.setInputFiles([first, second, duplicate]);
  await dialog.getByText("דנה לוי", { exact: true }).waitFor();
  await dialog.getByText("3 אנשי קשר · 0 להזמנה").waitFor();
  await dialog.getByText("איש קשר אחד דורש בדיקה בלשונית הסקירה.").waitFor();
  await button(dialog, "חיפוש ובחירה מרוכזת").tap();
  const search = dialog.getByRole("searchbox", { name: "חיפוש אנשי קשר לפי שם או טלפון" });
  const filter = dialog.getByLabel("סינון לפי החלטה");
  await checkWidth(dialog);
  await search.fill("דנה");
  await dialog.getByText("מספר משותף", { exact: false }).waitFor();
  assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
  await search.fill("050-001 3402");
  await button(dialog, "סימון להזמנה (1)").tap();
  assert.equal(await dialog.getByLabel("החלטה עבור נועם הלוי").inputValue(), "invite");
  await filter.selectOption("undecided");
  await dialog.getByText("אין אנשי קשר שמתאימים לחיפוש ולסינון.").waitFor();
  await dialog.getByText(/השמירה כוללת את כל מי שסימנתם/).waitFor();
  await button(dialog, "ניקוי חיפוש וסינון").tap();
  assert.equal(await dialog.getByLabel("החלטה עבור דנה לוי").inputValue(), "");
  await button(dialog, "ביטול סימון מרוכז").tap();
  assert.equal(await dialog.getByLabel("החלטה עבור נועם הלוי").inputValue(), "");
  assert.equal(writes.length, before, "Filtering or marking must not create a guest or a message");
  await tab("בוחרים את המוזמנים").tap();
  await button(dialog, "להזמין").tap();
  await dialog.getByText("נועם הלוי", { exact: true }).waitFor();
  await tab("סקירה ושמירה").tap();
  await dialog.getByText("מספר כפול בייבוא").waitFor();
  await button(dialog, "שמור את המוזמן שנבחר").waitFor();
  await dialog.getByText("1 מתוך 1 עם שם לפנייה בטיוטה").waitFor();
  assert.ok(!(await dialog.innerText()).includes("omit-this-note"));
  await tab("ייבוא").tap();
  await input.setInputFiles([second, card("private.vcf", "FN;ENCODING=QUOTED-PRINTABLE:=GG")]);
  const alert = dialog.getByRole("alert").filter({ hasText: "קובץ 2 מתוך 2" });
  await alert.waitFor();
  assert.doesNotMatch(await alert.innerText(), /private|omit-this-note/);
  await dialog.getByText("3 קבצים", { exact: true }).waitFor();

  // The phone can share contacts in several batches. Keep the previous decisions
  // and recognise duplicates from earlier batches before any guest write.
  let replacementPrompt = false;
  const refuse = (question) => {
    replacementPrompt = true;
    return question.dismiss();
  };
  const chooseFiles = async (action, files) => {
    const [picker] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5000 }),
      dialog.getByText(action, { exact: true }).tap(),
    ]);
    assert.ok(picker.isMultiple());
    await picker.setFiles(files);
  };
  page.on("dialog", refuse);
  await chooseFiles("הוספת קובצי אנשי קשר לטיוטה", [
    card("04.vcf", "N:סלע;מיכל;;;", "TEL:0500013404"),
    card("other.vcf", "FN:כפול בהמשך", "TEL:+972500013402"),
  ]);
  await dialog.getByText("5 אנשי קשר · 1 להזמנה").waitFor({ timeout: 3500 });
  page.off("dialog", refuse);
  assert.equal(replacementPrompt, false);
  await tab("סקירה ושמירה").tap();
  assert.equal(await dialog.getByText("מספר כפול בייבוא", { exact: true }).count(), 2);
  assert.equal(await dialog.getByLabel("החלטה עבור מיכל סלע").inputValue(), "");
  assert.equal(await dialog.getByLabel("החלטה עבור דנה לוי").inputValue(), "invite");
  await button(dialog, "בטל בחירה אחרונה").tap();
  assert.equal(await dialog.getByLabel("החלטה עבור דנה לוי").inputValue(), "");
  await dialog.getByLabel("החלטה עבור דנה לוי").selectOption("invite");
  await checkWidth(dialog);
  await button(dialog, "בדיקת שמות לפנייה").tap();
  const review = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  assert.equal(await review.getByLabel("שם לפנייה עבור דנה לוי").inputValue(), "דנה");
  await checkWidth(review);
  await button(review, "ביטול").tap();
  await review.waitFor({ state: "hidden" });
  await dialog.getByLabel("החלטה עבור מיכל סלע").selectOption("maybe");
  await tab("ייבוא").tap();
  await button(dialog, "שמור את הטיוטה במכשיר הזה").tap();
  await dialog.getByText("הטיוטה שמורה במכשיר").waitFor();
  await page.reload();
  await button(page, "ייבוא אנשי קשר מהטלפון").tap();
  await button(dialog, "המשך טיוטה שמורה במכשיר").tap();
  await tab("סקירה ושמירה").tap();
  assert.equal(await dialog.getByLabel("החלטה עבור דנה לוי").inputValue(), "invite");
  assert.equal(await dialog.getByLabel("החלטה עבור מיכל סלע").inputValue(), "maybe");
  assert.equal(await dialog.getByLabel("החלטה עבור נועם הלוי").inputValue(), "");
  assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
  await tab("ייבוא").tap();
  await checkWidth(dialog);
  const replace = "החלפת הטיוטה בקבצים אחרים";
  const incomplete = {
    ...second,
    buffer: Buffer.concat([second.buffer, Buffer.from("\r\nBEGIN:VCARD\r\nFN:truncated")]),
  };
  await chooseFiles(replace, [incomplete]);
  await dialog.getByRole("alert").filter({ hasText: "VCF" }).waitFor({ timeout: 3500 });
  await tab("סקירה ושמירה").tap();
  assert.equal(await dialog.getByLabel("החלטה עבור דנה לוי").inputValue(), "invite");
  await tab("ייבוא").tap();
  const confirmation = page.waitForEvent("dialog", { timeout: 5000 }).then(async (question) => {
    assert.equal(question.type(), "confirm");
    assert.match(question.message(), /החלפת הטיוטה/);
    await question.accept();
  });
  await Promise.all([confirmation, chooseFiles(replace, [second])]);
  await dialog.getByText("איש קשר אחד · 0 להזמנה").waitFor();
  await tab("סקירה ושמירה").tap();
  assert.equal(await dialog.getByLabel("החלטה עבור נועם הלוי").inputValue(), "");
  assert.equal(await dialog.getByLabel("החלטה עבור דנה לוי").count(), 0);
  assert.ok(await button(dialog, "סימון להזמנה (1)").isEnabled());
  assert.ok(await button(dialog, "בטל בחירה אחרונה").isDisabled());
  await tab("ייבוא").tap();
  await dialog.getByText("הטיוטה שמורה במכשיר").waitFor();
  const [replaced] = await deviceDrafts(page);
  assert.deepEqual(
    replaced.rows.map((row) => row.fullName),
    ["נועם הלוי"],
  );
  await button(dialog, "מחק טיוטה מהמכשיר").tap();
  await button(dialog, "שמור את הטיוטה במכשיר הזה").waitFor();
  assert.deepEqual(await deviceDrafts(page), []);
  assert.equal(writes.length, before, "Selecting and reviewing files must not save any contacts");
  console.log(
    "PASS simulated HTTP phone fallback, multi-file Hebrew vCards, append, duplicate, undo, restore, incomplete file, confirmed replacement, cleanup and privacy",
  );

  const photo = "PHOTO;ENCODING=b;TYPE=JPEG:AAAA" + "\r\n " + "A".repeat(3072);
  const phoneBook = Array.from({ length: 2000 }, (_, index) =>
    [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:לוי ג׳ורג׳ " + index,
      index === 1999 ? "N:לוי;;;;" : "N:לוי;ג׳ורג׳;;;",
      photo,
      "TEL:050" + (2000000 + index),
      "END:VCARD",
    ].join("\r\n"),
  );
  const book = {
    name: "phone.vcf",
    mimeType: "text/vcard",
    buffer: Buffer.from(phoneBook.join("\r\n")),
  };
  assert.ok(book.buffer.length > 5 * 1024 * 1024);
  page.once("dialog", (question) => question.accept());
  await chooseFiles(replace, [book]);
  await dialog.getByText("לוי ג׳ורג׳ 0", { exact: true }).waitFor({ timeout: 10000 });
  await tab("סקירה ושמירה").tap();
  await button(dialog, "סימון להזמנה (2000)").tap();
  await button(dialog, "שמור 2000 מוזמנים שנבחרו").waitFor();
  await button(dialog, "בדיקת שמות לפנייה").tap();
  await review.getByText("עמוד 1 מתוך 40").waitFor();
  await review.getByRole("checkbox", { name: "ללא הצעת שם (1)" }).tap();
  const finalGreeting = review.getByLabel("שם לפנייה עבור לוי ג׳ורג׳ 1999");
  await finalGreeting.fill("יונתן");
  assert.equal(await review.getByRole("listitem").count(), 1);
  await checkWidth(review);
  await button(review, "החילו על הטיוטה").tap();
  await dialog.getByText(/2000 מתוך 2000 עם שם לפנייה בטיוטה/).waitFor();
  await search.fill("0502001999");
  const last = dialog.getByLabel("החלטה עבור לוי ג׳ורג׳ 1999");
  assert.equal(await last.inputValue(), "invite");
  await checkWidth(dialog);
  await button(dialog, "ביטול סימון מרוכז").tap();
  assert.equal(await last.inputValue(), "");
  assert.equal(writes.length, before, "Large phone preview must remain local");
  assert.deepEqual(await deviceDrafts(page), []);
  console.log(
    "PASS mobile >5MB phone export, 2000 selected, missing name on page 40, undo, no writes",
  );
}

async function reviewDesktopFile(page) {
  const before = writes.length;
  await page.goto(app + "/guests");
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const tab = (name) => dialog.getByRole("tab", { name, exact: true });
  await dialog.getByText("בחירת אנשי קשר מהמכשיר דורשת", { exact: false }).waitFor();
  const file = {
    name: "contacts.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "\uFEFFName,Given Name,Family Name,Phone 1 - Value\n,שירה,בר,0501000700 ::: 0501000701\nגל אור,,,0501000702",
      "utf16le",
    ),
  };
  await dialog.locator("input[type=file]").setInputFiles(file);
  await button(dialog, "חיפוש ובחירה מרוכזת").click();
  await dialog.getByText("כמה מספרים", { exact: false }).waitFor();
  await button(dialog, "סימון להזמנה (1)").click();
  assert.equal(await dialog.getByLabel("החלטה עבור שירה בר").inputValue(), "");
  assert.equal(await dialog.getByLabel("החלטה עבור גל אור").inputValue(), "invite");
  await button(dialog, "ביטול סימון מרוכז").click();
  await tab("בוחרים את המוזמנים").click();
  const card = dialog.locator('[aria-label^="שירה בר,"]');
  await card.press("ArrowRight");
  await dialog.getByText("גל אור", { exact: true }).waitFor();
  await page.keyboard.press("ArrowLeft");
  await dialog.getByText("סיימתם לבחור.", { exact: false }).waitFor({ timeout: 3500 });
  await button(dialog, "לסקירה ושמירה").click();
  await dialog.getByText("1 מתוך 1 עם שם לפנייה בטיוטה").waitFor();
  await dialog.getByLabel("מספר להזמנה").selectOption("+972501000701");
  const size = dialog.getByRole("spinbutton", { name: "כמות בקבוצה" });
  await size.fill("1.5");
  await dialog.getByText("0 מתוך 1 עם שם לפנייה בטיוטה").waitFor();
  await button(dialog, "בדיקת שמות לפנייה").click();
  const review = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  const field = review.getByLabel("שם לפנייה עבור שירה בר");
  assert.equal(await field.inputValue(), "");
  await field.fill("שם123");
  assert.ok(await button(review, "החילו על הטיוטה").isDisabled());
  await field.fill("שיר");
  await button(review, "החילו על הטיוטה").click();
  await review.waitFor({ state: "hidden" });
  await tab("ייבוא").click();
  const cancelled = page.waitForEvent("dialog", { timeout: 5000 }).then(async (question) => {
    assert.equal(question.type(), "confirm");
    await question.dismiss();
  });
  await dialog.getByLabel("החלפת הטיוטה בקבצים אחרים").setInputFiles(file);
  await cancelled;
  await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר").waitFor();
  await page.reload();
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  await button(dialog, "המשך טיוטה שמורה במכשיר").click();
  assert.equal(await dialog.getByLabel("מספר להזמנה").inputValue(), "+972501000701");
  assert.equal(await size.inputValue(), "1.5");
  await button(dialog, "שמור את המוזמן שנבחר").click();
  await dialog.getByText(/בדקו את המספר ואת גודל הקבוצה/).waitFor();
  await size.fill("");
  await button(dialog, "סגור ושמור טיוטה").click();
  await dialog.waitFor({ state: "hidden" });
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  await button(dialog, "המשך טיוטה שמורה במכשיר").click();
  assert.equal(await size.inputValue(), "");
  await button(dialog, "שמור את המוזמן שנבחר").click();
  await dialog.getByText(/בדקו את המספר ואת גודל הקבוצה/).waitFor();
  await button(dialog, "בדיקת שמות לפנייה").click();
  assert.equal(await field.inputValue(), "שיר");
  await button(review, "ביטול").click();
  await checkWidth(dialog);
  // Reach expiry while editing, then again with an already loaded resume button.
  const [activeDraft] = await deviceDrafts(page);
  await page.clock.setFixedTime(new Date(activeDraft.expiresAt));
  await size.fill("3");
  const expired = dialog.getByText(/תוקף הטיוטה במכשיר פג/);
  await expired.waitFor({ timeout: 5000 });
  assert.deepEqual(await deviceDrafts(page), []);
  assert.equal(await size.inputValue(), "3");
  await tab("ייבוא").click();
  await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר").waitFor();
  await button(dialog, "סגור ושמור טיוטה במכשיר").click();
  await dialog.waitFor({ state: "hidden" });
  const [newDraft] = await deviceDrafts(page);
  assert.equal(newDraft.createdAt, activeDraft.expiresAt);
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const resume = button(dialog, "המשך טיוטה שמורה במכשיר");
  await resume.waitFor({ timeout: 5000 });
  await page.clock.setFixedTime(new Date(newDraft.expiresAt));
  await resume.click();
  await expired.waitFor({ timeout: 5000 });
  assert.equal(await resume.count(), 0);
  assert.deepEqual(await deviceDrafts(page), []);
  assert.equal(writes.length, before, "Restoring a device draft must not write guests");
  console.log(
    "PASS incomplete sizes preserved, save rejected, no silent TTL renewal in active or unopened device draft",
  );
}

// Read only the isolated test context's opt-in draft, including after page.reload().
async function deviceDrafts(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open("wb-contact-import-drafts");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const all = db.transaction("drafts", "readonly").objectStore("drafts").getAll();
        all.onsuccess = () => resolve(all.result);
        all.onerror = () => reject(all.error);
      });
    } finally {
      db.close();
    }
  });
}

async function checkLargeImport(page, eventId) {
  const before = requests.length;
  await page.goto(app + "/guests");
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const people = Array.from({ length: 102 }, (_, i) => ({
    name: "אורח בדיקה " + i,
    phone: "050" + (1130000 + i),
    greeting: "דניאל",
  }));
  people.splice(99, csvRecipients.length, ...csvRecipients);
  await dialog.locator("input[type=file]").setInputFiles({
    name: "bulk.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "Name,Given Name,Phone\n" +
        people.map((row) => [row.name, row.greeting, row.phone].join(",")).join("\n"),
    ),
  });
  await dialog.getByText(people[0].name, { exact: true }).waitFor();
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  const decision = (i) => dialog.getByLabel("החלטה עבור " + people[i].name, { exact: true });
  const next = button(dialog.getByRole("navigation", { name: "עמודי סקירת אנשי קשר" }), "הבא");
  const search = dialog.getByRole("searchbox", { name: "חיפוש אנשי קשר לפי שם או טלפון" });
  const filter = dialog.getByLabel("סינון לפי החלטה");
  await decision(2).selectOption("maybe");
  await decision(3).selectOption("skip");
  await decision(4).selectOption("decline");
  await next.click();
  await next.click();
  await decision(101).waitFor();
  await search.fill("בדיקה 10");
  await button(dialog, "סימון להזמנה (3)").press("Enter");
  for (const i of [10, 100, 101]) assert.equal(await decision(i).inputValue(), "invite");
  await search.fill("");
  await button(dialog, "סימון להזמנה (96)").click();
  for (const [i, value] of [
    [2, "maybe"],
    [3, "skip"],
    [4, "decline"],
  ])
    assert.equal(await decision(i).inputValue(), value);
  await filter.selectOption("invite");
  await dialog.getByText(/נמצאו 99 מתוך 102/).waitFor();
  await next.click();
  assert.equal(await decision(101).inputValue(), "invite");
  await button(dialog, "ביטול סימון מרוכז").click();
  await dialog.getByText(/נמצאו 3 מתוך 102/).waitFor();
  for (const i of [10, 100, 101]) assert.equal(await decision(i).inputValue(), "invite");
  await button(dialog, "ביטול סימון מרוכז").click();
  await dialog.getByText("אין אנשי קשר שמתאימים לחיפוש ולסינון.").waitFor();
  await button(dialog, "ניקוי חיפוש וסינון").click();
  for (let i = 0; i < 3; i++) await button(dialog, "בטל בחירה אחרונה").click();
  await button(dialog, "סימון להזמנה (102)").click();
  await button(dialog, "שמור 102 מוזמנים שנבחרו").waitFor();
  assert.equal(requests.length, before, "Bulk selection is only a local draft");
  await checkWidth(dialog);
  await dialog.getByRole("tab", { name: "ייבוא" }).click();
  await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר").waitFor();
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  // A concurrent manual addition appeared after preview.
  const [manual] = checked(
    await owner.rpc("create_workspace_guest", {
      _event_id: eventId,
      _full_name: "קבוצה ידנית",
      _phone: people[0].phone,
    }),
  );
  failShortBatch = true;
  await button(dialog, "שמור 102 מוזמנים שנבחרו").click();
  await dialog.getByRole("alert").filter({ hasText: "99" }).waitFor({ timeout: 8000 });
  await dialog.getByText("קבוצה אחת לא נוספה", { exact: false }).waitFor();
  assert.equal(
    await dialog.getByRole("button", { name: prepareMessage, disabled: false }).count(),
    0,
  );
  assert.deepEqual(
    requests.slice(before).map((q) => q._contacts.length),
    [100, 2],
  );
  assert.ok(await button(dialog, "בטל בחירה אחרונה").isDisabled());
  const drafts = await deviceDrafts(page);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].rows.length, 2);
  assert.equal(drafts[0].receipts.length, 99);
  assert.ok(drafts[0].receipts.every((r) => Object.keys(r).sort().join() === "guestId,phone"));
  assert.ok(!drafts[0].receipts.some((r) => r.guestId === manual.id));
  await page.reload();
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  await button(dialog, "המשך טיוטה שמורה במכשיר").click();
  await dialog.getByText(/2 ממתינות לאימות/).waitFor();
  await dialog.getByText(/99 קבוצות מהחלק הקודם/).waitFor();
  assert.equal(requests.length, before + 2, "Resuming must not write guests");
  assert.equal(await button(dialog, prepareMessage).count(), 0);
  assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
  await button(dialog, "שמור 2 מוזמנים שנבחרו").click();
  await button(dialog, prepareMessage).waitFor();
  await dialog.getByText(/101 הקבוצות שנשמרו בייבוא הזה/).waitFor();
  assert.deepEqual(await deviceDrafts(page), [], "Completed import must clear recovery data");
  assert.equal(requests.length, before + 3);
  assert.deepEqual(requests.at(-1), requests.at(-2));
  const guests = checked(await owner.rpc("list_workspace_guests", { _event_id: eventId }));
  const names = checked(
    await owner.rpc("list_workspace_guest_recipient_names", { _event_id: eventId }),
  );
  assert.equal(guests.length, corrected.length + 102);
  assert.equal(names.length, corrected.length + 101);
  assert.ok(!names.some((item) => item.guest_id === manual.id));
  assert.equal(guests.find((item) => item.id === manual.id)?.full_name, "קבוצה ידנית");
  const importedNames = new Set(people.slice(1).map((p) => p.name));
  const imported = guests.filter((guest) => importedNames.has(guest.full_name));
  assert.equal(imported.length, 101);
  await checkImportedDraft(page, dialog, eventId, imported, true);
  await dialog.getByText(/בסבב הנוכחי נשמרו 2 קבוצות/).waitFor();
  await dialog.getByText(/99 קבוצות מהחלק הקודם/).waitFor();
  // The cached RSVP list still knows this group. A different operator changed its
  // destination after the import. Reopening must wait for a fresh, complete read.
  const priorGroup = imported.find((guest) => guest.id === drafts[0].receipts[0].guestId);
  assert.ok(priorGroup);
  const [changed] = checked(
    await owner.rpc("update_workspace_guest_details", {
      _guest_id: priorGroup.id,
      _phone: "+12025550188",
      _side: priorGroup.side ?? "משותף",
    }),
  );
  assert.equal(changed.phone, "+12025550188");
  const listRpc = API_URL + "/rest/v1/rpc/list_workspace_rsvps*";
  const held = Promise.withResolvers();
  await page.route(
    listRpc,
    async (route) => {
      await held.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await button(dialog, prepareMessage).click();
    const save = button(dialog, "שמור טיוטה");
    await save.waitFor();
    await dialog
      .getByRole("textbox", { name: "נוסח ההודעה", exact: true })
      .fill("שינוי זמני $קישור");
    assert.ok(await save.isDisabled(), "A cached list must not allow a new draft");
    assert.equal(await button(dialog, "המשך עם 100 קבוצות מאומתות").count(), 0);
  } finally {
    held.resolve();
  }
  await dialog.getByText(/אחת הקבוצות שנשמרו חסרה/).waitFor({ timeout: 7000 });
  assert.ok(await button(dialog, "שמור טיוטה").isDisabled());
  assert.equal(await dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה").count(), 0);
  assert.equal(
    await dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true }).inputValue(),
    "שינוי זמני $קישור",
  );
  console.log(
    "PASS a phone change blocks imported campaign preview and save even with cached rows",
  );
  assert.deepEqual(writes, [
    importRpc,
    importRpc,
    draftRpc,
    importRpc,
    importRpc,
    importRpc,
    draftRpc,
  ]);
  console.log(
    "PASS manual campaign draft for exactly 101 new groups, preserved message and sender",
  );
  console.log(
    "PASS filtered bulk selection and undo, 102 marked at once, duplicate skipped, 99 resumed after reload, only 2 retried, draft cleared",
  );
  const keep = button(dialog, "המשך עם 100 קבוצות מאומתות");
  assert.equal(await keep.count(), 1, "Allow explicit recovery of the unaffected recipients");
  const read = async () =>
    checked(await owner.rpc("get_workspace_rsvp_campaign_draft", { _event_id: eventId }));
  const beforeRecovery = await read();
  const offset = writes.length;
  const answer = async (accept) => {
    const prompt = page.waitForEvent("dialog", { timeout: 3000 });
    const clicking = keep.click();
    const confirm = await prompt;
    const text = confirm.message();
    if (accept) await confirm.accept();
    else await confirm.dismiss();
    await clicking;
    assert.ok(text.includes("100") && text.includes("לא תישלח"));
  };
  await answer(false);
  assert.ok(await button(dialog, "שמור טיוטה").isDisabled());
  assert.equal(await dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה").count(), 0);
  await answer(true);
  const picker = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  await picker.waitFor();
  const verified = imported
    .filter((item) => item.id !== priorGroup.id)
    .map((item) => item.id)
    .sort();
  assert.deepEqual(
    (await picker.locator("option").evaluateAll((opts) => opts.map((o) => o.value))).sort(),
    verified,
  );
  assert.ok(
    await dialog.getByRole("radio", { name: /מספר WhatsApp Business של הזוג/ }).isChecked(),
  );
  assert.equal(
    await dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true }).inputValue(),
    "שינוי זמני $קישור",
  );
  assert.deepEqual(await read(), beforeRecovery);
  assert.deepEqual(writes.slice(offset), []);
  await button(dialog, "שמור טיוטה").click();
  await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
  const [after] = await read();
  assert.equal(after.draft.selectionKind, "manual");
  assert.equal(after.draft.template, "שינוי זמני $קישור");
  assert.deepEqual(after.draft.manualGuestIds.sort(), verified);
  assert.deepEqual(writes.slice(offset), [draftRpc]);
  console.log("PASS explicit opt-in keeps exactly 100 matching destinations and all unsaved text");
}

async function checkPickerPrivacy(browser, email, password) {
  const before = writes.length;
  const page = await qaPage(browser, true, null);
  try {
    await signIn(page, email, password);
    await page.goto(app + "/guests");
    page.setDefaultTimeout(8000);
    await page.evaluate(() => {
      if (!window.isSecureContext || window.self !== window.top)
        throw Error("Expected secure loopback page");
      const taps = [];
      window.pickerCalls = taps;
      window.probeFailed = true;
      Object.defineProperty(navigator, "contacts", {
        value: {
          async getProperties() {
            if (window.probeFailed) throw Error("Temporary device failure");
            return ["name", "tel", "icon", "address", "email"];
          },
          async select(fields, { multiple }) {
            taps.push({ fields, multiple, active: navigator.userActivation.isActive });
            if (taps.length === 2) throw new DOMException("Cancel", "AbortError");
            if (taps.length === 3) throw new DOMException("Denied", "NotAllowedError");
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 1;
            const image = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
            // Simulate a device returning extra fields even when not requested.
            return [
              {
                name: [" ", taps.length === 1 ? "נויה" : "ירדן"],
                tel: ["050000010" + taps.length],
                icon: [image],
              },
            ];
          },
        },
      });
    });
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    const tab = (name) => dialog.getByRole("tab", { name, exact: true });
    const pick = button(dialog, "בחרו אנשי קשר מהמכשיר");
    const photos = dialog.getByRole("checkbox", { name: /לכלול תמונות/ });
    await button(page, "ייבוא אנשי קשר מהטלפון").tap();
    const retry = button(dialog, "בדקו שוב את תמיכת המכשיר");
    await retry.waitFor();
    await dialog.getByLabel("בחירת קובצי אנשי קשר").waitFor({ state: "attached" });
    await page.evaluate(() => {
      window.probeFailed = false;
    });
    await retry.tap();
    await pick.waitFor();
    assert.deepEqual(await page.evaluate(() => window.pickerCalls), []);
    assert.equal(await photos.isChecked(), false);
    await pick.tap();
    await dialog.getByRole("heading", { name: "נויה" }).waitFor();
    assert.equal(await dialog.locator('img[src^="blob:"]').count(), 0);
    await button(dialog, "להזמין").tap();
    await tab("ייבוא").tap();
    await photos.check();
    await pick.tap();
    assert.equal(await photos.isChecked(), false);
    assert.equal(await dialog.getByRole("alert").count(), 0);
    await pick.tap();
    await dialog.getByRole("alert").filter({ hasText: "לא התקבל אישור" }).waitFor();
    await photos.check();
    await pick.tap();
    await dialog.getByRole("heading", { name: "ירדן" }).waitFor();
    await dialog.locator('img[src^="blob:"]').waitFor();
    await checkWidth(dialog);
    await tab("סקירה ושמירה").tap();
    assert.equal(await dialog.getByLabel("החלטה עבור נויה").inputValue(), "invite");
    assert.equal(await dialog.getByLabel("החלטה עבור ירדן").inputValue(), "");
    assert.deepEqual(
      await page.evaluate(() => window.pickerCalls),
      [false, true, false, true].map((photo) => ({
        fields: photo ? ["name", "tel", "icon"] : ["name", "tel"],
        multiple: true,
        active: true,
      })),
    );
    assert.equal(writes.length, before);
    assert.deepEqual(await deviceDrafts(page), []);
    console.log(
      "PASS picker retry, per-click photo consent, cancel, denial, recovery, local-only preview",
    );
  } finally {
    await page.context().close();
  }
}

async function checkLatestContacts(browser, email, password) {
  const before = writes.length;
  const page = await qaPage(browser, true, [
    { name: ["רעות"], tel: ["0501128401"] },
    { name: ["רותם"], tel: ["0501128402"] },
    { name: ["מספר קודם"], tel: ["+972501128300"] },
  ]);
  try {
    page.setDefaultTimeout(6000);
    await signIn(page, email, password);
    await navigateToGuests(page);
    await button(page, "ייבוא אנשי קשר מהטלפון").tap();
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    const tab = (name) => dialog.getByRole("tab", { name, exact: true });
    const addFile = dialog.getByLabel("בחירת קובצי אנשי קשר", { exact: true });
    const latest = dialog.getByRole("checkbox", { name: "רק הייבוא האחרון", exact: true });
    const decision = (name) => dialog.getByLabel("החלטה עבור " + name, { exact: true });
    await addFile.setInputFiles({
      name: "first.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        [
          "Name,Phone",
          ...Array.from(
            { length: 50 },
            (_, i) => "טיוטה " + i + ",05011283" + String(i).padStart(2, "0"),
          ),
        ].join("\n"),
      ),
    });
    await dialog.getByRole("heading", { name: "טיוטה 0", exact: true }).waitFor();
    await button(dialog, "אולי").tap();
    await dialog.getByRole("heading", { name: "טיוטה 1", exact: true }).waitFor();
    await tab("ייבוא").tap();
    await button(dialog, "בחרו אנשי קשר מהמכשיר").tap();
    await dialog.getByText("53 אנשי קשר · 0 להזמנה").waitFor();
    const preview = dialog.getByRole("region", { name: "תצוגה מקדימה של הייבוא האחרון" });
    await preview.waitFor();
    assert.match(await preview.innerText(), /רעות.*רותם/);
    assert.match(await preview.innerText(), /3 אנשי קשר/);
    assert.match(await preview.innerText(), /1 לבדיקה/);
    await checkWidth(dialog);
    await button(preview, "סקירת הייבוא האחרון").tap();
    assert.ok(await latest.isChecked());
    assert.equal(await decision("טיוטה 1").count(), 0);
    await dialog.getByText("מספר כפול בייבוא", { exact: true }).waitFor();
    const search = dialog.getByRole("searchbox", { name: "חיפוש אנשי קשר לפי שם או טלפון" });
    await search.fill("רותם");
    await button(dialog, "סימון להזמנה (1)").tap();
    await search.clear();
    assert.equal(await decision("רותם").inputValue(), "invite");
    assert.equal(await decision("רעות").inputValue(), "");
    await button(dialog, "ביטול סימון מרוכז").tap();
    await button(dialog, "סימון להזמנה (2)").tap();
    await dialog.getByText(/השמירה כוללת את כל מי שסימנתם/).waitFor();
    await button(dialog, "ניקוי חיפוש וסינון").tap();
    assert.equal(await latest.isChecked(), false);
    assert.equal(await decision("טיוטה 0").inputValue(), "maybe");
    assert.equal(await decision("טיוטה 1").inputValue(), "");
    await checkWidth(dialog);
    await tab("ייבוא").tap();
    await addFile.setInputFiles({
      name: "last.vcf",
      mimeType: "text/vcard",
      buffer: Buffer.from(
        "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:כפילות חדשה\r\nTEL:0501128401\r\nEND:VCARD",
      ),
    });
    await tab("סקירה ושמירה").waitFor();
    await dialog.getByText("54 בייבוא", { exact: true }).waitFor();
    await dialog.getByText("כפילות חדשה", { exact: true }).waitFor();
    assert.ok(await latest.isChecked());
    assert.ok(await dialog.getByText("סיכום כל הטיוטה", { exact: true }).isVisible());
    assert.ok(
      await dialog.getByText("הביטול ישפיע על בחירות מייבוא קודם.", { exact: true }).isVisible(),
    );
    assert.equal(await dialog.getByText(/2 סומנו יחד בטיוטה/).count(), 0);
    assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
    await checkWidth(dialog);
    const warning = await button(dialog, "ביטול סימון מרוכז").evaluate(
      (control) => document.getElementById(control.getAttribute("aria-describedby"))?.textContent,
    );

    await tab("ייבוא").tap();
    await addFile.setInputFiles({
      name: "more.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        [
          "Name,Phone",
          ...Array.from(
            { length: 12 },
            (_, i) => "המשך " + i + ",05011285" + String(i).padStart(2, "0"),
          ),
        ].join("\n"),
      ),
    });
    await button(dialog, "סקירת הייבוא האחרון").tap();
    const list = dialog.getByLabel("סקירת החלטות אנשי קשר");
    const positions = [];
    for (const first of ["טיוטה 0", "המשך 0"]) {
      const previous = await list.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop;
      });
      assert.ok(previous > 0);
      await latest.tap();
      await decision(first).waitFor();
      positions.push(await list.evaluate((el) => el.scrollTop));
    }
    assert.deepEqual(positions, [0, 0]);
    assert.equal(warning, "הביטול ישפיע על בחירות מייבוא קודם.");
    assert.equal(writes.length, before);
    assert.deepEqual(await deviceDrafts(page), []);
    console.log("PASS phone preview, latest-only search/undo, 54th duplicate, no writes");
  } finally {
    await page.context().close();
  }
}

async function checkMobileAudienceRecovery(browser, email, password, eventId) {
  const offset = writes.length;
  const people = ["מיה", "ניצן", "דניאלה", "ניר"].map((name, i) => ({
    name: [name + " בדיקת בחירה"],
    tel: ["050300070" + i],
  }));
  const page = await qaPage(browser, true, people);
  try {
    page.setDefaultTimeout(10000);
    await signIn(page, email, password);
    await page.goto(app + "/guests");
    await button(page, "ייבוא אנשי קשר מהטלפון").tap();
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    await button(dialog, "בחרו אנשי קשר מהמכשיר").tap();
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).tap();
    await button(dialog, "סימון להזמנה (4)").tap();
    await button(dialog, "שמור 4 מוזמנים שנבחרו").tap();
    await button(dialog, prepareMessage).tap();
    const rows = checked(await owner.rpc("list_workspace_guests", { _event_id: eventId }));
    const [gone, unchecked, kept, changed] = people.map((person) =>
      rows.find((row) => row.full_name === person.name[0]),
    );
    const selection = dialog.getByLabel("בחרו נמענים");
    const search = dialog.getByLabel("חיפוש קבוצות לבחירה ידנית");
    const details = dialog.locator("details").filter({ hasText: "בדיקת קישור אמיתי" });
    const preview = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
    const change = async (person, phone) =>
      checked(
        await owner.rpc("update_workspace_guest_details", {
          _guest_id: person.id,
          _phone: phone,
          _side: person.side ?? "משותף",
        }),
      );
    const refresh = async () => button(dialog, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").tap();
    const accept = async (name) => {
      page.once("dialog", (prompt) => prompt.accept());
      await button(dialog, name).tap();
    };
    await preview.waitFor();
    await search.fill(unchecked.full_name);
    await dialog.getByRole("checkbox", { name: /ניצן בדיקת בחירה/ }).uncheck();
    await search.fill("");
    await details.locator("summary").tap();
    await details.getByRole("button").first().waitFor();
    assert.equal(await details.getByRole("button").count(), 3);
    const message = dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
    await message.fill("ממתינים לכם $קישור");
    const when = dialog.locator('input[type="datetime-local"]');
    await when.fill("2032-02-03T11:35");
    const central = dialog.getByRole("radio", { name: /מספר WhatsApp Business מרכזי/ });
    await central.check();
    checked(await owner.rpc("delete_workspace_guest", { _guest_id: gone.id }));
    await refresh();
    const keepTwo = "המשך עם 2 קבוצות מאומתות";
    await button(dialog, keepTwo).waitFor();
    assert.equal(await details.getByRole("button").count(), 0);
    assert.ok(await button(dialog, "שמור טיוטה").isDisabled());
    await checkWidth(dialog);
    await accept(keepTwo);
    await preview.waitFor();
    assert.equal(await details.getByRole("button").count(), 2);
    assert.deepEqual(
      (await preview.locator("option").evaluateAll((opts) => opts.map((o) => o.value))).sort(),
      [kept.id, changed.id].sort(),
    );
    assert.ok(await selection.isDisabled());
    assert.equal(await selection.inputValue(), "manual");
    page.once("dialog", (prompt) => prompt.dismiss());
    await button(dialog, "טען גרסה שמורה").tap();
    assert.equal(await message.inputValue(), "ממתינים לכם $קישור");
    assert.ok(await selection.isDisabled());
    await change(changed, "+12025550166");
    await refresh();
    await accept("המשך עם קבוצה מאומתת אחת");
    await preview.waitFor();
    assert.equal(await preview.inputValue(), kept.id);
    await change(changed, changed.phone);
    const complete = page.waitForResponse(
      (res) =>
        res.url().includes("/rpc/list_workspace_rsvps") && res.request().method() !== "OPTIONS",
    );
    await refresh();
    await complete;
    await preview.waitFor();
    assert.equal(await preview.locator("option").count(), 1);
    assert.equal(await preview.inputValue(), kept.id);
    assert.equal(await when.inputValue(), "2032-02-03T11:35");
    assert.ok(await central.isChecked());
    await checkWidth(dialog);
    // When no matching destination remains, the campaign must stay locked.
    await change(kept, "+12025550167");
    await refresh();
    await dialog.getByText(/אחת הקבוצות שנשמרו חסרה/).waitFor();
    assert.equal(await dialog.getByRole("button", { name: /המשך עם/ }).count(), 0);
    assert.ok(await button(dialog, "שמור טיוטה").isDisabled());
    assert.equal(await preview.count(), 0);
    assert.deepEqual(writes.slice(offset), [importRpc]);
    console.log(
      "PASS mobile import recovery: removal, deselection, revalidation, phone reversal and no valid recipients",
    );
  } finally {
    await page.context().close();
  }
}

async function checkIncompletePicker(browser, email, password, eventId) {
  const before = writes.length;
  const page = await qaPage(browser, true, [
    { name: ["תמר גפן"], tel: [] },
    { name: [], tel: [invited[0].phone] },
  ]);
  await signIn(page, email, password);
  await page.goto(app + "/guests");
  await button(page, "ייבוא אנשי קשר מהטלפון").tap();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  await button(dialog, "בחרו אנשי קשר מהמכשיר").tap();
  await dialog.getByRole("tab", { name: "סקירה ושמירה", selected: true }).waitFor();
  await dialog.getByText("כבר ברשימת המוזמנים", { exact: true }).waitFor();
  assert.equal(await dialog.getByLabel("השלמת שם מלא").count(), 0);
  const field = dialog.getByLabel("השלמת מספר טלפון");
  await field.fill("050-100-0102");
  await button(dialog, "עדכון בטיוטה").tap();
  await dialog.getByRole("alert").filter({ hasText: "כבר שייך למוזמן באירוע" }).waitFor();
  assert.equal(await field.inputValue(), "050-100-0102");
  await field.fill("050-001-4315");
  await field.press("Enter");
  const choice = dialog.getByLabel("החלטה עבור תמר גפן");
  assert.equal(await choice.inputValue(), "");
  assert.deepEqual(await deviceDrafts(page), []);
  await button(dialog, "סימון להזמנה (1)").tap();
  assert.equal(await choice.inputValue(), "invite");
  await checkWidth(dialog);
  assert.equal(writes.length, before);
  await button(dialog, "שמור את המוזמן שנבחר").tap();
  await dialog.getByText("מוזמן נשמר", { exact: true }).waitFor();
  assert.deepEqual(writes.slice(before), [importRpc]);
  const payload = requests.at(-1)._contacts;
  assert.equal(payload.length, 1);
  assert.equal(payload[0]._phone, "+972500014315");
  assert.equal(payload[0]._first_name, null);
  const guests = checked(await owner.rpc("list_workspace_guests", { _event_id: eventId }));
  const added = guests.filter((row) => row.phone === "+972500014315");
  assert.equal(added.length, 1);
  assert.equal(added[0].full_name, "תמר גפן");
  await page.context().close();
  console.log(
    "PASS incomplete mobile picker, saved guest collision, local correction, explicit one-row import",
  );
}

const browser = await browserType.launch();
console.log("Local QA", engine, browser.version());
let userId;
try {
  const page = await qaPage(browser, true);
  const email = "qa-greetings-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  userId = checked(await admin.createUser({ email, password, email_confirm: true })).user.id;
  checked(await owner.auth.signInWithPassword({ email, password }));
  const event = checked(await owner.from("events").select("id").eq("owner_id", userId).single());
  await checkLatestContacts(browser, email, password);
  await incompleteDraft(browser, email, password);
  await checkPickerPrivacy(browser, email, password);
  const fallback = await qaPage(browser, true, null);
  await reviewPhoneFiles(fallback, email, password);
  await fallback.context().close();
  await signIn(page, email, password);
  const guests = await importContacts(page, event.id);
  await preview(page, guests);
  const desktop = await qaPage(browser, false);
  await signIn(desktop, email, password);
  await reviewDesktopFile(desktop);
  await desktop.context().close();
  const bulk = await qaPage(browser, false);
  await signIn(bulk, email, password);
  await checkLargeImport(bulk, event.id);
  await bulk.context().close();
  await checkIncompletePicker(browser, email, password, event.id);
  await checkMobileAudienceRecovery(browser, email, password, event.id);
  console.log("PASS desktop CSV, keyboard selection, number change and local draft restore");
} finally {
  try {
    await browser.close();
  } finally {
    if (userId) checked(await admin.deleteUser(userId));
  }
}
console.log(
  "PASS mobile contact review, committed response loss, device draft replay, later name edit and RSVP previews",
);
