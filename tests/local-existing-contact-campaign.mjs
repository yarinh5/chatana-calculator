// node tests/local-existing-contact-campaign.mjs <qa-dir> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Use the isolated wedding-os-qa-sync stack");
const { app, API_URL, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const saveDraft = "save_workspace_rsvp_campaign_draft";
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
        if (rpc !== importContacts && rpc !== saveDraft) return route.abort();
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
  async function verifyRecipients(expected) {
    await preview.waitFor();
    const ids = Object.keys(expected);
    await dialog
      .getByRole("group", { name: "קבוצות הזמנה שנבחרו: " + ids.length, exact: true })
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
  await button(dialog, "שמור את המוזמן שנבחר").click();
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
    "PASS new-only default, explicit mixed audience, saved draft and changed number blocked",
  );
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
