// node tests/local-rsvp-expired.mjs <isolated QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Isolated local sync QA required");
const { app, API_URL, account, service, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const read = API_URL + "/rest/v1/rpc/get_public_rsvp";
const write = API_URL + "/rest/v1/rpc/submit_public_rsvp_if_current";
let stage = "setup";

async function exercise(mobile) {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  await owner.rpc("set_workspace_rsvp_settings", { ...event, _rsvp_collect_dietary: true });
  const [guest] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת הדר",
    _group_size: 4,
  });
  const _guest_id = guest.id;
  const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id });
  const checkReply = async () => (await owner.rpc("list_workspace_rsvps", event))[0];
  async function expire(expired) {
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString();
    checked(
      await service
        .from("subscriptions")
        .update({
          trial_started_at: day(-10),
          trial_expires_at: day(expired ? -1 : 11),
        })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "local subscription",
    );
  }

  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const retry = button("בדיקת אפשרות העדכון");
  const save = button("שמירת אישור הגעה");
  const note = page.getByLabel("הערה למארחים");
  const diet = page.getByLabel("הערות תזונתיות");
  const count = page.getByRole("spinbutton");
  const saved = page.getByText(/^נשמר:/);
  let posts = 0,
    reads = 0,
    interrupt = false;
  await page.routeWebSocket(/.*/, (ws) => ws.close());
  await page.route("**/*", (route) => {
    const request = route.request();
    const url = request.url();
    if (new URL(url).origin === app) return route.continue();
    if (url !== read && url !== write) return route.abort();
    if (request.method() === "POST") {
      if (url === write) posts++;
      if (url === read) {
        reads++;
        if (interrupt) return route.fulfill({ status: 400, json: { message: "QA_UNAVAILABLE" } });
      }
    }
    return route.continue();
  });
  async function rejectWrite() {
    await expire(true);
    const result = page.waitForResponse(
      (r) => r.url() === write && r.request().method() === "POST",
    );
    await save.click();
    assert.equal((await (await result).json()).message, "RSVP_SUBSCRIPTION_EXPIRED");
    await retry.waitFor({ timeout: 2500 });
    assert.equal(await saved.count(), 0);
    assert.ok(await save.isDisabled());
    assert.ok(await note.isDisabled());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  try {
    stage = "expired while editing";
    await page.goto(app + "/rsvp/" + token);
    await button("חלקית").click();
    await count.fill("2");
    await note.fill("נגיע יחד");
    await diet.fill("טבעוני");
    await rejectWrite();
    assert.equal((await checkReply()).confirmed_count, null);
    await page.getByText(/השינויים לא נשמרו/).waitFor();
    assert.equal(await count.inputValue(), "2");
    assert.equal(await diet.inputValue(), "טבעוני");
    assert.equal(posts, 1);

    stage = "failed recheck preserves draft and cannot trigger a second submission";
    interrupt = true;
    const before = reads;
    await retry.evaluate((el) => {
      el.click();
      el.click();
    });
    await page.getByText(/לא הצלחנו לבדוק אם אפשר לעדכן/).waitFor();
    assert.equal(reads, before + 1);
    assert.equal(await note.inputValue(), "נגיע יחד");
    assert.ok(await save.isDisabled());
    interrupt = false;

    stage = "renewed invitation requires a new explicit save";
    await expire(false);
    await retry.click();
    await save.and(page.locator(":enabled")).waitFor();
    assert.equal(await note.inputValue(), "נגיע יחד");
    assert.equal(await count.inputValue(), "2");
    assert.equal(await diet.inputValue(), "טבעוני");
    assert.equal(await saved.count(), 0);
    assert.equal(posts, 1);
    assert.equal((await checkReply()).confirmed_count, null);
    await save.click();
    await saved.waitFor();
    assert.equal((await checkReply()).confirmed_count, 2);
    assert.equal(posts, 2);
    console.log(
      "PASS",
      mobile ? "mobile" : "desktop",
      "expiry during save, failed read, retained draft and explicit resubmit",
    );

    stage = "a changed reply after renewal cannot be silently replaced";
    await count.fill("3");
    await note.fill("נתראה בחתונה");
    await rejectWrite();
    await expire(false);
    await owner.rpc("set_guest_rsvp_state", {
      _guest_id,
      _status: "partially_confirmed",
      _confirmed_count: 1,
      _note: "נמסר למארחים",
    });
    await retry.click();
    const reload = button("טעינת התשובה העדכנית");
    await reload.waitFor();
    assert.equal(await count.inputValue(), "3");
    assert.equal(await note.inputValue(), "נתראה בחתונה");
    assert.ok(await save.isDisabled());
    assert.equal(await saved.count(), 0);
    await reload.click();
    // The button is renamed during loading. The draft stays locked until the read completes.
    await note.and(page.locator(":enabled")).waitFor();
    assert.equal(await note.inputValue(), "נמסר למארחים");
    assert.equal(await count.inputValue(), "1");
    assert.equal(posts, 3);
    assert.equal((await checkReply()).confirmed_count, 1);

    stage = "initial read-only form, revocation during renewal";
    await expire(true);
    await page.reload();
    await retry.waitFor();
    assert.equal(await page.getByText(/השינויים לא נשמרו/).count(), 0);
    assert.ok(await save.isDisabled());
    assert.ok(await owner.rpc("revoke_guest_rsvp_link", { _guest_id }));
    await retry.click();
    await page.getByRole("heading", { name: "הקישור אינו זמין או שפג תוקפו" }).waitFor();
    assert.equal(await note.count(), 0);
    assert.equal(await page.getByText(guest.full_name, { exact: true }).count(), 0);
    assert.equal(posts, 3);
    console.log(
      "PASS",
      mobile ? "mobile" : "desktop",
      "conflict after renewal, explicit reload, read-only revocation",
    );

    stage = "return from another tab with an unsubmitted answer";
    await expire(false);
    const [replacement] = await owner.rpc("issue_guest_rsvp_link", { _guest_id });
    await page.goto(app + "/rsvp/" + replacement.token);
    await note.fill("טיוטה מהטלפון");
    await count.fill("3");
    await expire(true);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await retry.waitFor({ timeout: 3000 });
    assert.ok(await note.isDisabled());
    assert.equal(await note.inputValue(), "טיוטה מהטלפון");
    assert.equal(await count.inputValue(), "3");
    await expire(false);
    await retry.click();
    await note.and(page.locator(":enabled")).waitFor();
    assert.equal(await note.inputValue(), "טיוטה מהטלפון");
    assert.equal(await count.inputValue(), "3");
    assert.equal(posts, 3);
    stage = "a revoked link cannot remain visible on back/forward restore";
    await owner.rpc("revoke_guest_rsvp_link", { _guest_id });
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
    );
    await page.getByRole("heading", { name: "הקישור אינו זמין או שפג תוקפו" }).waitFor();
    assert.equal(await note.count(), 0);
    assert.equal(posts, 3);
    assert.equal((await checkReply()).confirmed_count, 1);
    console.log(
      "PASS",
      mobile ? "mobile" : "desktop",
      "foreground recheck, draft resumption and revocation on restored page",
    );
  } finally {
    await context.close();
  }
}
try {
  for (const mobile of [true, false]) await exercise(mobile);
} catch (error) {
  const line = error.stack?.match(/local-rsvp-expired\.mjs:(\d+)/)?.[1];
  throw Error("RSVP expiry failed at " + stage + " (" + error.name + ", line " + line + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
