// With tests/local-browser-qa.mjs running against wedding-os-qa-auth:
// node tests/local-password-recovery.mjs <QA directory> [Playwright package root] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, readLink, chromium, webkit, cleanupAccounts } =
  localAuthFixture(true);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage = "starting";
const submitTwice = (form) => {
  form.requestSubmit();
  form.requestSubmit();
};
const reset = "/reset-password";
const auth = API_URL + "/auth/v1";
async function signIn(page, user) {
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(user.email);
  await page.locator("input[type=password]").fill(user.password);
  await page.getByRole("button", { name: "התחבר", exact: true }).click();
  await page.waitForURL(app + "/dashboard");
}

async function logout(page) {
  await page.goto(app + "/dashboard");
  await page.getByRole("button", { name: "התנתק", exact: true }).click();
  await page.waitForURL(app + "/login");
}

async function recovery(browser, scenario) {
  const switchUser = scenario === "session switch";
  const target = await account();
  const other = await account();
  const context = await browser.newContext({
    viewport: switchUser ? { width: 1280, height: 860 } : { width: 390, height: 844 },
    isMobile: !switchUser,
    hasTouch: !switchUser,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(9500);
  const page = await context.newPage();
  let writes = 0;
  let recoveries = 0;
  const releaseRequest = Promise.withResolvers();
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  await context.route("**/*", async (route) => {
    const req = route.request();
    if (![app, API_URL].includes(new URL(req.url()).origin)) return route.abort();
    if (new URL(req.url()).pathname === "/auth/v1/recover" && req.method() === "POST") {
      recoveries++;
      await releaseRequest.promise;
    }
    if (req.url() === auth + "/user" && req.method() === "PUT") writes++;
    return route.continue();
  });
  try {
    stage = "requesting local reset";
    await page.goto(app + "/forgot-password");
    await page.locator("input[type=email]").fill(target.email);
    const started = page.waitForRequest(
      (req) => new URL(req.url()).pathname === "/auth/v1/recover" && req.method() === "POST",
    );
    await page.locator("form").evaluate(submitTwice);
    await started;
    const input = page.locator("input[type=email]");
    if (await input.isEditable()) await input.fill(other.email);
    releaseRequest.resolve();
    await input.waitFor({ state: "detached" });
    const link = await readLink(target.email, reset);
    stage = "receipt reflects requested account";
    assert.equal(recoveries, 1);
    assert.ok((await page.getByRole("status").innerText()).includes(target.email));
    assert.ok(!(await page.locator("body").innerText()).includes(other.email));
    stage = "request layout";
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    stage = "opening recovery, " + scenario;
    if (scenario !== "signed out") await signIn(page, other);
    const stale = await context.newPage();
    await stale.goto(app + reset);
    await stale.getByRole("link", { name: "בקשת קישור חדש" }).waitFor();
    await page.bringToFront();
    await page.goto(link);
    const fields = page.locator("input[type=password]");
    await fields.first().waitFor();
    assert.ok(new URL(page.url()).pathname === reset && !new URL(page.url()).hash);
    await page.getByText(target.email, { exact: true }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await stale.locator("input[type=password]").count(), 0);
    await stale.close();
    const replacement = randomUUID() + randomUUID();
    await fields.first().fill(replacement);
    await fields.last().fill(replacement);
    if (switchUser) {
      stage = "changing signed in account in another tab";
      const second = await context.newPage();
      await logout(second);
      await signIn(second, other);
      await page.bringToFront();
    } else {
      stage = "mismatched confirmation";
      await fields.last().fill("not the same");
      await page.locator("button[type=submit]").click();
      await page.getByText("הסיסמאות אינן תואמות").waitFor();
      assert.equal(writes, 0);
      stage = "same password refused by local Auth";
      await fields.first().fill(target.password);
      await fields.last().fill(target.password);
      await page.locator("button[type=submit]").click();
      await page.getByText("בחרו סיסמה שונה מהסיסמה הנוכחית").waitFor();
      assert.ok(await fields.first().isEditable());
      assert.equal(writes, 1);
      stage = "saving new password";
      await fields.first().fill(replacement);
      await fields.last().fill(replacement);
      await page.locator("form").evaluate(submitTwice);
      await page.waitForURL(app + "/dashboard");
      assert.equal(writes, 2);
      const updated = await target.client.auth.signInWithPassword({
        email: target.email,
        password: replacement,
      });
      assert.ok(!updated.error && updated.data.user.id === target.id);
      stage = "reusing consumed mail link while signed in";
      await page.goto(link);
      await page.locator("h1").waitFor();
    }
    stage = switchUser ? "stale reset form after account switch" : "replayed link reset form";
    await page.getByRole("link", { name: "בקשת קישור חדש" }).waitFor();
    assert.equal(await fields.count(), 0);
    await page.goto(app + reset);
    stage = "direct page without a link";
    await page.getByRole("link", { name: "בקשת קישור חדש" }).waitFor();
    assert.equal(await fields.count(), 0);
    assert.equal(writes, switchUser ? 0 : 2);
    await page.getByRole("link", { name: "בקשת קישור חדש" }).click();
    await page.waitForURL(app + "/forgot-password");
    await page.getByLabel("כתובת מייל").waitFor();
    const original = await other.client.auth.signInWithPassword({
      email: other.email,
      password: other.password,
    });
    assert.ok(!original.error && original.data.user.id === other.id);
    console.log("PASS", scenario, recoveries, "recovery request,", writes, "PUT requests");
  } catch {
    throw Error(
      "Failed at " +
        stage +
        " (password fields=" +
        (await page.locator("input[type=password]").count()) +
        ", writes=" +
        writes +
        ")",
    );
  } finally {
    releaseRequest.resolve();
    await context.close();
  }
}
try {
  for (const scenario of ["signed out", "existing account", "session switch"])
    await recovery(browser, scenario);
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
