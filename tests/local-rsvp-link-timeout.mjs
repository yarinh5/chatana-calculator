// node tests/local-rsvp-link-timeout.mjs <local QA directory> <Playwright root> --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const list = "list_workspace_rsvps_with_link_id";
const change = "change_guest_rsvp_link_if_current";
let stage;

async function exercise(scenario) {
  stage = "owner and invitation groups";
  const overlap = scenario === "overlap";
  const campaign = scenario === "campaign" || scenario === "dialogWithDraft" || overlap;
  const revoke = scenario === "revoke";
  const mobile = campaign || revoke;
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const args = { _event_id: event_id };
  const name = "משפחת ברק";
  const other = "משפחת גולן";
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...args,
    _full_name: name,
    _phone: "0500001273",
  });
  if (campaign) {
    await owner.rpc("create_workspace_guest", {
      ...args,
      _full_name: other,
      _phone: "0500001274",
    });
  }
  const read = async () => (await owner.rpc(list, args)).find((row) => row.guest_id === id);
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const release = Promise.withResolvers();
  const settings = Promise.withResolvers();
  let intercept = false;
  let committed = false;
  let writes = 0;
  let reads = 0;
  try {
    await page.clock.install();
    page.setDefaultTimeout(7000);
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.route("**/*", async (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
      if (!intercept || request.method() !== "POST") return route.continue();
      if (pathname.endsWith("/" + list)) {
        if (++reads === 1 && revoke) {
          return route.fulfill({ status: 503, json: { message: "QA_LIST_UNAVAILABLE" } });
        }
      }
      if (!pathname.endsWith("/" + change)) return route.continue();
      if (++writes > 1) return route.abort();
      // The DB has finished but the browser never receives the acknowledgement.
      const response = await route.fetch({ maxRedirects: 0 });
      committed = response.ok();
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    stage = "open organizer screen";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/rsvp");

    const dialog = page.getByRole("dialog");
    const choices = page.locator("details").filter({ hasText: "בדיקת קישור אמיתי לקבוצה" });
    const previews = page
      .locator("details")
      .filter({ hasText: "הודעות עם קישורים אמיתיים שהופקו" });
    const group = (label) => choices.getByRole("group").filter({ hasText: label });
    const message = (label) =>
      previews.locator("article").filter({ hasText: label }).locator("pre");
    const visibleLink = campaign ? message(name) : dialog.locator("input[readonly]");
    const create = button(dialog, "יצירת קישור אישי");
    const replace =
      scenario === "campaign" ? button(group(name), "הפקת קישור חדש") : button(dialog, "קישור חדש");
    const cancel = button(dialog, "ביטול קישור");
    const enabled = (control) => control.and(page.locator(":enabled")).waitFor();
    stage = "prepare active links";
    if (campaign) {
      await button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
      await page
        .getByRole("textbox", { name: "נוסח ההודעה", exact: true })
        .fill("נשמח לראותכם $קישור");
      await choices.locator("summary").click();
      await previews.locator("summary").click();
      for (const label of overlap ? [other] : [name, other]) {
        await button(group(label), "הפקת קישור אישי").click();
        await message(label).waitFor();
      }
    } else {
      await button(page, "קישור").click();
      await enabled(create);
      if (scenario !== "issue") {
        await create.click();
        await visibleLink.waitFor();
      }
    }
    const unaffected = campaign ? await message(other).innerText() : null;
    if (overlap) {
      stage = "hold settings after the first link reached the list";
      const source = API_URL + "/rest/v1/rpc/get_workspace_rsvp_settings";
      await page.route(source, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const response = await route.fetch({ maxRedirects: 0 });
        await settings.promise;
        await route.fulfill({ response }).catch(() => {});
      });
      const refreshing = page.waitForRequest((r) => r.method() === "POST" && r.url() === source);
      await button(group(name), "הפקת קישור אישי").click();
      await refreshing;
      await page.getByPlaceholder("חיפוש לפי שם, טלפון או אימייל").fill(name);
      await button(page, "קישור").click();
      await enabled(replace);
      assert.equal(await choices.locator("button").filter({ hasText: "מפיקים קישור" }).count(), 1);
    }
    const previous = await read();
    assert.equal(previous.link_active, scenario !== "issue");
    if (scenario === "dialogWithDraft") {
      stage = "a change from the separate dialog keeps the other invitation ready";
      await page.getByPlaceholder("חיפוש לפי שם, טלפון או אימייל").fill(name);
      await button(page, "קישור").click();
      page.once("dialog", (prompt) => prompt.accept());
      await button(dialog, "קישור חדש").click();
      await dialog.locator("input[readonly]").waitFor();
      assert.notEqual((await read()).active_link_id, previous.active_link_id);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await visibleLink.count(), 0);
      assert.equal(await message(other).count(), 1);
      assert.ok((await message(other).innerText()) === unaffected);
      return;
    }
    stage = "commit the requested change";
    if (previous.link_active) page.once("dialog", (prompt) => prompt.accept());
    intercept = true;
    await (revoke ? cancel : previous.link_active ? replace : create).click();
    const until = Date.now() + 6000;
    while (!committed && Date.now() < until) await page.waitForTimeout(35);
    assert.ok(committed);
    const current = await read();
    assert.notEqual(current.active_link_id, previous.active_link_id);
    assert.equal(current.link_active, !revoke);
    assert.equal(current.status, "not_sent");
    assert.equal(current.last_contact_at, null);
    assert.equal(current.last_reminder_at, null);
    stage = "no obsolete link visible during replacement";
    if (overlap) {
      stage = "late campaign result cannot restore the link the dialog just replaced";
      settings.resolve();
      await choices
        .locator("button")
        .filter({ hasText: "מפיקים קישור" })
        .waitFor({ state: "detached" });
    }
    assert.equal(await visibleLink.count(), 0);
    if (campaign) assert.ok((await message(other).innerText()) === unaffected);
    stage = "release the editor and recheck state without reissuing";
    await page.clock.fastForward(20_000);
    if (revoke) {
      await button(dialog, "רענון הרשימה").waitFor();
      assert.equal(await visibleLink.count(), 0);
      assert.ok(await cancel.isDisabled());
      await button(dialog, "רענון הרשימה").click();
    }
    await enabled(revoke ? create : replace);
    assert.equal(reads, revoke ? 2 : 1);
    assert.equal(writes, 1);
    assert.equal(await visibleLink.count(), 0);
    if (campaign) assert.ok((await message(other).innerText()) === unaffected);
    if (!campaign || overlap) {
      await dialog.getByText(/לא הצלחנו לאמת/).waitFor();
      assert.equal(await button(dialog, "העתק קישור").count(), 0);
      assert.equal(await button(dialog, "פתיחת WhatsApp").count(), 0);
      assert.equal(await page.getByText("הקישור בוטל", { exact: true }).count(), 0);
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
    }
    assert.equal((await read()).active_link_id, current.active_link_id);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally {
    settings.resolve();
    release.resolve();
    await page.close();
  }
}

const failures = [];
try {
  for (const scenario of ["dialogWithDraft", "campaign", "issue", "replace", "revoke", "overlap"]) {
    try {
      await exercise(scenario);
      console.log("PASS local RSVP link timeout", scenario);
    } catch (error) {
      // Keep links, credentials and browser messages out of reports.
      failures.push(scenario + " at " + stage + " (" + error.name + ")");
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
if (failures.length) throw Error("Local RSVP link check failed: " + failures.join(", "));
