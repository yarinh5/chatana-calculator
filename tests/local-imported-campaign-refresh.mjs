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
      if (rpc === "list_workspace_rsvps" && hold) await hold.promise;
      if (!/^(list|get|has|is|can)_/.test(rpc) && req.method() !== "GET") {
        writes.push(rpc);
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
