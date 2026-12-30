// Start tests/local-browser-qa.mjs, then run:
// node tests/local-workspace-sharing.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";
import { interruptSubscriptionRefresh } from "./subscription-refresh-timeout.mjs";

const { API_URL, app, service, account, chromium, webkit, checked, cleanupAccounts } =
  localAuthFixture(false);
const rpc = API_URL + "/rest/v1/rpc/";
const freshEmail = () => "qa-invitation-" + randomUUID() + "@example.test";
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage = "local fixture";
const release = Promise.withResolvers();
try {
  // cleanupAccounts removes the collaborator first.
  const host = await account();
  const owner = await account();
  const [{ event_id: other }] = await host.rpc("list_my_workspace_access");
  const [{ event_id: own }] = await owner.rpc("list_my_workspace_access");
  checked(
    await service
      .from("event_members")
      .insert({ event_id: other, user_id: owner.id, role: "guest_manager" }),
    "membership",
  );
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  await page.clock.install();
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const text = (value) => page.getByText(value, { exact: true });
  const field = page.getByLabel("דוא״ל להזמנה", { exact: true });
  const issue = button("צור קישור הזמנה");
  const switcher = page.getByLabel("בחירת Workspace");
  const created = Promise.withResolvers();
  let creates = 0;
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  await context.route("**/*", async (route) => {
    const req = route.request();
    if (![app, API_URL].includes(new URL(req.url()).origin)) return route.abort();
    if (
      req.method() === "POST" &&
      req.url() === rpc + "create_event_invitation" &&
      ++creates === 1
    ) {
      const response = await route.fetch({ maxRedirects: 0 });
      created.resolve(response.ok() && !!(await response.json())[0]?.token);
      await release.promise;
      return route.fulfill({ response });
    }
    return route.continue();
  });
  // Observe clipboard calls without touching the OS clipboard or exporting a raw token.
  await page.addInitScript(() => {
    let last = null;
    let count = 0;
    let valid = true;
    Object.defineProperty(navigator, "clipboard", {
      value: {
        async writeText(value) {
          const prefix = location.origin + "/workspace/join/";
          valid &&= value.startsWith(prefix) && value.length > prefix.length && last !== value;
          count++;
          last = value;
        },
      },
    });
    window.copyState = () => ({
      count,
      valid,
      shown: last !== null && document.querySelector("main input[readonly]")?.value === last,
    });
  });
  stage = "login";
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(owner.email);
  await page.locator("input[type=password]").fill(owner.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/workspace");
  await switcher.selectOption(own);
  await text("אין הזמנות פתוחות.").waitFor();
  stage = "invitation created on server";
  const oldEmail = freshEmail();
  await field.fill(oldEmail);
  await page.getByText(/לבדיקה בלבד/).waitFor();
  const response = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url() === rpc + "create_event_invitation",
  );
  await Promise.all([
    issue.click(),
    Promise.race([created.promise, response.then(() => false)]).then((ok) => assert.ok(ok)),
  ]);
  stage = "workspace switch";
  await switcher.selectOption(other);
  await text("אין לך הרשאה לניהול השיתוף באירוע הזה").waitFor();
  await switcher.selectOption(own);
  await text(oldEmail).waitFor();
  const retainedOldEmail = (await field.inputValue()) === oldEmail;
  const draft = freshEmail();
  await field.fill(draft);
  release.resolve();
  assert.ok((await response).ok());
  await (await response).finished();
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  stage = "stale response isolation";
  const stale = {
    retainedOldEmail,
    copies: await page.evaluate(() => window.copyState().count),
    shown: await text("קישור הזמנה חדש").count(),
    toast: await page.getByText(/^(קישור ההזמנה נוצר|הקישור הועתק)$/).count(),
    draftCleared: (await field.inputValue()) !== draft,
  };
  assert.deepEqual(stale, {
    retainedOldEmail: false,
    copies: 0,
    shown: 0,
    toast: 0,
    draftCleared: false,
  });
  console.log(
    "PASS delayed create across A-B-A without stale email, link, clipboard, toast or cleared draft",
  );

  const pending = () => owner.rpc("list_pending_event_invitations", { _event_id: own });
  const revoke = async (email) => {
    await button("ביטול הזמנה עבור " + email).click();
    await text("אין הזמנות פתוחות.").waitFor();
    assert.equal((await pending()).length, 0);
  };
  stage = "remove delayed invitation";
  await revoke(oldEmail);
  stage = "subscription unavailable";
  const retry = button("בדיקה חוזרת של המנוי");
  await interruptSubscriptionRefresh(page, API_URL, () => retry.waitFor({ timeout: 16000 }));
  assert.ok(await issue.isDisabled());
  assert.equal(await page.getByText(/הגישה לעריכה פגה/).count(), 0);
  assert.equal(await field.inputValue(), draft);
  await field.evaluate((el) => el.form.requestSubmit());
  await retry.click();
  await issue.and(page.locator(":enabled")).waitFor();
  assert.equal(await field.inputValue(), draft);
  assert.equal(creates, 1);
  assert.equal((await pending()).length, 0);
  console.log("PASS failed subscription refresh blocks form, preserves draft, recovers on retry");

  stage = "create and reissue";
  async function copied(expected) {
    await page.waitForFunction(
      (n) => window.copyState().count >= n && window.copyState().shown,
      expected,
    );
    assert.deepEqual(await page.evaluate(() => window.copyState()), {
      count: expected,
      valid: true,
      shown: true,
    });
  }
  await issue.click();
  await text(draft).waitFor();
  assert.equal(creates, 2);
  await copied(1);
  await button("קישור חדש").click();
  await copied(2);
  assert.equal((await pending()).length, 1);
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "Mobile overflow",
  );
  stage = "revoke";
  await revoke(draft);
  await text("קישור הזמנה חדש").waitFor({ state: "hidden" });
  assert.equal(await page.locator("main input[readonly]").count(), 0);
  console.log(
    "PASS active invite and reissue auto-copy distinct links, revoke removes displayed link",
  );

  stage = "another session replaces the displayed invitation";
  const teammate = await account();
  await field.fill(teammate.email);
  await issue.click();
  await copied(3);
  const [prior] = await pending();
  const [replacement] = await owner.rpc("reissue_event_invitation", {
    _invitation_id: prior.invitation_id,
  });
  await button("העתקה").click();
  await text("הקישור כבר אינו פעיל.").waitFor();
  const link = page.getByLabel("קישור הזמנה חדש", { exact: true });
  assert.equal(await link.count(), 0);
  assert.equal(await page.evaluate(() => window.copyState().count), 3);
  assert.equal((await pending())[0].invitation_id, replacement.invitation_id);
  await button("קישור חדש").click();
  await copied(4);
  const [joined] = await teammate.rpc("accept_event_invitation", {
    _token: (await link.inputValue()).split("/").at(-1),
  });
  stage = "automatic refresh after acceptance";
  const nextDraft = freshEmail();
  await field.fill(nextDraft);
  const role = page.getByLabel("תפקיד בהזמנה");
  await role.selectOption("editor");
  await page.clock.fastForward(61000);
  await page.getByLabel("תפקיד עבור " + teammate.email).waitFor();
  await text("אין הזמנות פתוחות.").waitFor();
  assert.equal(await link.count(), 0);
  assert.equal(await field.inputValue(), nextDraft);
  assert.equal(await role.inputValue(), "editor");
  await field.fill(teammate.email);
  await issue.click();
  await page.getByText(/המשתמש כבר חבר בסביבת העבודה/).waitFor();
  assert.equal((await pending()).length, 0);
  assert.equal(await page.evaluate(() => window.copyState().count), 4);
  await owner.rpc("remove_event_member", { _member_id: joined.member_id });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await text("אין חברים משותפים עדיין.").waitFor();
  console.log(
    "PASS superseded link cannot copy, acceptance preserves draft, duplicate and focus refresh",
  );

  stage = "rotation before create response arrives";
  let rotated = false;
  const createRoute = rpc + "create_event_invitation";
  await page.route(createRoute, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch({ maxRedirects: 0 });
    const [first] = await response.json();
    await owner.rpc("reissue_event_invitation", { _invitation_id: first.invitation_id });
    rotated = true;
    return route.fulfill({ response });
  });
  await field.fill(nextDraft);
  await issue.click();
  await text(nextDraft).waitFor();
  await issue.and(page.locator(":enabled")).waitFor();
  assert.ok(rotated);
  assert.equal(await link.count(), 0);
  assert.equal(await page.evaluate(() => window.copyState().count), 4);
  await page.unroute(createRoute);
  await revoke(nextDraft);
  console.log("PASS replaced in-flight invite is never displayed or copied");

  stage = "failed membership refresh";
  const members = rpc + "list_workspace_members*";
  let errors = 0;
  await page.route(members, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    errors++;
    return route.fulfill({ status: 400, json: { message: "local QA read failure" } });
  });
  await page.reload();
  await page.getByText(/לא הצלחנו לטעון את החברים וההזמנות/).waitFor({ timeout: 16000 });
  assert.ok(errors > 0);
  assert.equal(await text("אין חברים משותפים עדיין.").count(), 0);
  assert.equal(await text("אין הזמנות פתוחות.").count(), 0);
  await page.unroute(members);
  await button("רענון").click();
  await text("אין חברים משותפים עדיין.").waitFor();
  await text("אין הזמנות פתוחות.").waitFor();
  console.log(
    "PASS unavailable membership never shown as an empty list, refresh restores verified empty state",
  );
} catch (err) {
  // Do not include credentials, invitation links or DOM dumps in diagnostics.
  console.error(
    "FAIL",
    stage,
    err.name,
    err.stack?.match(/local-workspace-sharing\.mjs:\d+/)?.[0] ?? "",
  );
  process.exitCode = 1;
} finally {
  release.resolve();
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
