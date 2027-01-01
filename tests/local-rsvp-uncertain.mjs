// node tests/local-rsvp-uncertain.mjs <local QA directory> [Playwright root] [--realtime] [--webkit]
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
  const name = "משפחת לוי";
  await owner.rpc("set_workspace_rsvp_settings", { ...event, _rsvp_collect_dietary: true });
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...event,
    _full_name: name,
    _group_size: 4,
  });
  const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: id });
  const read = async () => {
    const [row] = await owner.rpc("list_workspace_rsvps", event);
    assert.equal(row.guest_id, id);
    return [row.status, row.confirmed_count, row.note, row.dietary_notes];
  };
  const rpc = API_URL + "/rest/v1/rpc/";
  const write = rpc + (host ? "set_guest_rsvp_state_if_current" : "submit_public_rsvp_if_current");
  const lookup = rpc + (host ? "list_workspace_rsvps_with_link_id" : "get_public_rsvp");
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    if (host && mobile) await context.clock.install();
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
    if (host) {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(owner.email);
      await page.locator('input[type="password"]').fill(owner.password);
      await button(page, "התחבר").click();
      await page.waitForURL(app + "/dashboard");
    }

    const cases = ["recovery", "changed"];
    if (!mobile) cases.push("acknowledged");
    if (host && !mobile) cases.push("settingsUnavailable");
    if (host && mobile) cases.push("timeout");
    for (const scenario of cases) {
      const acknowledged = scenario === "acknowledged" || scenario === "settingsUnavailable";
      const changed = scenario === "changed" || acknowledged;
      const stalled = scenario === "timeout";
      const guestChangesCount = host && acknowledged;
      stage = scenario === "recovery" ? "open unanswered invitation" : "open saved reply";
      // Start a clean view so a prior success banner cannot satisfy this check.
      await page.goto(host ? app + "/rsvp" : app + "/rsvp/" + token);
      const form = host ? page.getByRole("dialog", { name: "עריכת RSVP · " + name }) : page;
      if (host) {
        await button(page, "עריכה").click();
        await form.getByRole("combobox").selectOption("partially_confirmed");
      } else {
        await button(page, "חלקית").click();
      }
      const count = form.getByRole("spinbutton");
      const note = form.getByRole("textbox", { name: host ? "הערה" : "הערה למארחים", exact: true });
      const dietary = form.getByRole("textbox", { name: "הערות תזונתיות", exact: true });
      const save = button(form, host ? "שמירה" : "שמירת אישור הגעה");
      const saved = page.getByText(/^נשמר:/);
      const conflict = form.getByRole("alert").filter({ hasText: "התשובה השתנתה" });
      const draftNote = acknowledged ? "עדכון נוסף" : changed ? "נגיע באיחור" : "נגיע יחד";
      const draft = ["partially_confirmed", 2, draftNote, "צמחוני"];
      await count.fill("2");
      await note.fill(draftNote);
      await dietary.fill("צמחוני");
      assert.equal(await saved.count(), 0);

      if (!mobile && !changed) {
        stage = "disconnected before commit must keep the draft and allow a deliberate retry";
        const offline = (route) =>
          route.request().method() === "POST" ? route.abort() : route.continue();
        await page.route(write, offline);
        await save.click();
        await page
          .getByText(/^לא זיהינו שינוי בתשובה השמורה/)
          .first()
          .waitFor();
        assert.deepEqual(await read(), ["not_sent", null, null, null]);
        assert.equal(await saved.count(), 0);
        assert.equal(await note.inputValue(), draftNote);
        assert.ok(await save.isEnabled());
        await page.unroute(write, offline);
      }

      let writes = 0;
      const committed = Promise.withResolvers();
      const disconnect = Promise.withResolvers();
      const drop = async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        if (++writes === 1) {
          let response;
          try {
            response = await route.fetch({ maxRedirects: 0 });
            committed.resolve(response.status());
          } catch {
            committed.resolve(0);
          }
          await disconnect.promise;
          // The browser can have already cancelled the held response at its deadline.
          if (stalled) return route.fulfill({ response }).catch(() => {});
          if (acknowledged) return route.fulfill({ response });
          if (mobile && changed)
            return route.fulfill({ status: 502, json: { message: "QA_GATEWAY_ERROR" } });
        }
        return route.abort();
      };
      await page.route(write, drop);
      try {
        stage = "verify independent read before disconnect";
        await Promise.all([
          page.waitForRequest((request) => request.url() === write && request.method() === "POST"),
          save.click(),
        ]);
        assert.equal(await committed.promise, 200);
        assert.deepEqual(await read(), draft);
        assert.ok(await save.isDisabled());
        if (changed) {
          stage = "other author changes only one field";
          const reply = {
            _confirmed_count: guestChangesCount ? 3 : 2,
            _note: host && !guestChangesCount ? "נגיע מוקדם" : draftNote,
            _dietary_notes: host ? "צמחוני" : "טבעוני",
          };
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
        }
        const path = (url) => url.origin + url.pathname === lookup;
        const settings = rpc + "get_workspace_rsvp_settings";
        let failedSettings = 0;
        if (scenario === "settingsUnavailable") {
          await page.route(settings, (route) => {
            if (route.request().method() !== "POST") return route.continue();
            failedSettings++;
            return route.fulfill({ status: 503, json: { message: "QA_SETTINGS_UNAVAILABLE" } });
          });
        }
        if (mobile && scenario === "recovery") {
          stage = "readback failed, offer a read-only check";
          const unavailable = (route) =>
            route.request().method() === "POST"
              ? route.fulfill({ status: 503, json: { message: "QA_LOOKUP_FAILED" } })
              : route.continue();
          await page.route(path, unavailable);
          disconnect.resolve();
          await button(form, "בדיקת השמירה").waitFor({ timeout: 18000 });
          assert.equal(await saved.count(), 0);
          assert.ok(await note.isDisabled());
          assert.equal(await note.inputValue(), draftNote);
          assert.equal(writes, 1);
          await page.unroute(path, unavailable);
        }
        stage = stalled
          ? "read back a committed reply before the stalled request returns"
          : "fresh read after disconnect";
        const fresh = page.waitForResponse(
          (r) => r.url().split("?")[0] === lookup && r.request().method() === "POST" && r.ok(),
        );
        if (stalled) await page.clock.fastForward(20_000);
        else if (mobile && !changed) await button(form, "בדיקת השמירה").click();
        else disconnect.resolve();
        await fresh;
        if (!changed) {
          stage = "confirmed save without retry";
          if (host) await form.waitFor({ state: "hidden" });
          else await page.getByText(/^נשמר: אישרו חלקית .*2 מגיעים/).waitFor();
          assert.equal(await conflict.count(), 0);
          assert.deepEqual(await read(), draft);
        } else {
          stage = scenario + " reply must retain the draft and show conflict";
          if (host) {
            await Promise.race([conflict.waitFor(), form.waitFor({ state: "hidden" })]);
            assert.ok(await form.isVisible(), "An intervening reply must not close the editor");
          }
          await conflict.waitFor();
          assert.ok(await save.isDisabled());
          assert.equal(await saved.count(), 0);
          assert.equal(
            await page
              .getByText(host ? "אישור ההגעה עודכן" : "אישור ההגעה נשמר", { exact: true })
              .count(),
            0,
            "Conflict must not display simultaneous success",
          );
          assert.equal(await count.inputValue(), "2");
          assert.equal(await note.inputValue(), draftNote);
          assert.equal(await dietary.inputValue(), "צמחוני");
          assert.deepEqual(await read(), [
            "partially_confirmed",
            guestChangesCount ? 3 : 2,
            host && !guestChangesCount ? "נגיע מוקדם" : draftNote,
            host ? "צמחוני" : "טבעוני",
          ]);
          if (guestChangesCount) {
            if (scenario === "settingsUnavailable") {
              assert.equal(failedSettings, 1);
              await page.unroute(settings);
            }
            stage = "organizer explicitly loads the new guest count";
            await button(form, "טעינת התשובה העדכנית").click();
            await conflict.waitFor({ state: "hidden" });
            assert.equal(await count.inputValue(), "3");
            assert.ok(await save.isEnabled());
          }
        }
        assert.equal(writes, 1);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      } finally {
        disconnect.resolve();
        await page.unroute(write, drop);
      }
    }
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
        console.log("PASS RSVP lost response, verified recovery and intervening edit", scenario);
      } catch (error) {
        // Never include a browser message, credentials or an invitation URL.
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
if (failures.length) throw Error("Local RSVP uncertain saves failed: " + failures.join(", "));
