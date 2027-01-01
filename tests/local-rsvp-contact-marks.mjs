// node tests/local-rsvp-contact-marks.mjs <QA directory> <Playwright root> --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, cleanupAccounts, service, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const list = "list_workspace_rsvps_with_link_id";
const mark = "mark_guest_rsvp_contact";
let stage;

async function exercise(scenario) {
  stage = "setup";
  const mobile = ["overlap", "outage", "denied"].includes(scenario);
  const reminder = mobile;
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const actor = scenario === "workspace" ? await account() : owner;
  let ownEvent;
  if (actor !== owner) {
    const [own] = await actor.rpc("list_my_workspace_access");
    ownEvent = own.event_id;
    await actor.rpc("create_workspace_guest", { _event_id: ownEvent, _full_name: "משפחת כץ" });
    const [invite] = await owner.rpc("create_event_invitation", {
      ...event,
      _email: actor.email,
      _role: "guest_manager",
    });
    await actor.rpc("accept_event_invitation", { _token: invite.token });
  }
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: "משפחת הדס",
    _group_size: 4,
  });
  if (reminder) {
    await owner.rpc("set_guest_rsvp_state", {
      _guest_id: id,
      _status: "partially_confirmed",
      _confirmed_count: 2,
      _note: "אחרי החופה",
    });
  }
  if (scenario === "overlap") {
    await owner.rpc("create_workspace_guest", { ...event, _full_name: "משפחת רוזן" });
  }
  if (scenario === "offline") {
    await owner.rpc(mark, { _guest_id: id, _contact_type: "contact" });
  }
  const audit = async () =>
    checked(
      await service
        .from("guest_rsvp_events")
        .select("action")
        .eq("guest_id", id)
        .in("action", ["contact_marked", "reminder_marked"]),
      "mark audit",
    ).map((entry) => entry.action);
  const read = async () => (await owner.rpc(list, event)).find((row) => row.guest_id === id);
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const release = Promise.withResolvers();
  let held = false;
  const writes = [];
  let reads = 0;
  try {
    await page.clock.install();
    page.setDefaultTimeout(6500);
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.route("**/*", async (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
      if (request.method() !== "POST") return route.continue();
      if (writes.length && pathname.endsWith("/" + list)) {
        if (++reads === 1 && scenario === "outage")
          return route.fulfill({ status: 503, json: { message: "QA_UNAVAILABLE" } });
      }
      if (!pathname.endsWith("/" + mark)) return route.continue();
      writes.push(request.postDataJSON()._contact_type);
      if (scenario === "denied")
        return route.fulfill({ status: 403, json: { message: "ACCESS_DENIED" } });
      if (scenario === "offline") return route.abort();
      const response = await route.fetch({ maxRedirects: 0 });
      held = response.ok();
      await release.promise;
      if (scenario === "outage")
        return route.fulfill({ status: 502, json: { message: "QA_GATEWAY_ERROR" } });
      await route.fulfill({ response }).catch(() => {});
    });
    stage = "open list";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(actor.email);
    await page.locator('input[type="password"]').fill(actor.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/rsvp");
    const workspace = page.getByRole("combobox", { name: "בחירת Workspace" });
    if (ownEvent) {
      await workspace.selectOption(event_id);
      await page.getByText("משפחת הדס", { exact: true }).and(page.locator(":visible")).waitFor();
    }
    const search = page.getByPlaceholder("חיפוש לפי שם, טלפון או אימייל");
    if (scenario === "overlap") await search.fill("הדס");
    const contact = button(page, "סימון יצירת קשר");
    const remind = button(page, "סימון תזכורת");
    const action = reminder ? remind : contact;
    const enabled = (control) => control.and(page.locator(":enabled")).waitFor();
    const success = page.locator('[data-sonner-toast][data-type="success"]');
    await enabled(action);
    await page.getByText(/הסימון מעדכן את הרשימה בלבד/).waitFor();
    stage = "mark on the real organizer page";
    const previous = await read();
    await action.click();
    if (scenario === "offline") {
      stage = "an earlier contact is not evidence of this write";
      await page
        .getByText(/לא ניתן לאמת את הסימון/)
        .first()
        .waitFor();
      await enabled(action);
      assert.equal(writes.length, 1);
      assert.equal(reads, 1);
      assert.equal((await read()).last_contact_at, previous.last_contact_at);
      assert.deepEqual(await audit(), ["contact_marked"]);
      assert.equal(await success.count(), 0);
      return;
    }
    if (scenario === "denied") {
      await page.locator('[data-sonner-toast][data-type="error"]').first().waitFor();
      await enabled(action);
      assert.deepEqual(await audit(), []);
      assert.equal((await read()).last_contact_at, null);
      assert.equal(await success.count(), 0);
      return;
    }
    const until = Date.now() + 5000;
    while (!held && Date.now() < until) await page.waitForTimeout(30);
    assert.ok(held);
    assert.ok(await action.isDisabled());
    if (ownEvent) {
      stage = "late acknowledgement stays with the original workspace";
      await workspace.selectOption(ownEvent);
      await page.getByText("משפחת כץ", { exact: true }).and(page.locator(":visible")).waitFor();
      await enabled(contact);
      const done = page.waitForResponse(
        (r) => r.url().endsWith("/" + mark) && r.request().method() === "POST",
      );
      release.resolve();
      await (await done).finished();
      await button(page, "רענון").click();
      await page.getByText("משפחת כץ", { exact: true }).and(page.locator(":visible")).waitFor();
      assert.deepEqual(await audit(), ["contact_marked"]);
      assert.deepEqual(writes, ["contact"]);
      assert.equal((await actor.rpc(list, { _event_id: ownEvent }))[0].last_contact_at, null);
      assert.equal(
        await page
          .locator("[data-sonner-toast]")
          .filter({ hasText: /הסימון|מועד יצירת הקשר/ })
          .count(),
        0,
      );
      return;
    }
    if (scenario === "overlap") {
      stage = "a reminder already records contact for this group";
      await remind.evaluate((el) => el.click());
      await contact.evaluate((el) => el.click());
      assert.deepEqual(writes, ["reminder"]);
      assert.ok(await contact.isDisabled());
      stage = "another group remains available while the reminder is pending";
      await search.fill("רוזן");
      await enabled(contact);
      assert.ok(await remind.isEnabled());
      await search.fill("הדס");
      assert.ok(await contact.isDisabled());
    }
    if (scenario === "reverted") {
      stage = "a different organizer resets the status before the response reaches the browser";
      await owner.rpc("set_guest_rsvp_state", { _guest_id: id, _status: "not_sent" });
    }
    stage = "release or expire acknowledgement";
    if (scenario === "timeout") await page.clock.fastForward(20000);
    else release.resolve();
    if (scenario === "outage") {
      stage = "unavailable read after lost acknowledgement must not allow a second write";
      const retry = button(page, "רענון אישורי ההגעה");
      await retry.waitFor();
      assert.ok((await contact.isDisabled()) && (await remind.isDisabled()));
      assert.equal(await success.count(), 0);
      await retry.click();
    }
    stage = "reconcile current list and audit";
    await enabled(action);
    assert.deepEqual(writes, [reminder ? "reminder" : "contact"]);
    assert.equal(reads, scenario === "outage" ? 2 : 1);
    assert.deepEqual(await audit(), [reminder ? "reminder_marked" : "contact_marked"]);
    const latest = await read();
    if (scenario === "acknowledged" || scenario === "overlap") {
      await success
        .filter({ hasText: reminder ? "מועד התזכורת נשמר" : "מועד יצירת הקשר נשמר" })
        .first()
        .waitFor();
    }
    if (scenario === "timeout") {
      await page
        .getByText(/ברשימה מופיע מועד יצירת קשר מעודכן/)
        .first()
        .waitFor();
      assert.equal(await success.count(), 0);
    }
    if (scenario === "reverted") {
      assert.equal(latest.status, "not_sent");
      assert.equal(latest.last_contact_at, null);
      assert.equal(await success.count(), 0);
      await page
        .getByText(/הסימון השתנה/)
        .first()
        .waitFor();
    } else if (reminder) {
      assert.equal(latest.status, "partially_confirmed");
      assert.equal(latest.confirmed_count, 2);
      assert.equal(latest.note, "אחרי החופה");
      assert.ok(latest.last_reminder_at);
      assert.equal(latest.last_contact_at, latest.last_reminder_at);
      await page
        .getByText(/^תזכורת: .*\d/)
        .and(page.locator(":visible"))
        .first()
        .waitFor();
    } else {
      assert.equal(latest.status, "awaiting_response");
      assert.ok(latest.last_contact_at);
      assert.equal(latest.last_reminder_at, null);
      await page
        .getByText("ממתינים לתשובה", { exact: true })
        .and(page.locator(":visible"))
        .first()
        .waitFor();
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally {
    release.resolve();
    await page.close();
  }
}
const failures = [];
try {
  for (const scenario of [
    "overlap",
    "timeout",
    "outage",
    "reverted",
    "denied",
    "acknowledged",
    "offline",
    "workspace",
  ]) {
    try {
      await exercise(scenario);
      console.log("PASS RSVP manual contact", scenario);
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
if (failures.length) throw Error("Local RSVP marking failed: " + failures.join(", "));
