// With tests/local-browser-qa.mjs running on wedding-os-qa-auth (Mailpit):
// node tests/local-confirmation-resend.mjs <QA directory> [Playwright package root] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (process.env.DEBUG || process.env.PWDEBUG) throw Error("Disable browser debug logging");
const {
  API_URL,
  app,
  service,
  account,
  created,
  checked,
  readLink,
  cleanupAccounts,
  chromium,
  webkit,
} = localAuthFixture(true);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const email = "qa-confirm-resend-" + randomUUID() + "@example.test";
const password = randomUUID() + randomUUID();
const release = Promise.withResolvers();
let stage = "local invitation";
let resends = 0;
let accepts = 0;
let fromLogin = 0;

try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const { user } = checked(
    await service.auth.admin.createUser({ email, password, email_confirm: false }),
    "create unconfirmed member",
  );
  created.push(user.id);
  assert.ok(!user.email_confirmed_at);
  const [{ token }] = await owner.rpc("create_event_invitation", {
    _event_id: event_id,
    _email: email,
    _role: "guest_manager",
  });
  const path = "/workspace/join/" + token;
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(10000);
  const login = await context.newPage();
  const resend = login.getByRole("button", { name: "שלחו שוב את מייל האימות", exact: true });
  const receipt = login.getByRole("status").filter({ hasText: "הבקשה התקבלה" });
  const isResend = (req) =>
    req.method() === "POST" && new URL(req.url()).pathname === "/auth/v1/resend";
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== app && url.origin !== API_URL) return route.abort();
    if (request.method() === "POST" && url.pathname === "/rest/v1/rpc/accept_event_invitation") {
      accepts++;
      if (request.frame().page() === login) fromLogin++;
    }
    if (!isResend(request)) return route.continue();
    resends++;
    if (resends === 1) {
      return route.fulfill({
        status: 429,
        headers: { "access-control-allow-origin": app },
        json: { code: "over_email_send_rate_limit", message: "Email rate limit exceeded" },
      });
    }
    if (resends > 2) return route.abort();
    // A real Auth request goes to Mailpit. Hold the response until the UI is checked.
    const response = await route.fetch({ maxRedirects: 0 });
    await release.promise;
    return route.fulfill({ response });
  });

  async function signIn() {
    await login.locator('input[type="email"]').fill(email);
    assert.ok(new URL(login.url()).searchParams.get("redirect") === path);
    await login.locator('input[type="password"]').fill(password);
    await login.getByRole("button", { name: "התחבר", exact: true }).click();
    await login.getByRole("heading", { name: "בדקו את המייל", exact: true }).waitFor();
    await login.waitForURL(app + "/login");
    await resend.waitFor();
    assert.ok(await resend.isEnabled());
    assert.ok(
      await login.evaluate(
        (secret) => !JSON.stringify([history.state, localStorage, sessionStorage]).includes(secret),
        token,
      ),
    );
    assert.equal(accepts, 0);
  }

  stage = "unconfirmed login without automatic resend";
  await login.goto(app + path);
  await signIn();
  assert.equal(resends, 0);
  stage = "rate limit without a false confirmation";
  await resend.click();
  await login.getByRole("alert").filter({ hasText: "התקבלו בקשות רבות" }).waitFor();
  assert.equal(await receipt.count(), 0);
  assert.equal(resends, 1);
  stage = "back to sign-in with the same invitation";
  await login.getByRole("link", { name: "חזרה להתחברות", exact: true }).click();
  await signIn();
  assert.equal(resends, 1);

  stage = "single resend on double click";
  const [sent] = await Promise.all([
    login.waitForRequest(isResend),
    resend.evaluate((button) => {
      button.click();
      button.click();
    }),
  ]);
  stage = "local mail and matching return address";
  // readLink removes the exact fixture message in its own finally block.
  const link = await readLink(email, path);
  assert.ok(sent.postDataJSON().email === email && sent.postDataJSON().type === "signup");
  assert.ok(!sent.postData().includes(password));
  assert.equal(resends, 2);
  assert.equal(accepts, 0);
  assert.equal(await receipt.count(), 0);
  release.resolve();
  stage = "receipt after Auth response";
  await receipt.waitFor();
  assert.ok(await login.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  stage = "single invitation acceptance in the email tab";
  const mail = await context.newPage();
  await mail.goto(link);
  await mail.waitForURL(app + "/dashboard");
  const picker = mail.getByRole("combobox", { name: "בחירת Workspace" });
  await picker.waitFor();
  assert.ok((await picker.inputValue()) === event_id);
  await login.bringToFront();
  await login.getByRole("heading", { name: "כתובת המייל אומתה", exact: true }).waitFor();
  assert.equal(await resend.count(), 0);
  assert.equal(fromLogin, 0);
  assert.equal(accepts, 1);
  assert.equal(resends, 2);
  console.log(
    "PASS",
    mobile ? "WebKit mobile" : "Chromium desktop",
    "429, explicit resend, single acceptance in new tab",
  );
} catch {
  // Browser failures can contain credentials, callback URLs and invitation tokens.
  throw Error(
    "Confirmation resend failed at " +
      stage +
      " (requests=" +
      resends +
      ", accepts=" +
      accepts +
      ")",
  );
} finally {
  release.resolve();
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
