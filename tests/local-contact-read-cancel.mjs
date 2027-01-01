// node tests/local-contact-read-cancel.mjs <QA directory> [Playwright root] --realtime [--webkit]
// Only the picker, a delayed file and the timing of a device draft read are simulated.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage = "login";
try {
  const owner = await account();
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(8500);
  await page.clock.install();
  const writes = [];
  const unexpected = [];
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (![app, API_URL].includes(origin) || pathname.startsWith("/functions/"))
      return route.abort();
    if (
      request.method() === "POST" &&
      /import_workspace_contacts|campaign|rsvp_link/.test(pathname)
    ) {
      writes.push(pathname);
      return route.abort();
    }
    return route.continue();
  });
  page.on("dialog", async (dialog) => {
    unexpected.push(dialog.type());
    await dialog.dismiss();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(owner.email);
  await page.locator("input[type=password]").fill(owner.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/guests");
  const open = button("ייבוא אנשי קשר מהטלפון");
  await open.waitFor();
  await page.evaluate(() => {
    const gate = (window.gate = { calls: 0 });
    Object.defineProperty(navigator, "contacts", {
      value: {
        async getProperties() {
          if (gate.holdProbe) {
            await new Promise((resolve) => (gate.probe = resolve));
            return [];
          }
          return ["name", "tel"];
        },
        async select() {
          gate.calls++;
          await new Promise((resolve) => (gate.picker = resolve));
          return [{ name: ["חזרה מאוחרת"], tel: ["0500000113"] }];
        },
      },
    });
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      const bytes = await read.call(this);
      if (this.name === "delayed.vcf") await new Promise((resolve) => (gate.file = resolve));
      return bytes;
    };
  });
  const release = (id) =>
    page.evaluate(async (key) => {
      window.gate[key]();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, id);
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const tab = (name) => dialog.getByRole("tab", { name, exact: true });
  const review = tab("סקירה ושמירה");
  const source = tab("ייבוא");
  const pick = button("בחרו אנשי קשר מהמכשיר");
  const stop = button("הפסקת המתנה");
  const stopOnScreen = async () => {
    assert.ok(
      await stop.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return (
          box.height >= 44 &&
          box.top >= 0 &&
          box.bottom <= innerHeight &&
          el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
        );
      }),
    );
    await stop.tap();
  };
  const file = dialog.getByLabel("בחירת קובצי אנשי קשר");
  const decision = (person) => dialog.getByLabel("החלטה עבור " + person, { exact: true });
  const card = (name, person, tel) => ({
    name,
    mimeType: "text/vcard",
    buffer: Buffer.from("BEGIN:VCARD\r\nFN:" + person + "\r\nTEL:" + tel + "\r\nEND:VCARD"),
  });

  stage = "keep unsaved choices while waiting for the phone";
  await open.tap();
  await file.setInputFiles(card("first.vcf", "אור לוי", "0500000111"));
  await review.tap();
  await decision("אור לוי").selectOption("invite");
  await source.tap();
  await pick.tap();
  await page.waitForFunction(() => window.gate.calls === 1);
  await page.clock.fastForward(31000);
  assert.ok(await review.isDisabled());
  assert.ok(await file.isDisabled());
  assert.ok(await stop.isVisible(), "No way to leave the pending picker without closing the draft");
  await stopOnScreen();
  assert.ok(await review.isEnabled());
  assert.ok(await file.isEnabled());

  stage = "late picker result during a replacement file read";
  const replace = dialog.getByLabel("החלפת הטיוטה בקבצים אחרים");
  await replace.setInputFiles(card("delayed.vcf", "קובץ מאוחר", "0500000114"));
  await page.waitForFunction(() => !!window.gate.file);
  await release("picker");
  assert.ok(await stop.isVisible());
  assert.ok(await review.isDisabled());
  await stopOnScreen();

  stage = "paste while the old file is still unresolved";
  await dialog.locator("summary").filter({ hasText: "הדבקת רשימת אנשי קשר" }).tap();
  await dialog.getByLabel("רשימת שמות וטלפונים").fill("שני גל 0500000112");
  await button("הוספת הרשימה לבדיקה").tap();
  await review.tap();
  await release("file");
  assert.equal(await decision("אור לוי").inputValue(), "invite");
  assert.equal(await decision("שני גל").inputValue(), "");
  assert.equal(await decision("קובץ מאוחר").count(), 0);
  assert.equal(await decision("חזרה מאוחרת").count(), 0);
  assert.equal(await dialog.getByRole("alert").count(), 0);
  assert.deepEqual(unexpected, []);
  await source.tap();
  await button("שמור את הטיוטה במכשיר הזה").tap();
  await dialog.getByText("הטיוטה שמורה במכשיר", { exact: true }).waitFor();
  await button("סגור ושמור טיוטה במכשיר").tap();
  await dialog.waitFor({ state: "hidden" });

  stage = "retry the support check, never open the picker automatically";
  await page.evaluate(() => (window.gate.holdProbe = true));
  await open.tap();
  await page.waitForFunction(() => !!window.gate.probe);
  await page.clock.fastForward(16000);
  const retry = button("בדקו שוב את תמיכת המכשיר");
  await retry.waitFor();
  assert.ok(await file.isEnabled());
  await page.evaluate(() => (window.gate.holdProbe = false));
  await retry.tap();
  await pick.waitFor();
  await release("probe");
  assert.ok(await pick.isEnabled());
  assert.equal(await page.evaluate(() => window.gate.calls), 1);

  stage = "cancel a delayed draft verification then try again";
  const restore = button("המשך טיוטה שמורה במכשיר");
  await restore.waitFor();
  await page.evaluate(() => {
    const original = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args) {
      IDBFactory.prototype.open = original;
      const request = original.apply(this, args);
      request.addEventListener("success", (event) => {
        event.stopImmediatePropagation();
        const db = request.result;
        const transaction = db.transaction.bind(db);
        db.transaction = (...options) => {
          const tx = transaction(...options);
          tx.addEventListener("complete", () => (window.gate.draftRead = true));
          return tx;
        };
        window.gate.draft = () => request.onsuccess(event);
      });
      return request;
    };
  });
  await restore.tap();
  await page.waitForFunction(() => !!window.gate.draft);
  await stopOnScreen();
  await release("draft");
  await page.waitForFunction(() => window.gate.draftRead);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.ok(await restore.isEnabled());
  assert.ok(await review.isDisabled());
  await restore.tap();
  await review.tap();
  assert.equal(await decision("אור לוי").inputValue(), "invite");
  assert.equal(await decision("שני גל").inputValue(), "");
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  assert.deepEqual(writes, []);
  assert.deepEqual(unexpected, []);
  console.log(
    "PASS device, file and draft cancellation, stale results, picker probe recovery, no guest writes",
  );
} catch (error) {
  const line = error.stack?.match(/local-contact-read-cancel\.mjs:\d+/)?.[0];
  throw Error(stage + " (" + error.name + ", " + line + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
