// Start tests/local-browser-qa.mjs on wedding-os-qa-auth with local Mailpit.
// node tests/local-auth-return.mjs <QA directory> [Playwright package root] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, chromium, webkit, account, cleanupAccounts, readLink } =
  localAuthFixture(true);
const engine = process.argv.includes("--webkit") ? webkit : chromium;
const browser = await engine.launch();
const button = (page, name) => page.getByRole("button", { name, exact: true });
const link = (page, name) => page.getByRole("link", { name, exact: true });
let stage = "local account setup";

async function localContext(mobile) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  context.setDefaultTimeout(12000);
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  return context;
}

async function checkLayout(page) {
  assert.ok(
    await page.evaluate(
      () =>
        document.documentElement.dir === "rtl" &&
        document.documentElement.scrollWidth <= innerWidth,
    ),
  );
}

async function signIn(page, user, destination) {
  stage += " enter credentials for " + destination;
  await page.locator("input[type=email]").fill(user.email);
  await page.locator("input[type=password]").fill(user.password);
  await button(page, "התחבר").click();
  stage += " wait for destination";
  await page.waitForURL(app + destination);
  stage += " wait for navigation";
  await page.getByRole("navigation", { name: "ניווט באירוע" }).waitFor();
  assert.ok(page.url() === app + destination);
}

async function signOut(page, mobile) {
  stage += " logout click";
  if (mobile) {
    await button(page, "תפריט").click();
    await page.getByRole("menuitem", { name: "התנתק", exact: true }).click();
  } else {
    await button(page, "התנתק").click();
  }
  await page.waitForURL(app + "/login");
  await button(page, "התחבר").waitFor();
  stage += " clean logout";
  assert.ok(await page.evaluate(() => !history.state?.usr));
}

async function protectedPages(mobile, user, other) {
  const context = await localContext(mobile);
  const page = await context.newPage();
  const viewport = mobile ? "mobile" : "desktop";
  async function cleanLogin() {
    await button(page, "התחבר").waitFor();
    const url = new URL(page.url());
    assert.ok(url.origin === app && url.pathname === "/login" && !url.hash);
    assert.ok(!decodeURIComponent(url.search).includes("private=qa"));
    assert.ok(!decodeURIComponent(url.search).includes("something"));
    await checkLayout(page);
  }
  try {
    stage = viewport + " RSVP via forgot password and back";
    await page.goto(app + "/rsvp?private=qa#/something");
    await cleanLogin();
    await link(page, "שכחת סיסמא?").click();
    await link(page, "חזרה להתחברות").click();
    await cleanLogin();
    await signIn(page, user, "/rsvp");
    await page.getByRole("heading", { level: 1, name: "אישורי הגעה", exact: true }).waitFor();
    await checkLayout(page);
    stage = viewport + " logout clears destination for the next account";
    await signOut(page, mobile);
    await signIn(page, other, "/dashboard");
    await signOut(page, mobile);

    stage = viewport + " guests via register and back";
    await page.goto(app + "/guests?private=qa#/something");
    await cleanLogin();
    await page.getByRole("link", { name: /עדיין אין לך חשבון/ }).click();
    await button(page, "צור חשבון").waitFor();
    await checkLayout(page);
    await link(page, "התחבר").click();
    await cleanLogin();
    await signIn(page, user, "/guests");
    await page.getByRole("heading", { level: 1, name: "רשימת המוזמנים", exact: true }).waitFor();
    await checkLayout(page);
    await signOut(page, mobile);

    stage = viewport + " non-admin cannot return to admin";
    await page.goto(app + "/admin?private=qa#/something");
    await cleanLogin();
    await signIn(page, user, "/dashboard");
    await signOut(page, mobile);
    stage = viewport + " external return ignored";
    await page.goto(
      app + "/login?redirect=" + encodeURIComponent("https://outside.invalid/guests"),
    );
    await signIn(page, user, "/dashboard");
    console.log("PASS protected returns, logout, admin guard and external redirect", viewport);
  } finally {
    await context.close();
  }
}

async function recoverInvitation(owner, member) {
  stage = "creating a local invitation";
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const [{ token }] = await owner.rpc("create_event_invitation", {
    _event_id: event_id,
    _email: member.email,
    _role: "guest_manager",
  });
  assert.ok(token);
  const context = await localContext(engine === chromium);
  const page = await context.newPage();
  let accepts = 0;
  let recoveries = 0;
  let leaked = false;
  async function checkForgotPage() {
    assert.ok(page.url() === app + "/forgot-password");
    assert.ok(
      await page.evaluate(
        (secret) => !JSON.stringify([history.state, localStorage, sessionStorage]).includes(secret),
        token,
      ),
    );
    await checkLayout(page);
  }
  try {
    context.on("request", (req) => {
      if (req.method() !== "POST") return;
      if (req.url() === API_URL + "/rest/v1/rpc/accept_event_invitation") accepts++;
      if (new URL(req.url()).pathname === "/auth/v1/recover") {
        recoveries++;
        if (JSON.stringify([req.url(), req.headers(), req.postData()]).includes(token))
          leaked = true;
      }
    });
    stage = "opening recovery from the invitation";
    await page.goto(app + "/workspace/join/" + token);
    await link(page, "שכחת סיסמא?").click();
    await page.getByRole("heading", { name: "שכחתם את הסיסמה?", exact: true }).waitFor();
    await page.getByLabel("כתובת מייל").fill(member.email);
    await checkForgotPage();
    stage = "isolated reset email without the invitation";
    await button(page, "שליחת קישור לאיפוס").click();
    stage = "request receipt";
    await page.getByRole("heading", { name: "בדקו את המייל" }).waitFor();
    stage = "message capture";
    const reset = await readLink(member.email, "/reset-password");
    stage = "invitation privacy after reset request";
    assert.ok(!reset.includes(token) && !leaked);
    assert.equal(recoveries, 1);
    await checkForgotPage();
    stage = "return to login while waiting for recovery";
    const [login] = await Promise.all([
      context.waitForEvent("page"),
      link(page, "התחברות בלשונית חדשה").click(),
    ]);
    await button(login, "התחבר").waitFor();
    assert.ok(login.url() === app + "/login");
    await checkForgotPage();
    if (engine === webkit) {
      stage = "other account cannot resume recovery invitation";
      await signIn(login, await account(), "/dashboard");
      await page.bringToFront();
      await page.getByText(/הדפדפן מחובר לחשבון אחר/).waitFor();
      assert.equal(await link(page, "המשך להזמנה").count(), 0);
      assert.equal(accepts, 0);
      await login.bringToFront();
      await signOut(login, false);
      await page.bringToFront();
      await link(page, "התחברות בלשונית חדשה").waitFor();
    }
    stage = "updating the password in the email tab";
    const mail = await context.newPage();
    await mail.goto(reset);
    const password = randomUUID() + randomUUID();
    await mail.getByLabel("סיסמה חדשה", { exact: true }).fill(password);
    stage = "no invitation acceptance before password update";
    await page.bringToFront();
    await link(page, "המשך להזמנה").waitFor();
    await checkForgotPage();
    await login.bringToFront();
    await login.waitForURL(app + "/dashboard");
    assert.equal(accepts, 0);
    await mail.bringToFront();
    await mail.getByLabel("אישור הסיסמה החדשה", { exact: true }).fill(password);
    await button(mail, "עדכון סיסמה").click();
    await mail.waitForURL(app + "/dashboard");
    await mail.getByRole("navigation", { name: "ניווט באירוע" }).waitFor();
    stage = "waiting for an explicit return in the original tab";
    await page.bringToFront();
    const resume = link(page, "המשך להזמנה");
    await resume.waitFor();
    await checkForgotPage();
    assert.equal(accepts, 0);
    stage = "single acceptance and selection of the invited workspace";
    await resume.click();
    await page.waitForURL(app + "/dashboard");
    const picker = page.getByRole("combobox", { name: "בחירת Workspace" });
    await picker.waitFor();
    assert.ok((await picker.inputValue()) === event_id);
    await checkLayout(page);
    assert.equal(accepts, 1);
    console.log("PASS recovery in new tab, invitation privacy and single explicit acceptance");
  } finally {
    await context.close();
  }
}

try {
  const owner = await account();
  const member = await account();
  if (!process.argv.includes("--invitation-only")) {
    const returning = await account();
    const other = await account();
    for (const mobile of [false, true]) await protectedPages(mobile, returning, other);
  }
  await recoverInvitation(owner, member);
} catch {
  // Playwright and assertion error details can contain credentials, tokens or callback URLs.
  throw Error(engine.name() + " auth return failed at " + stage);
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
