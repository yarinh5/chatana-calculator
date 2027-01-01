// node tests/local-contact-preference.mjs <qa-dir> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Use the isolated wedding-os-qa-sync stack");
const { app, API_URL, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const importContacts = "import_workspace_contacts";
const contacts = [
  { name: "דנה לוי", home: "+97230000181", cell: "+972500000181" },
  { name: "שירה בר", home: "+97230000182", cell: "+972500000182" },
];
const file = {
  name: "preferences.vcf",
  mimeType: "text/vcard",
  buffer: Buffer.from(
    [
      "BEGIN:VCARD",
      "VERSION:4.0",
      "N:לוי;דנה;;;",
      "FN:דנה לוי",
      "TEL;TYPE=HOME:03-000-0181",
      "TEL;PREF=1:050-000-0181",
      "END:VCARD",
      "BEGIN:VCARD",
      "VERSION:3.0",
      "N:בר;שירה;;;",
      "FN:שירה בר",
      "TEL;TYPE=HOME:03-000-0182",
      "TEL;TYPE=CELL,PREF:050-000-0182",
      "END:VCARD",
      "",
    ].join("\r\n"),
  ),
};

async function checkDefault(select, contact) {
  assert.equal(await select.inputValue(), contact.cell);
  assert.deepEqual(
    await select.locator("option:enabled").evaluateAll((options) => options.map((o) => o.value)),
    [contact.home, contact.cell],
  );
  assert.match(await select.locator("option:checked").innerText(), /מועדף/);
  assert.doesNotMatch(await select.locator("option:enabled:not(:checked)").innerText(), /מועדף/);
}

let stage = "local owner";
try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const guests = () => owner.rpc("list_workspace_guests", { _event_id: event_id });
  assert.equal((await guests()).length, 0);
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
        if (rpc !== importContacts) return route.abort();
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

  const open = button(page, "ייבוא אנשי קשר מהטלפון");
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const phone = ({ name }) => dialog.getByLabel("מספר להזמנה עבור " + name, { exact: true });
  stage = "preferred number on swipe cards";
  await open.click();
  await dialog.getByLabel("בחירת קובצי אנשי קשר", { exact: true }).setInputFiles(file);
  for (const contact of contacts) {
    await dialog.getByRole("heading", { name: contact.name, exact: true }).waitFor();
    await checkDefault(dialog.getByLabel("מספר להזמנה"), contact);
    await button(dialog, "להזמין").click();
  }

  stage = "review defaults and choose a different destination";
  await button(dialog, "לסקירה ושמירה").click();
  for (const contact of contacts) await checkDefault(phone(contact), contact);
  const [first, second] = contacts;
  await phone(first).selectOption(first.home);
  assert.equal(await phone(first).inputValue(), first.home);
  assert.equal(await phone(second).inputValue(), second.cell);

  stage = "opt in to device draft and resume";
  await dialog.getByRole("tab", { name: "ייבוא", exact: true }).click();
  await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר").waitFor();
  await button(dialog, "סגור ושמור טיוטה במכשיר").click();
  await dialog.waitFor({ state: "hidden" });
  await page.reload();
  await open.click();
  await button(dialog, "המשך טיוטה שמורה במכשיר").click();
  await dialog.getByRole("tab", { name: "סקירה ושמירה", exact: true }).click();
  assert.equal(await phone(first).inputValue(), first.home);
  assert.match(await phone(first).locator("option:enabled:not(:checked)").innerText(), /מועדף/);
  await checkDefault(phone(second), second);
  for (const { name } of contacts)
    assert.equal(await dialog.getByLabel("החלטה עבור " + name).inputValue(), "invite");
  assert.deepEqual(writes, []);
  assert.equal((await guests()).length, 0);

  stage = "single import and persisted owner phone values";
  await button(dialog, "שמור 2 מוזמנים שנבחרו").click();
  const prepare = button(dialog, "הכנת הודעה לקבוצות שנשמרו");
  await prepare.waitFor();
  const saved = await guests();
  assert.equal(saved.length, 2);
  assert.equal(saved.find((row) => row.full_name === first.name)?.phone, first.home);
  assert.equal(saved.find((row) => row.full_name === second.name)?.phone, second.cell);
  assert.deepEqual(writes, [importContacts]);

  stage = "RSVP preview without sending";
  await prepare.click();
  const preview = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  await preview.waitFor();
  await dialog.getByRole("group", { name: "קבוצות הזמנה שנבחרו: 2", exact: true }).waitFor();
  const previewIds = () =>
    preview.locator("option").evaluateAll((options) => options.map((o) => o.value));
  const guestId = (contact) => saved.find((row) => row.full_name === contact.name).id;
  stage = "changed destination needs a reviewed greeting";
  assert.deepEqual(await previewIds(), [guestId(second)]);
  await dialog.locator("pre").filter({ hasText: "היי שירה," }).waitFor();
  const editor = dialog
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: "שמות פנייה אישיים" }) });
  await editor.locator("summary").click();
  const greeting = editor
    .getByText(first.name, { exact: true })
    .locator("..")
    .getByLabel("שם פרטי לפנייה");
  assert.equal(await greeting.inputValue(), "");
  await greeting.fill("דנה");
  stage = "both previews after reviewing the alternate number";
  await preview.selectOption(guestId(first));
  await dialog.locator("pre").filter({ hasText: "היי דנה," }).waitFor();
  assert.deepEqual((await previewIds()).sort(), saved.map((row) => row.id).sort());
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(writes, [importContacts]);
  console.log(
    "PASS vCard preferences, explicit override, draft restore, single import and RSVP preview",
  );
} catch (error) {
  const line = error.stack?.match(/local-contact-preference\.mjs:(\d+)/)?.[1];
  throw Error(
    "Contact preference QA failed at " + stage + " (" + error.name + ", line " + line + ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
