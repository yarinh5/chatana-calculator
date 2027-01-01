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
const issuePath = API_URL + "/rest/v1/rpc/change_guest_rsvp_link_if_current";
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
      if (request.postDataJSON()._action !== "issue") return route.continue();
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
    await page.addInitScript(() => {
      // Never copy a test token into the system clipboard or leave the local page.
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      window.open = () => {
        throw Error("Unexpected external sharing");
      };
    });
    page.setDefaultTimeout(12000);
    const dialog = page.getByRole("dialog");
    const input = dialog.locator("input[readonly]");
    const create = button(dialog, "יצירת קישור אישי");
    const replace = button(dialog, "קישור חדש");
    const revoke = button(dialog, "ביטול קישור");
    const secondPhone = "+447700900123";
    const open = async (name) => {
      await page.getByPlaceholder("חיפוש לפי שם, טלפון או אימייל").fill(name);
      if (mobile && name === second) {
        stage = "the mobile card identifies the group before opening its link dialog";
        await page.getByText(secondPhone, { exact: true }).and(page.locator(":visible")).waitFor();
      }
      await button(page, "קישור").click();
      await dialog.getByRole("heading", { name: "קישור אישי · " + name, exact: true }).waitFor();
    };
    const confirm = async (action, accept) => {
      let question = "";
      page.once("dialog", async (prompt) => {
        if (prompt.type() === "confirm") question = prompt.message();
        if (accept) await prompt.accept();
        else await prompt.dismiss();
      });
      await action.click();
      assert.ok(question);
      return question;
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
    stage = "the individual link dialog identifies the destination before the first issue";
    await enabled(create);
    assert.ok(await dialog.getByText(secondPhone, { exact: true }).isVisible());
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
    stage = "device-only URL is marked for testing and cannot open WhatsApp";
    const openWhatsapp = button(dialog, "פתיחת WhatsApp");
    await openWhatsapp.waitFor();
    assert.ok(await openWhatsapp.isDisabled());
    await dialog.getByText(/לבדיקה בלבד/).waitFor();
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

    stage = "missing clipboard selects the current link for manual copy";
    const help = dialog.getByText(/להעתקה ידנית/);
    const manual = dialog.getByLabel("הודעה להעתקה ידנית");
    const allSelected = (field) =>
      field.evaluate(
        (el) =>
          document.activeElement === el &&
          el.selectionStart === 0 &&
          el.selectionEnd === el.value.length,
      );
    await button(dialog, "העתק קישור").click();
    await help.waitFor();
    assert.ok(await allSelected(input));
    stage = "repeating manual copy selects the full link again";
    await input.evaluate((el) => el.setSelectionRange(1, 2));
    await button(dialog, "העתק קישור").click();
    assert.ok(await allSelected(input));
    stage = "clipboard denial leaves one full selectable message and no success";
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async () => {
            throw new DOMException("denied", "NotAllowedError");
          },
        },
      });
    });
    await button(dialog, "העתק הודעה").click();
    await manual.waitFor();
    assert.ok(await allSelected(manual));
    assert.ok((await manual.inputValue()).startsWith("היי " + second));
    assert.ok((await manual.inputValue()).endsWith("\n" + original));
    assert.equal(await page.getByText(/הקישור הועתק|ההודעה הועתקה/).count(), 0);
    stage = "replacement requires confirmation";
    const question = await confirm(replace, false);
    assert.ok(question.includes(second) && question.includes(secondPhone));
    assert.equal(issues, 3);
    await checkPublicLink(original, second);
    await confirm(replace, true);
    await enabled(revoke);
    assert.equal(issues, 4);
    const replacement = await input.inputValue();
    assert.equal(await manual.count(), 0);
    await checkPublicLink(original, null);
    await checkPublicLink(replacement, second);

    stage = "late copy failure after revocation cannot reveal the old message";
    await page.evaluate(() => {
      navigator.clipboard.writeText = () =>
        new Promise((_, reject) => {
          window.denyCopy = () => reject(new Error("denied"));
        });
    });
    await button(dialog, "העתק הודעה").click();
    const revokeQuestion = await confirm(revoke, true);
    assert.ok(revokeQuestion.includes(second) && revokeQuestion.includes(secondPhone));
    await enabled(create);
    await page.evaluate(() => window.denyCopy());
    assert.equal(await manual.count(), 0);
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
    const guest = { _guest_id: secondGuest.guest_id };
    const issueElsewhere = async (expiresAt) => {
      const [{ token }] = await owner.rpc("issue_guest_rsvp_link", {
        ...guest,
        _expires_at: expiresAt,
      });
      return app + "/rsvp/" + token;
    };
    const sameExpiryLink = await issueElsewhere(secondGuest.link_expires_at);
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
    await checkPublicLink(sameExpiryLink, second);

    stage = "a stale revoke cannot invalidate another editor's next link";
    const nextLink = await issueElsewhere(secondGuest.link_expires_at);
    await confirm(revoke, true);
    const conflict = dialog.getByRole("alert").filter({ hasText: "הקישור או פרטי הקבוצה השתנו" });
    await conflict.waitFor();
    await enabled(revoke);
    await checkPublicLink(nextLink, second);
    await confirm(revoke, true);
    await enabled(create);
    await checkPublicLink(nextLink, null);

    stage = "issuing on a stale empty state never silently replaces a new link";
    const newLink = await issueElsewhere();
    await create.click();
    await conflict.waitFor();
    await enabled(replace);
    assert.equal(await input.count(), 0);
    await confirm(replace, false);
    await checkPublicLink(newLink, second);
    await confirm(revoke, true);
    await enabled(create);
    await checkPublicLink(newLink, null);
    const rows = await owner.rpc("list_workspace_rsvps", { _event_id: event_id });
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.guest_name === first).link_active, true);
    assert.equal(rows.find((row) => row.guest_name === second).link_active, false);
    for (const row of rows) {
      assert.equal(row.status, "not_sent");
      assert.equal(row.last_contact_at, null);
      assert.equal(row.last_reminder_at, null);
    }

    stage = "campaign preview compares the same recipient and active link revision";
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
    await page
      .getByRole("textbox", { name: "נוסח ההודעה", exact: true })
      .fill("בואו לחגוג איתנו $קישור");
    const choices = page.locator("details").filter({ hasText: "בדיקת קישור אמיתי לקבוצה" });
    await choices.locator("summary").click();
    await choices.getByText(/לבדיקה בלבד/).waitFor();
    const previews = page
      .locator("details")
      .filter({ hasText: "הודעות עם קישורים אמיתיים שהופקו" });
    await previews.locator("summary").click();
    const issue = button(choices, "הפקת קישור אישי");
    await issue.waitFor();
    const elsewhere = await issueElsewhere();
    await issue.click();
    await page
      .getByText(/הקישור או פרטי הקבוצה השתנו/)
      .first()
      .waitFor();
    await checkPublicLink(elsewhere, second);
    assert.equal(await previews.locator("pre").count(), 0);
    const groupActions = choices.locator("div.flex").filter({ hasText: second });
    await confirm(button(groupActions, "הפקת קישור חדש"), true);
    const body = previews.locator("pre");
    await body.waitFor();
    await previews.getByText(/לבדיקה בלבד/).waitFor();
    const link = (await body.innerText()).trim().split(/\s+/).at(-1);
    await checkPublicLink(link, second);
    await checkPublicLink(elsewhere, null);
    stage = "a phone change after issuance hides the retained personal link";
    await owner.rpc("update_workspace_guest_details", {
      ...guest,
      _phone: "+12025550171",
      _side: "משותף",
    });
    await button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click();
    await previews.getByText(/אין קישורים פעילים שהופקו כאן/).waitFor();
    assert.equal(await body.count(), 0);
    await checkPublicLink(link, second);
    const [after] = (
      await owner.rpc("list_workspace_rsvps_with_link_id", { _event_id: event_id })
    ).filter((row) => row.guest_id === guest._guest_id);
    assert.equal(after.last_contact_at, null);
    assert.equal(after.last_reminder_at, null);
    assert.equal(after.status, "not_sent");

    stage = "two groups with the same name have separate active links";
    const [{ id: otherId }] = await owner.rpc("create_workspace_guest", {
      _event_id: event_id,
      _full_name: second,
      _group_size: 2,
      _phone: "050-000-1273",
    });
    const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: otherId });
    const otherLink = app + "/rsvp/" + token;
    await checkPublicLink(otherLink, second);
    await button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click();
    const twins = choices.getByRole("group").filter({ hasText: second });
    await twins.nth(1).waitFor();
    stage = "both destinations are visible before replacing a link";
    const targetPhone = "+972500001273";
    const untouchedPhone = "+12025550171";
    for (const phone of [targetPhone, untouchedPhone]) {
      const destination = twins.getByText(phone, { exact: true });
      assert.equal(await destination.count(), 1);
      assert.ok(await destination.isVisible());
      assert.equal(await destination.evaluate((node) => getComputedStyle(node).direction), "ltr");
    }
    const target = twins.filter({ hasText: targetPhone });
    const reissue = button(target, "הפקת קישור חדש");
    await enabled(reissue);
    const describedBy = await reissue.evaluate(
      (button) => document.getElementById(button.getAttribute("aria-describedby"))?.textContent,
    );
    assert.ok(describedBy?.includes(second) && describedBy.includes(targetPhone));
    const priorIssues = issues;
    stage = "cancelling a named replacement preserves both live links";
    const cancelled = await confirm(reissue, false);
    assert.ok(cancelled.includes(second) && cancelled.includes(targetPhone));
    assert.ok(!cancelled.includes(untouchedPhone) && !cancelled.includes(token));
    assert.equal(issues, priorIssues);
    await checkPublicLink(link, second);
    await checkPublicLink(otherLink, second);
    stage = "only the chosen destination is replaced";
    assert.equal(await confirm(reissue, true), cancelled);
    await body.waitFor();
    assert.equal(issues, priorIssues + 1);
    assert.ok((await previews.innerText()).includes(targetPhone));
    await checkPublicLink((await body.innerText()).trim().split(/\s+/).at(-1), second);
    await checkPublicLink(otherLink, null);
    await checkPublicLink(link, second);
    stage = "the link preview panel fits the screen";
    assert.ok(await choices.evaluate((el) => el.scrollWidth <= el.clientWidth));
    console.log(
      "PASS stale links, same expiry, phone change and targeted same-name replacement",
      mobile ? "mobile" : "desktop",
    );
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
