// node tests/local-rsvp-conflicts.mjs <local QA directory> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, app, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const anonymous = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage;

async function exercise(mobile, host) {
  stage = "setup";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const name = "משפחת תמר";
  await owner.rpc("set_workspace_rsvp_settings", { ...event, _rsvp_collect_dietary: true });
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: name,
    _group_size: 4,
  });
  const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: id });
  const read = async () => {
    const [row] = await owner.rpc("list_workspace_rsvps", event);
    return [row.status, row.confirmed_count, row.note, row.dietary_notes];
  };
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    await context.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|45321)\/)/, (ws) =>
      ws.close(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    stage = "open unanswered invitation";
    const form = host ? page.getByRole("dialog", { name: "עריכת RSVP · " + name }) : page;
    if (host) {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(owner.email);
      await page.locator('input[type="password"]').fill(owner.password);
      await button(page, "התחבר").click();
      await page.waitForURL(app + "/dashboard");
      await page.goto(app + "/rsvp");
      await button(page, "עריכה").click();
      await form.getByRole("combobox").selectOption("partially_confirmed");
    } else {
      await page.goto(app + "/rsvp/" + token);
      await button(page, "חלקית").click();
    }
    const count = form.getByRole("spinbutton");
    const note = form.getByRole("textbox", { name: host ? "הערה" : "הערה למארחים", exact: true });
    const dietary = form.getByRole("textbox", { name: "הערות תזונתיות", exact: true });
    const save = button(form, host ? "שמירה" : "שמירת אישור הגעה");
    const alert = form.getByRole("alert").filter({ hasText: "התשובה השתנתה" });
    const saved = page.getByText(/^נשמר:/);
    const success = () => (host ? form.waitFor({ state: "hidden" }) : saved.waitFor());
    const fields = async () => [
      await count.inputValue(),
      await note.inputValue(),
      await dietary.inputValue(),
    ];
    await count.fill("1");
    await note.fill("טיוטה פתוחה");
    await dietary.fill("צמחוני");

    stage = "independent writer saves first";
    const reply = { _confirmed_count: 2, _note: "תשובה חדשה", _dietary_notes: "טבעוני" };
    if (host) {
      checked(
        await anonymous.rpc("submit_public_rsvp", { _token: token, ...reply }),
        "guest reply",
      );
    } else {
      await owner.rpc("set_guest_rsvp_state", {
        _guest_id: id,
        _status: "partially_confirmed",
        ...reply,
      });
    }
    const latest = ["partially_confirmed", 2, "תשובה חדשה", "טבעוני"];
    assert.deepEqual(await read(), latest);
    stage = "stale form must not replace the newer reply";
    await save.click();
    await Promise.race([alert.waitFor(), success()]);
    const actual = await read();
    if (actual[1] === 1) stage = "stale save overwrote 2 confirmed guests with 1";
    assert.deepEqual(actual, latest);
    stage = "draft retained until explicit reload";
    assert.ok(await alert.isVisible());
    assert.equal(await saved.count(), 0);
    assert.ok(await save.isDisabled());
    assert.deepEqual(await fields(), ["1", "טיוטה פתוחה", "צמחוני"]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    if (mobile) {
      stage = "failed reload must keep draft and conflict";
      const path = (url) =>
        url.origin === API_URL &&
        url.pathname ===
          "/rest/v1/rpc/" + (host ? "list_workspace_rsvps_with_link_id" : "get_public_rsvp");
      const reject = (route) =>
        route.request().method() === "POST"
          ? route.fulfill({ status: 503, json: { message: "QA_READ_FAILED" } })
          : route.continue();
      await page.route(path, reject);
      const blocked = page.waitForResponse((r) => path(new URL(r.url())) && r.status() === 503);
      await Promise.all([blocked, button(form, "טעינת התשובה העדכנית").click()]);
      stage = "reload received 503, waiting for retry action";
      await alert.getByText(/הטעינה נכשלה/).waitFor({ timeout: 18000 });
      await page.unroute(path, reject);
      assert.deepEqual(await fields(), ["1", "טיוטה פתוחה", "צמחוני"]);
      assert.ok(await save.isDisabled());
    }

    stage = "reload latest reply";
    await button(form, "טעינת התשובה העדכנית").click();
    await alert.waitFor({ state: "hidden" });
    assert.deepEqual(await fields(), ["2", "תשובה חדשה", "טבעוני"]);
    assert.deepEqual(await read(), latest);
    stage = "fresh edit can save";
    await count.fill("3");
    await note.fill("אחרי בדיקה");
    await save.click();
    await success();
    assert.deepEqual(await read(), ["partially_confirmed", 3, "אחרי בדיקה", "טבעוני"]);
  } finally {
    await context.close();
  }
}

const failures = [];
try {
  for (const mobile of [false, true]) {
    for (const host of [true, false]) {
      const scenario = (mobile ? "mobile" : "desktop") + (host ? " host" : " public");
      try {
        await exercise(mobile, host);
        console.log("PASS RSVP conflict, reload and resubmit", scenario);
      } catch (error) {
        // Never include a browser error message or personal URL.
        failures.push(scenario + " at " + stage + " (" + error.name + ")");
      }
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
if (failures.length) throw Error("Local RSVP conflicts failed: " + failures.join(", "));
