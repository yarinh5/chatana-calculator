// Start tests/local-browser-qa.mjs first. Use the isolated wedding-os-qa directory,
// the optional Playwright package root and optionally --webkit.
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, app, account, checked, service, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const anonymous = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage = "setup";

async function localContext(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(12000);
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  return context;
}

async function exercise(mobile) {
  stage = "existing invitation";
  const owner = await account();
  const [initial] = await owner.rpc("list_my_workspace_access");
  const eventId = initial.event_id;
  const [guest] = await owner.rpc("create_workspace_guest", {
    _event_id: eventId,
    _full_name: "משפחת לוי",
    _group_size: 2,
  });
  const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: guest.id });
  const verifyEvent = async (name, date) => {
    const event = checked(
      await owner.client
        .from("events")
        .select("event_name,wedding_date")
        .eq("id", eventId)
        .single(),
      "read event",
    );
    assert.deepEqual(event, { event_name: name, wedding_date: date });
    const [invite] = checked(await anonymous.rpc("get_public_rsvp", { _token: token }), "RSVP");
    assert.equal(invite.event_name, name);
    assert.equal(invite.wedding_date, date);
  };
  await verifyEvent(initial.event_name, initial.wedding_date);

  const context = await localContext(mobile);
  try {
    const page = await context.newPage();
    const edit = button(page, "עריכת שם האירוע");
    const dialog = page.getByRole("dialog");
    const input = dialog.getByLabel("שם האירוע", { exact: true });
    const save = button(dialog, "שמירת שם");
    const open = async (name) => {
      await edit.click();
      assert.equal(await input.inputValue(), name);
      assert.ok(
        await dialog.evaluate(
          (el) =>
            getComputedStyle(el).direction === "rtl" &&
            el.scrollWidth <= el.clientWidth &&
            document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    };
    const writes = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        request.method() === "PATCH" &&
        url.origin === API_URL &&
        url.pathname === "/rest/v1/events"
      )
        writes.push(request.postDataJSON());
    });
    stage = "blank names blocked on Dashboard";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await open(initial.event_name);
    await input.fill("   ");
    if (await save.isEnabled()) {
      await save.click();
      await dialog.getByRole("alert").waitFor();
    }
    assert.deepEqual(writes, []);
    await verifyEvent(initial.event_name, initial.wedding_date);

    stage = "private RSVP links cannot be shared through a wedding title";
    for (const title of ["החתונה https://example.invalid/rsvp/private", "קוד " + "x".repeat(43)]) {
      await input.fill(title);
      await dialog.getByRole("alert").waitFor();
      assert.ok(await save.isDisabled());
    }
    assert.deepEqual(writes, []);

    stage = "rename and preserve simultaneous date change";
    const first = "החתונה של נועה ורועי";
    const date = "2030-06-18";
    await input.fill("  " + first + "  ");
    checked(
      await owner.client
        .from("events")
        .update({ wedding_date: date })
        .eq("id", eventId)
        .select("id")
        .single(),
      "change date in parallel",
    );
    await save.click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes, [{ event_name: first }]);
    await verifyEvent(first, date);
    await open(first);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });

    stage = "rename from RSVP";
    const second = "נועה ורועי מתחתנים";
    await page.goto(app + "/rsvp");
    await open(first);
    await input.fill(second);
    await save.click();
    await dialog.waitFor({ state: "hidden" });
    await verifyEvent(second, date);

    stage = "original link shows new title without an authenticated session";
    const visitor = await localContext(mobile);
    try {
      const invitation = await visitor.newPage();
      await invitation.goto(app + "/rsvp/" + token);
      await invitation.getByRole("heading", { name: second, exact: true }).waitFor();
      assert.ok(
        await invitation.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      );
    } finally {
      await visitor.close();
    }

    stage = "concurrent name conflict preserves the draft";
    const current = "החתונה שלנו בגן";
    const draft = "חוגגים עם נועה ורועי";
    await open(second);
    await input.fill(draft);
    checked(
      await owner.client
        .from("events")
        .update({ event_name: current })
        .eq("id", eventId)
        .select("id")
        .single(),
      "change title in parallel",
    );
    await save.click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await input.inputValue(), draft);
    await verifyEvent(current, date);

    stage = "expired Trial can view but not rename the event";
    const day = 86_400_000;
    checked(
      await service
        .from("subscriptions")
        .update({
          trial_started_at: new Date(Date.now() - 30 * day).toISOString(),
          trial_expires_at: new Date(Date.now() - 9 * day).toISOString(),
        })
        .eq("event_id", eventId)
        .select("event_id")
        .single(),
      "expire Trial",
    );
    await page.reload();
    await page.getByText("הגישה לעריכה הסתיימה", { exact: true }).waitFor();
    await page.locator("main").getByText(current).first().waitFor();
    assert.equal(await edit.count(), 0);
    await page.goto(app + "/dashboard");
    await page.getByRole("heading", { name: "האירוע במבט אחד" }).waitFor();
    assert.equal(await edit.count(), 0);
    const denied = await owner.client
      .from("events")
      .update({ event_name: draft })
      .eq("id", eventId)
      .select("id");
    assert.ok(denied.error?.code === "42501" || (!denied.error && denied.data.length === 0));
    await verifyEvent(current, date);
  } finally {
    await context.close();
  }
}

try {
  await exercise(false);
  await exercise(true);
} catch (error) {
  // Do not include browser URLs, invitation tokens, or generated account details in logs.
  throw Error("Local event name failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
console.log("PASS event name, date preservation, existing public link, concurrent edit and expiry");
