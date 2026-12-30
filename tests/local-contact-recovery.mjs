// With local-browser-qa.mjs running, use the isolated stack only.
// node tests/local-contact-recovery.mjs <QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
let stage = "local sign-in";

try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(11000);
  const sent = [];
  let committed = false;
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", async (route) => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (![app, API_URL].includes(origin) || pathname.startsWith("/functions/"))
      return route.abort();
    if (
      origin === API_URL &&
      pathname === "/rest/v1/rpc/import_workspace_contacts" &&
      req.method() === "POST"
    ) {
      sent.push(req.postDataJSON());
      if (sent.length === 1) {
        const response = await route.fetch({ maxRedirects: 0 }).catch(() => null);
        committed = response?.ok() ?? false;
        await response?.dispose();
        return route.abort("failed").catch(() => {});
      }
    }
    return route.continue();
  });
  const name = "רות שפירא";
  // The OS picker is simulated. Both import attempts reach the actual local RPC.
  await page.addInitScript((name) => {
    Object.defineProperty(navigator, "contacts", {
      value: {
        getProperties: async () => ["name", "tel"],
        select: async () => [{ name: [name], tel: ["0500016221"] }],
      },
    });
  }, name);
  const button = (label) => page.getByRole("button", { name: label, exact: true });
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(owner.email);
  await page.locator("input[type=password]").fill(owner.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/guests");
  const open = button("ייבוא אנשי קשר מהטלפון");
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const tab = (label) => dialog.getByRole("tab", { name: label, exact: true });
  const resume = button("המשך טיוטה שמורה במכשיר");
  const file = dialog.getByLabel("בחירת קובצי אנשי קשר");
  const review = tab("סקירה ושמירה");
  const source = tab("ייבוא");
  const save = button("שמור את המוזמן שנבחר");
  const draftName = "שחר לב";
  stage = "save an unrelated file as device draft";
  await open.click();
  await file.setInputFiles({
    name: "earlier.vcf",
    mimeType: "text/vcard",
    buffer: Buffer.from("BEGIN:VCARD\r\nFN:" + draftName + "\r\nTEL:0500016222\r\nEND:VCARD"),
  });
  await review.click();
  await source.click();
  await button("שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר", { exact: true }).waitFor();
  await button("סגור ושמור טיוטה במכשיר").click();
  await dialog.waitFor({ state: "hidden" });
  stage = "choose a different contact without overwriting previous draft";
  await open.click();
  await resume.waitFor();
  await button("בחרו אנשי קשר מהמכשיר").click();
  await review.click();
  await dialog.getByLabel("החלטה עבור " + name, { exact: true }).selectOption("invite");
  assert.equal(sent.length, 0);
  stage = "lose the acknowledgement of a committed request";
  await save.click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /לחצו שוב על שמירה/ })
    .waitFor();
  await dialog.getByText(/ניסיון שמירה שלא אומת יישלח שוב/).waitFor();
  assert.ok(committed);
  const read = () => owner.rpc("list_workspace_guests", { _event_id: event_id });
  assert.deepEqual(
    (await read()).map((row) => row.full_name),
    [name],
  );
  await source.click();
  stage = "retain the request id until verification";
  assert.ok(await resume.isDisabled());
  await dialog.getByText(/לפני שחזור הטיוטה/).waitFor();
  await dialog.getByText(/מקור אחרון · אנשי קשר מהמכשיר/).waitFor();
  await review.click();
  await save.click();
  await dialog.getByText(/אומתה שמירה קודמת/).waitFor();
  assert.equal(sent.length, 2);
  assert.ok(sent[0]._contacts[0]._request_id);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(
    (await read()).map((row) => row.full_name),
    [name],
  );
  stage = "recover earlier draft after verified replay";
  await source.click();
  assert.ok(await resume.isEnabled());
  page.once("dialog", (d) => d.accept());
  await resume.click();
  await review.click();
  await dialog.getByLabel("החלטה עבור " + draftName, { exact: true }).waitFor();
  await source.click();
  await dialog.getByLabel("שם איש הקשר להזנה ידנית").fill("ניר ברק");
  await dialog.getByLabel("מספר טלפון להזנה ידנית").fill("0500016223");
  await button("הוסף לבדיקה").click();
  await review.click();
  await source.click();
  await dialog.getByText(/מקור אחרון · הזנה ידנית/).waitFor();
  assert.equal(sent.length, 2);
  console.log(
    mobile ? "WebKit 390x844" : "Chromium desktop",
    "PASS lost reply, same request, one guest, older draft recovered, source labels",
  );
} catch (error) {
  throw Error("Local contact recovery failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
