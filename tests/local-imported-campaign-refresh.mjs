// With tests/local-browser-qa.mjs, run this file with <local QA directory> [Playwright root]
// [--realtime] [--webkit]. Simulate the device selection only. The account and RPCs are local.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const writes = [];
const importRpc = "import_workspace_contacts";
const saveNames = "save_workspace_recipient_names";
const listNames = "list_workspace_guest_recipient_names";
let confirmations = 0;
let committed = false;
let fault = "lost";
let stage = "open import";
let hold;
try {
  const owner = await account();
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(9000);
  await page.routeWebSocket(/.*/, (ws) => ws.close());
  await page.route("**/*", async (route) => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (origin === app) return route.continue();
    if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
    if (req.method() !== "OPTIONS" && pathname.startsWith("/rest/v1/")) {
      const rpc = pathname.split("/").at(-1);
      if (rpc === "list_workspace_rsvps_with_link_id" && hold) await hold.promise;
      if (rpc === listNames) {
        confirmations++;
        if (fault === "stale") {
          const response = await route.fetch({ maxRedirects: 0 });
          const rows = await response.json();
          // Same new name but a different destination cannot verify this update.
          for (const row of rows)
            if (row.first_name === "שני") row.phone_snapshot = "+972507771155";
          return route.fulfill({ response, json: rows });
        }
      }
      if (!/^(list|get|has|is|can)_/.test(rpc) && req.method() !== "GET") {
        writes.push(rpc);
        if (rpc === saveNames) {
          if (fault === "lost") {
            const result = await route.fetch({ maxRedirects: 0 });
            committed = result.ok() && (await result.json()) === 2;
            await result.dispose();
            return route.abort("failed");
          }
          if (fault === "empty") return route.fulfill({ json: 0 });
          if (fault === "denied")
            return route.fulfill({
              status: 403,
              json: { code: "42501", message: "ACCESS_DENIED" },
            });
          return route.continue();
        }
        if (rpc !== importRpc) return route.abort();
      }
    }
    return route.continue();
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "contacts", {
      value: {
        async getProperties() {
          return ["name", "tel"];
        },
        async select(fields, options) {
          if (fields.join() !== "name,tel" || !options.multiple) throw Error("Unexpected picker");
          return Array.from({ length: 27 }, (_, i) => ({
            name: [i === 26 ? "מספר נוסף" : "קבוצת בדיקה " + (i + 1)],
            tel: ["050777" + (1100 + i)],
          }));
        },
      },
    });
  });
  await page.goto(app + "/guests");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/guests");
  await button(page, "ייבוא אנשי קשר מהטלפון").click();
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  await button(dialog, "בחרו אנשי קשר מהמכשיר").click();
  await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
  await button(dialog, "סימון להזמנה (27)").click();
  await button(dialog, "שמור 27 מוזמנים שנבחרו").click();
  await button(dialog, "הכנת הודעה לקבוצות שנשמרו").click();

  stage = "filter 26 of 27 selected recipients and go to page two";
  const review = dialog.getByRole("group", { name: "בדיקת פרטים לפי קבוצת הזמנה" });
  const search = review.getByLabel("חיפוש בנמעני הטיוטה");
  const filter = review.getByLabel("סינון לפי תקינות הפרטים");
  await search.fill("קבוצת בדיקה");
  await filter.selectOption("blocked");
  await button(review, "הבא").click();
  const pageTwo = review.getByText("עמוד 2 מתוך 2");
  await pageTwo.waitFor();
  const refresh = button(dialog, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין");
  const save = button(dialog, "שמור טיוטה");
  const busy = dialog.getByText(/מרעננים את רשימת הנמענים|בודקים את הקבוצות שנשמרו/);
  stage = "keep review mounted and disable saves during an RSVP refresh";
  hold = Promise.withResolvers();
  await refresh.click();
  await busy.waitFor();
  assert.ok(await save.isDisabled());
  assert.equal(await search.count(), 1, "Recipient review unmounted during refetch");
  assert.equal(await search.inputValue(), "קבוצת בדיקה");
  assert.equal(await filter.inputValue(), "blocked");
  const template = dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
  const custom = "היי $שם פרטי, מחכים לך! $קישור";
  await template.fill(custom);
  hold.resolve();
  hold = undefined;
  await busy.waitFor({ state: "hidden" });
  await pageTwo.waitFor();
  assert.equal(await template.inputValue(), custom);
  assert.equal(await search.inputValue(), "קבוצת בדיקה");
  assert.equal(await filter.inputValue(), "blocked");
  assert.deepEqual(writes, [importRpc]);
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  console.log("PASS import and background refresh, audience search, filter, page and template");

  stage = "verify committed names after losing the write response";
  const editor = dialog.locator("details").filter({ hasText: "שמות פנייה אישיים" });
  await editor.locator("summary").click();
  const nameSearch = editor.getByLabel("חיפוש שמות פנייה");
  const field = editor.getByLabel("שם פרטי לפנייה");
  const dirty = dialog.getByText(/עריכות לשמות פנייה נשמרות בנפרד/);
  await nameSearch.fill("0507771101");
  await field.fill("הילה");
  await nameSearch.fill("0507771102");
  await field.fill("שירה");
  await dirty.waitFor();
  const before = confirmations;
  await button(editor, "שמרו את כל השמות (2)").click();
  await editor.getByRole("button", { name: /שמרו את כל השמות/ }).waitFor();
  assert.ok(committed);
  assert.deepEqual(writes, [importRpc, saveNames]);
  assert.equal(confirmations, before + 1, "Lost save must reread the names once");
  await dirty.waitFor({ state: "hidden" });
  assert.equal(await editor.getByRole("alert").count(), 0);
  const event = {
    _event_id: (await owner.client.from("events").select("id").eq("owner_id", owner.id).single())
      .data.id,
  };
  const names = () => owner.rpc(listNames, event);
  const saved = await names();
  assert.equal(saved.length, 2);
  const person = saved.find((item) => item.first_name === "שירה");
  assert.equal(person.phone_snapshot, "+972507771102");
  const example = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  await example.selectOption(person.guest_id);
  await dialog
    .getByText(/היי שירה, מחכים לך!/)
    .first()
    .waitFor();

  stage = "do not retain meaningless whitespace or swallow a multi-word name";
  await field.fill("שירה ");
  assert.equal(await field.inputValue(), "שירה ");
  await field.pressSequentially("לי");
  assert.equal(await field.inputValue(), "שירה לי");
  await dirty.waitFor();
  await field.fill("שירה ");
  await field.blur();
  assert.equal(await field.inputValue(), "שירה");
  assert.equal(await dirty.count(), 0);
  const changeName = (name) =>
    owner.rpc("set_workspace_guest_recipient_name", {
      ...event,
      _guest_id: person.guest_id,
      _first_name: name,
      _expected_phone: person.phone_snapshot,
    });
  await changeName("רוני");
  await refresh.click();
  await dialog
    .getByText(/היי רוני, מחכים לך!/)
    .first()
    .waitFor();
  assert.equal(await field.inputValue(), "רוני");
  assert.equal(await dirty.count(), 0);

  stage = "a zero count and a different server value do not confirm the draft";
  fault = "empty";
  await field.fill("נועה");
  await button(editor, "שמור שם").click();
  await editor
    .getByRole("alert")
    .filter({ hasText: /לא ניתן לאמת/ })
    .waitFor();
  assert.equal(await field.inputValue(), "נועה");
  await dirty.waitFor();
  assert.deepEqual(writes, [importRpc, saveNames, saveNames]);
  await changeName("עדי");
  fault = "conflict";
  await button(editor, "שמור שם").click();
  await button(editor, "השתמשו בשם השמור").waitFor();
  assert.equal(await field.inputValue(), "נועה");
  assert.ok(await field.isDisabled());
  assert.equal((await names()).find((row) => row.guest_id === person.guest_id).first_name, "עדי");
  await button(editor, "השתמשו בשם השמור").click();
  assert.equal(await field.inputValue(), "עדי");
  assert.equal(await dirty.count(), 0);
  assert.deepEqual(writes, [importRpc, saveNames, saveNames, saveNames]);
  console.log(
    "PASS name batch recovery, personal preview, spaces, changed name, false success and PT409",
  );
  stage = "mismatched verification, later confirmation and another editor";
  fault = "stale";
  await field.fill("שני");
  await button(editor, "שמור שם").click();
  await editor
    .getByRole("alert")
    .filter({ hasText: /השרת אישר/ })
    .waitFor();
  await dirty.waitFor();
  assert.equal(await field.inputValue(), "שני");
  fault = "none";
  await refresh.click();
  await dirty.waitFor({ state: "hidden" });
  assert.equal(await editor.getByRole("alert").count(), 0);
  await changeName("נטע");
  await refresh.click();
  await dialog
    .getByText(/היי נטע, מחכים לך!/)
    .first()
    .waitFor();
  assert.equal(await field.inputValue(), "נטע");
  assert.equal(await dirty.count(), 0);
  stage = "permission denial keeps the text without a verification request";
  fault = "denied";
  const reads = confirmations;
  await field.fill("איילת");
  await button(editor, "שמור שם").click();
  await editor
    .getByRole("alert")
    .filter({ hasText: /אין הרשאה/ })
    .waitFor();
  assert.equal(await field.inputValue(), "איילת");
  assert.equal(confirmations, reads);
  assert.deepEqual(writes, [importRpc, ...Array(5).fill(saveNames)]);
  assert.equal((await names()).find((row) => row.guest_id === person.guest_id).first_name, "נטע");
  console.log("PASS destination mismatch, later confirmation, new greeting and denied save");
} catch (error) {
  console.error("Failed at", stage);
  throw error;
} finally {
  hold?.resolve();
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
