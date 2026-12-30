// node tests/local-contact-phone-length.mjs <isolated QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Use the isolated sync stack");
const { app, API_URL, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage = "prepare prior import";
try {
  const owner = await account();
  const [{ event_id: eventId }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: eventId };
  // Simulate an old import where the second response was lost. Only local synthetic data.
  const old = (name, phone) => ({
    ...scope,
    _request_id: randomUUID(),
    _full_name: name,
    _group_size: 1,
    _phone: phone,
    _side: "משותף",
  });
  const prior = old("אור כהן", "+97250234567");
  const frozen = old("רות לוי", "+97272234567");
  const [receipt, replay] = await owner.rpc("import_workspace_contacts", {
    ...scope,
    _contacts: [prior, frozen].map((item) => ({ ...item, _first_name: null })),
  });
  assert.equal(receipt.outcome, "created");
  assert.equal(replay.outcome, "created");
  const createdAt = Date.now();
  const draft = {
    key: owner.id + ":" + eventId,
    userId: owner.id,
    eventId,
    schemaVersion: 1,
    createdAt,
    expiresAt: createdAt + 30 * 86400000,
    receipts: [{ guestId: receipt.imported_guest_id, phone: prior._phone }],
    rows: [
      { fullName: frozen._full_name, phones: [frozen._phone], decision: "invite", request: frozen },
      {
        fullName: "נועה אור",
        phones: ["+97254234567"],
        givenName: "נועה",
        decision: "invite",
        selectedPhone: "+97254234567",
      },
      {
        fullName: "רותם לוי",
        phones: ["+972522345672", "+972323456789"],
        givenName: "רותם",
        decision: "invite",
        selectedPhone: "+972323456789",
      },
    ],
  };
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(9000);
  const writes = [];
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", (route) => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (![app, API_URL].includes(origin) || pathname.startsWith("/functions/"))
      return route.abort();
    if (pathname === "/rest/v1/rpc/import_workspace_contacts" && req.method() === "POST")
      writes.push(req.postDataJSON()._contacts);
    return route.continue();
  });
  stage = "sign in and install the previous device draft";
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(owner.email);
  await page.locator("input[type=password]").fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.evaluate(
    (data) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("wb-contact-import-drafts", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("drafts", { keyPath: "key" });
        open.onerror = () => reject();
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("drafts", "readwrite");
          tx.objectStore("drafts").put(data);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject();
        };
      }),
    draft,
  );
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const resume = async () => {
    await page.goto(app + "/guests");
    await button(page, "ייבוא אנשי קשר מהטלפון").click();
    await button(dialog, "המשך טיוטה שמורה במכשיר").click();
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  };
  stage = "wrong length requires correction, alternate destinations need explicit selection";
  await resume();
  const fix = dialog.getByLabel("השלמת מספר טלפון");
  const choose = dialog.getByLabel(/^מספר להזמנה/);
  assert.equal(await fix.inputValue(), "+97254234567");
  assert.equal(await choose.inputValue(), "+972323456789");
  assert.ok(await button(dialog, "שמור 2 מוזמנים שנבחרו").isDisabled());
  // Inspect the native option. The select must remain enabled for correction.
  assert.ok(await choose.isEnabled());
  assert.ok(await choose.evaluate((s) => s.selectedOptions[0].matches(":disabled")));
  assert.match(await choose.locator("option:checked").innerText(), /מספר לא תקין/);
  await dialog.getByText(/המספר שנבחר עבור רותם לוי לא תקין/).waitFor();
  assert.equal(writes.length, 0);
  await button(dialog, "סגור ושמור טיוטה במכשיר").click();
  await dialog.waitFor({ state: "hidden" });
  stage = "restore a second time and correct the phone without losing the frozen request";
  await resume();
  assert.equal(await choose.inputValue(), "+972323456789");
  assert.equal(await fix.inputValue(), "+97254234567");
  await choose.selectOption("+972522345672");
  await dialog.getByText(/המספר שנבחר עבור רותם לוי לא תקין/).waitFor({ state: "hidden" });
  await fix.fill("054-234-5678");
  await button(dialog, "עדכון בטיוטה").click();
  await button(dialog, "שמור 3 מוזמנים שנבחרו").click();
  await dialog.getByText(/אומתה שמירה קודמת/).waitFor();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0][0], { ...frozen, _first_name: null });
  assert.deepEqual(
    writes[0].slice(1).map((r) => [r._phone, r._first_name]),
    [
      ["+972542345678", null],
      ["+972522345672", null],
    ],
  );
  const guests = await owner.rpc("list_workspace_guests", scope);
  assert.equal(guests.length, 4);
  assert.equal(guests.filter((g) => g.id === replay.imported_guest_id).length, 1);
  console.log(
    "PASS two restores, explicit correction and reselection, exact replay without duplicates",
  );
  stage = "campaign excludes both original invalid destinations";
  await button(dialog, "הכנת הודעה לקבוצות שנשמרו").click();
  await dialog
    .getByRole("textbox", { name: "נוסח ההודעה", exact: true })
    .fill("נשמח לראותכם $קישור");
  await dialog.getByText(/טלפונים לא תקינים: 2/).waitFor();
  const picker = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  const eligible = guests
    .filter((g) => g.phone === "+972522345672" || g.phone === "+972542345678")
    .map((g) => g.id)
    .sort();
  const options = () =>
    picker.locator("option").evaluateAll((rows) => rows.map((row) => row.value).sort());
  await picker.waitFor();
  assert.deepEqual(await options(), eligible);
  page.once("dialog", (d) => d.accept());
  await button(dialog, "בחירה ידנית של הקבוצות התקינות בלבד (2)").click();
  await dialog.getByText(/טלפונים לא תקינים: 2/).waitFor({ state: "hidden" });
  assert.deepEqual(await options(), eligible);
  assert.ok(
    (await owner.rpc("list_workspace_rsvps_with_link_id", scope)).every((r) => !r.link_active),
  );
  assert.equal(writes.length, 1);
  console.log(
    "PASS only corrected destinations in preview, invalid receipts retained, no link issuance",
  );
} catch (error) {
  throw Error(
    "Contact phone check failed at " +
      stage +
      " (" +
      error.name +
      ", " +
      error.stack?.match(/local-contact-phone-length\.mjs:\d+/)?.[0] +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
