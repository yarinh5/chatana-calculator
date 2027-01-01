// node tests/local-contact-timeout.mjs <local QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage;

async function exercise(stallWrite) {
  stage = "setup";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  const release = Promise.withResolvers();
  const writes = [];
  let blocked = false;
  let refreshed = 0;
  let unexpected = 0;
  try {
    await page.clock.install();
    page.setDefaultTimeout(9500);
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.route("**/*", async (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
      if (request.method() !== "POST") return route.continue();
      if (pathname === "/rest/v1/rpc/import_workspace_contacts") {
        writes.push(request.postDataJSON()._contacts);
        if (!stallWrite || writes.length !== 2) return route.continue();
      } else if (pathname === "/rest/v1/rpc/list_workspace_guests" && writes.length) {
        if (++refreshed !== 1 || stallWrite) return route.continue();
      } else {
        if (/campaign|rsvp_link/.test(pathname)) {
          unexpected++;
          return route.abort();
        }
        return route.continue();
      }
      const result = await route.fetch({ maxRedirects: 0 });
      blocked = result.ok();
      await release.promise;
      await route.fulfill({ response: result }).catch(() => {});
    });
    const button = (root, name) => root.getByRole("button", { name, exact: true });
    await page.goto(app + "/login");
    await page.locator("input[type=email]").fill(owner.email);
    await page.locator("input[type=password]").fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/guests");
    await button(page, "ייבוא אנשי קשר מהטלפון").tap();
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    const prepare = button(dialog, "הכנת הודעה לקבוצות שנשמרו");
    const close = button(dialog, "סגור והשלך טיוטה");
    const readGuests = () => owner.rpc("list_workspace_guests", { _event_id: event_id });
    stage = "review file before submitting";
    const people = Array.from({ length: stallWrite ? 203 : 3 }, (_, index) => ({
      name: "כרטיס " + index,
      phone: "050" + (1740000 + index),
    }));
    await dialog.locator("input[type=file]").setInputFiles({
      name: "phonebook.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("שם,טלפון נייד\n" + people.map((p) => p.name + "," + p.phone).join("\n")),
    });
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).tap();
    await dialog.getByLabel("החלטה עבור כרטיס 0", { exact: true }).selectOption("decline");
    const total = people.length - 1;
    await button(dialog, "סימון להזמנה (" + total + ")").tap();
    assert.equal(writes.length, 0);
    await button(dialog, "שמור " + total + " מוזמנים שנבחרו").tap();
    stage = "local server completed, response still pending";
    const until = Date.now() + 7000;
    while (!blocked && Date.now() < until) await page.waitForTimeout(30);
    assert.ok(blocked);
    assert.ok(await close.isDisabled());
    assert.equal((await readGuests()).length, stallWrite ? 200 : total);
    await page.clock.fastForward(20_000);
    stage = "recover by explicit action";
    if (stallWrite) {
      await dialog
        .getByRole("alert")
        .filter({ hasText: "שמירת 100 קבוצות אומתה" })
        .waitFor({ timeout: 3500 });
      assert.deepEqual(
        writes.map((items) => items.length),
        [100, 100],
      );
      assert.equal(await prepare.count(), 0);
      await button(dialog, "שמור 102 מוזמנים שנבחרו").tap();
      await dialog.getByText(/אומתה שמירה קודמת/).waitFor();
      assert.deepEqual(
        writes.map((items) => items.length),
        [100, 100, 100, 2],
      );
      assert.deepEqual(writes[1], writes[2]);
      assert.equal(new Set(writes.flat().map((row) => row._request_id)).size, total);
    } else {
      const retry = button(dialog, "רענון רשימת המוזמנים");
      await retry.waitFor({ timeout: 3500 });
      assert.equal(await prepare.count(), 0);
      assert.equal(writes.length, 1);
      await retry.tap();
      await retry.waitFor({ state: "hidden" });
      assert.equal(writes.length, 1);
    }
    stage = "only selected contacts appear, once each";
    await prepare.waitFor();
    assert.ok(await close.isEnabled());
    await dialog.getByText(total + " הקבוצות שנשמרו בייבוא הזה", { exact: false }).waitFor();
    const rows = await readGuests();
    assert.deepEqual(
      rows.map((r) => r.full_name).sort(),
      people
        .slice(1)
        .map((p) => p.name)
        .sort(),
    );
    assert.equal(new Set(rows.map((r) => r.phone)).size, total);
    assert.equal(unexpected, 0);
  } finally {
    release.resolve();
    await page.context().close();
  }
}

const failures = [];
try {
  for (const stalled of [true, false]) {
    const scenario = stalled ? "second batch" : "list after commit";
    try {
      await exercise(stalled);
      console.log("PASS mobile contact import after delayed " + scenario);
    } catch (error) {
      const line = error.stack?.match(/local-contact-timeout\.mjs:\d+/)?.[0];
      failures.push(scenario + " at " + stage + " (" + error.name + ", " + line + ")");
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
if (failures.length) throw Error(failures.join(", "));
