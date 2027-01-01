// node tests/local-rsvp-dietary.mjs <local QA directory> <Playwright root> --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (page, name) => page.getByRole("button", { name, exact: true });
const foreground = (page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const restore = (page) =>
  page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
  );
const setMode = "set_workspace_rsvp_settings";
const getMode = "get_workspace_rsvp_settings";
let stage;

async function exercise(scenario) {
  stage = "isolated group with an existing dietary note";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת אופק",
    _group_size: 3,
  });
  const guest = { _guest_id: id };
  const mode = (_rsvp_collect_dietary) => owner.rpc(setMode, { ...event, _rsvp_collect_dietary });
  const read = async () => (await owner.rpc("list_workspace_rsvps", event))[0];
  await mode(true);
  const edit = (_note) =>
    owner.rpc("set_guest_rsvp_state", {
      ...guest,
      _status: "confirmed",
      _note,
      _dietary_notes: "מנה צמחונית",
    });
  await edit("נגיע יחד");
  const [{ token }] = await owner.rpc("issue_guest_rsvp_link", guest);
  const host = scenario.startsWith("host");
  const mobile = ["hostSlow", "hostReadFailure", "conflict", "unknown", "revoked"].includes(
    scenario,
  );
  const unknown = ["unknown", "verified"].includes(scenario);
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const release = Promise.withResolvers();
  let writes = 0,
    checks = 0,
    held = false;
  try {
    await page.clock.install();
    page.setDefaultTimeout(5500);
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.route("**/*", async (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
      if (request.method() !== "POST") return route.continue();
      if (writes && pathname.endsWith("/" + (host ? getMode : "get_public_rsvp"))) {
        checks++;
        if (checks === 1 && (unknown || scenario === "hostReadFailure"))
          return route.fulfill({ status: 503, json: { message: "QA_READ_FAILED" } });
      }
      if (!pathname.endsWith("/" + (host ? setMode : "submit_public_rsvp_if_current")))
        return route.continue();
      if (++writes > 1) return route.abort();
      if (!host && !unknown) return route.continue();
      const response = await route.fetch({ maxRedirects: 0 });
      held = response.ok();
      if (unknown) return route.fulfill({ status: 502, json: { message: "QA_UNCERTAIN" } });
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    if (host) {
      stage = "open organizer preferences";
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(owner.email);
      await page.locator('input[type="password"]').fill(owner.password);
      await button(page, "התחבר").click();
      await page.waitForURL(app + "/dashboard");
      await page.goto(app + "/rsvp");
      const checkbox = page.getByRole("checkbox", { name: "אפשר לאורחים לציין הערות תזונתיות" });
      await checkbox.and(page.locator(":checked")).waitFor();
      const success = page.getByText("ההגדרות נשמרו", { exact: true });
      await checkbox.click();
      const until = Date.now() + 5000;
      while (!held && Date.now() < until) await page.waitForTimeout(30);
      assert.ok(held);
      assert.equal((await owner.rpc(getMode, event))[0].rsvp_collect_dietary, false);
      if (scenario === "hostSlow") {
        stage = "recover an unacknowledged change by reading once";
        await page.clock.fastForward(20000);
      } else {
        if (scenario === "hostRepeat") {
          stage = "single request while busy";
          await checkbox.evaluate((el) => el.click());
          assert.ok(await checkbox.isDisabled());
        }
        if (scenario === "hostReverted") await mode(true);
        release.resolve();
      }
      if (scenario === "hostReadFailure") {
        stage = "unverified setting hides stale checkbox but keeps groups";
        const retry = button(page, "בדיקת ההגדרה");
        await retry.waitFor();
        assert.equal(await checkbox.count(), 0);
        assert.ok(await button(page, "עריכה").isVisible());
        assert.equal(await success.count(), 0);
        await retry.click();
      }
      if (scenario === "hostReverted") {
        stage = "no stale success after a later edit";
        await page
          .getByText(/ההגדרה השתנתה/)
          .first()
          .waitFor();
        assert.equal(await success.count(), 0);
        assert.ok(await checkbox.isChecked());
      } else {
        await checkbox.and(page.locator(":enabled:not(:checked)")).waitFor();
        if (scenario === "hostRepeat") await success.first().waitFor();
      }
      assert.equal(checks, scenario === "hostReadFailure" ? 2 : 1);
    } else {
      stage = "public form before settings change";
      await page.goto(app + "/rsvp/" + token);
      const diet = page.getByLabel("הערות תזונתיות");
      const note = page.getByLabel("הערה למארחים");
      const conflict = page.getByRole("alert").filter({ hasText: "התשובה השתנתה" });
      const verify = button(page, "בדיקת השמירה");
      await diet.waitFor();
      assert.equal(await diet.inputValue(), "מנה צמחונית");
      await note.fill("נגיע מאוחר");
      if (scenario === "disabled") await mode(false);
      else if (!unknown) await edit("עריכה נוספת");
      await button(page, "שמירת אישור הגעה").click();
      if (unknown) await verify.waitFor();
      else await conflict.waitFor();
      if (scenario === "revoked") {
        stage = "revocation while a conflict is displayed";
        await owner.rpc("revoke_guest_rsvp_link", guest);
        await restore(page);
        await page.getByRole("heading", { name: "הקישור אינו זמין או שפג תוקפו" }).waitFor();
        assert.equal(await note.count(), 0);
        assert.equal(await diet.count(), 0);
      } else if (scenario === "verified") {
        stage = "read-only verification on foreground, using the original baseline";
        await restore(page);
        await page.getByText(/^נשמר:/).waitFor();
        assert.equal(await verify.count(), 0);
        assert.equal(await note.inputValue(), "נגיע מאוחר");
      } else {
        stage = "disabled collection must hide the field and preserve the general draft";
        if (scenario !== "disabled") {
          await mode(false);
          await foreground(page);
        }
        await diet.waitFor({ state: "detached" });
        await conflict.waitFor();
        assert.equal(await verify.count(), 0);
        assert.equal(await note.inputValue(), "נגיע מאוחר");
        assert.ok(await note.isDisabled());
        await button(page, "טעינת התשובה העדכנית").click();
        await conflict.waitFor({ state: "hidden" });
        assert.equal(await diet.count(), 0);
        assert.equal(await note.inputValue(), (await read()).note);
      }
    }
    assert.equal(writes, 1);
    assert.equal((await read()).dietary_notes, "מנה צמחונית");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally {
    release.resolve();
    await page.close();
  }
}
const failures = [];
try {
  for (const scenario of [
    "hostSlow",
    "hostRepeat",
    "hostReadFailure",
    "hostReverted",
    "conflict",
    "disabled",
    "unknown",
    "verified",
    "revoked",
  ]) {
    try {
      await exercise(scenario);
      console.log("PASS dietary setting", scenario);
    } catch (error) {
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
if (failures.length) throw Error("Dietary settings: " + failures.join(", "));
