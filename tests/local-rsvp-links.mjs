// Requires tests/local-browser-qa.mjs with the isolated wedding-os-qa directory.
// Pass that directory, optional Playwright root and optionally --webkit.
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
const issuePath = API_URL + "/rest/v1/rpc/issue_guest_rsvp_link";
let stage = "setup";

async function checkPublicLink(link, expectedGuest) {
  const url = new URL(link);
  assert.ok(url.origin === app && /^\/rsvp\/[^/]+$/.test(url.pathname) && !url.search && !url.hash);
  const rows = checked(
    await anonymous.rpc("get_public_rsvp", { _token: url.pathname.slice("/rsvp/".length) }),
    "public RSVP lookup",
  );
  assert.equal(rows.length, expectedGuest ? 1 : 0);
  if (expectedGuest) assert.equal(rows[0].guest_name, expectedGuest);
}

async function exercise(mobile) {
  stage = "separate invitation groups";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const first = "משפחת נעמי";
  const second = "משפחת יונתן";
  for (const name of [first, second]) {
    await owner.rpc("create_workspace_guest", {
      _event_id: event_id,
      _full_name: name,
      _group_size: 2,
      _phone: name === second ? "00447700900123" : undefined,
    });
  }

  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  let issues = 0;
  try {
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (![app, API_URL].includes(new URL(request.url()).origin)) return route.abort();
      if (request.url() !== issuePath || request.method() !== "POST") return route.continue();
      issues++;
      if (issues === 1) {
        // Hold the reply only after the first group's link has been created by the real RPC.
        const response = await route.fetch({ maxRedirects: 0 });
        ready.resolve(response.ok());
        await release.promise;
        try {
          await route.fulfill({ response });
        } finally {
          delivered.resolve();
        }
        return;
      }
      if (issues === 2)
        return route.fulfill({ status: 403, json: { message: "QA_LINK_REJECTED" } });
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const dialog = page.getByRole("dialog");
    const input = dialog.locator("input[readonly]");
    const create = button(dialog, "יצירת קישור אישי");
    const replace = button(dialog, "קישור חדש");
    const revoke = button(dialog, "ביטול קישור");
    const open = async (name) => {
      await page.getByPlaceholder("חיפוש לפי שם, טלפון או אימייל").fill(name);
      await button(page, "קישור").click();
      await dialog.getByRole("heading", { name: "קישור אישי · " + name, exact: true }).waitFor();
    };
    const confirm = async (action, accept) => {
      let prompted = false;
      page.once("dialog", async (prompt) => {
        prompted = prompt.type() === "confirm";
        if (accept) await prompt.accept();
        else await prompt.dismiss();
      });
      await action.click();
      assert.ok(prompted);
    };
    const enabled = (action) => action.and(page.locator(":enabled")).waitFor();
    stage = "owner login";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/rsvp");

    stage = "delayed reply stays with the original group";
    await open(first);
    await create.click();
    const timeout = setTimeout(() => ready.resolve(false), 12000);
    assert.ok(await ready.promise);
    clearTimeout(timeout);
    await page.keyboard.press("Escape");
    assert.ok(await dialog.isVisible(), "Pending issuance stays in its original dialog");
    release.resolve();
    await delivered.promise;
    await input.waitFor();
    await checkPublicLink(await input.inputValue(), first);
    assert.equal(await button(dialog, "פתיחת WhatsApp").count(), 0);
    await enabled(revoke);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await open(second);
    assert.equal(await input.count(), 0);
    assert.ok(await revoke.isDisabled());

    stage = "failed issue exposes no previous guest link";
    await create.click();
    await dialog.getByRole("alert").waitFor();
    await enabled(create);
    assert.equal(issues, 2);
    assert.equal(await input.count(), 0);
    assert.ok(await revoke.isDisabled());

    stage = "new link belongs to the second group and is immediately revocable";
    await create.click();
    await input.waitFor();
    const original = await input.inputValue();
    await checkPublicLink(original, second);
    await button(dialog, "פתיחת WhatsApp").waitFor();
    await dialog.getByText("+447700900123", { exact: true }).waitFor();
    assert.ok((await dialog.innerText()).includes("היי " + second));
    assert.ok(!(await dialog.innerText()).includes(first));
    assert.ok(await revoke.isEnabled());
    assert.ok(
      await dialog.evaluate(
        (el) =>
          getComputedStyle(el).direction === "rtl" &&
          el.scrollWidth <= el.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
    );

    stage = "replacement requires confirmation";
    await confirm(replace, false);
    assert.equal(issues, 3);
    await checkPublicLink(original, second);
    await confirm(replace, true);
    await enabled(revoke);
    assert.equal(issues, 4);
    const replacement = await input.inputValue();
    await checkPublicLink(original, null);
    await checkPublicLink(replacement, second);

    stage = "revoke clears the dialog and invalidates the link on the server";
    await confirm(revoke, true);
    await enabled(create);
    assert.equal(await input.count(), 0);
    assert.ok(await revoke.isDisabled());
    await checkPublicLink(replacement, null);
    stage = "a later replacement by another editor removes the stale copy and sharing options";
    await create.click();
    await input.waitFor();
    const oldLink = await input.inputValue();
    const secondGuest = (await owner.rpc("list_workspace_rsvps", { _event_id: event_id })).find(
      (row) => row.guest_name === second,
    );
    await owner.rpc("issue_guest_rsvp_link", { _guest_id: secondGuest.guest_id });
    const refreshed = page.waitForResponse(
      (response) =>
        response.url().includes("/rpc/list_workspace_rsvps") &&
        response.request().method() === "POST" &&
        response.ok(),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await refreshed;
    await enabled(revoke);
    await input.waitFor({ state: "detached" });
    assert.equal(await button(dialog, "העתק קישור").count(), 0);
    assert.equal(await button(dialog, "פתיחת WhatsApp").count(), 0);
    await checkPublicLink(oldLink, null);
    await confirm(revoke, true);
    await enabled(create);
    const rows = await owner.rpc("list_workspace_rsvps", { _event_id: event_id });
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.guest_name === first).link_active, true);
    assert.equal(rows.find((row) => row.guest_name === second).link_active, false);
    for (const row of rows) {
      assert.equal(row.status, "not_sent");
      assert.equal(row.last_contact_at, null);
      assert.equal(row.last_reminder_at, null);
    }
  } finally {
    release.resolve();
    await context.close();
  }
}

try {
  await exercise(false);
  await exercise(true);
} catch (error) {
  // Browser errors can contain personal links.
  throw Error("Local RSVP links failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
console.log("PASS local RSVP link isolation, retry, confirmation, replacement and revocation");
