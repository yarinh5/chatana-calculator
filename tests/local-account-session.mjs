// Start tests/local-browser-qa.mjs first. Both accounts and all responses are local.
// node tests/local-account-session.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, chromium, service, checked, cleanupAccounts } =
  localAuthFixture(false);
const browser = await chromium.launch();
const nav = (page) => page.getByRole("navigation", { name: "ניווט באירוע" });
const identity = (page, name) => nav(page).getByText(name, { exact: true });
const render = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
let stage = "local accounts";

async function login(page, user) {
  await page.locator("input[type=email]").fill(user.email);
  await page.locator("input[type=password]").fill(user.password);
  await page.getByRole("button", { name: "התחבר", exact: true }).click();
}

async function profile(user, fields) {
  checked(
    await service.from("profiles").update(fields).eq("id", user.id).select("id").single(),
    "profile",
  );
}

async function isolatedBrowser() {
  const context = await browser.newContext({
    viewport: { width: 1560, height: 900 },
    serviceWorkers: "block",
  });
  context.setDefaultTimeout(10000);
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  return context;
}

async function until(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("Local read timed out")), 10000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function switchAccount(admin, member, suspended) {
  const context = await isolatedBrowser();
  const control = await context.newPage();
  const slow = await context.newPage();
  const release = Promise.withResolvers();
  const loginRead = Promise.withResolvers();
  const allowLogin = Promise.withResolvers();
  const captured = { profiles: Promise.withResolvers(), user_roles: Promise.withResolvers() };
  const counts = { profiles: 0, user_roles: 0 };
  let logouts = 0;
  try {
    context.on("request", (r) => {
      const { origin, pathname } = new URL(r.url());
      if (r.method() === "POST" && origin === API_URL && pathname === "/auth/v1/logout") logouts++;
    });
    await control.route(API_URL + "/rest/v1/user_roles?*", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch({ maxRedirects: 0 });
      loginRead.resolve();
      await allowLogin.promise;
      return route.fulfill({ response });
    });
    await slow.route(API_URL + "/rest/v1/**", async (route) => {
      const request = route.request();
      const { pathname, searchParams } = new URL(request.url());
      const key = pathname.split("/").pop();
      if (
        request.method() !== "GET" ||
        !Object.hasOwn(captured, key) ||
        searchParams.get(key === "profiles" ? "id" : "user_id") !== "eq." + admin.id
      )
        return route.continue();
      counts[key]++;
      // Delay the actual server responses. Do not replace a profile or role in the browser.
      const response = await route.fetch({ maxRedirects: 0 });
      captured[key].resolve(await response.json());
      await release.promise;
      return route.fulfill({ response });
    });

    stage = "admin route waits for role";
    await control.goto(app + "/login");
    await login(control, admin);
    await until(loginRead.promise);
    await render(control);
    assert.ok(control.url() === app + "/login");
    allowLogin.resolve();
    await control.waitForURL(app + "/admin");
    await identity(control, "מנהל קודם").waitFor();

    stage = "capture previous account";
    if (suspended) {
      // Keep the control tab off account routes during the temporary suspension.
      await control.goto(app + "/rsvp/invalid");
      await control.waitForLoadState("networkidle");
      await profile(admin, { is_active: false });
    }
    await slow.goto(app + (suspended ? "/dashboard" : "/pricing"));
    const [profiles, roles] = await Promise.all(
      Object.values(captured).map((v) => until(v.promise)),
    );
    assert.equal((profiles[0] ?? profiles).is_active, !suspended);
    assert.ok(roles.some((row) => row.role === "admin"));
    await render(slow);
    assert.deepEqual(counts, { profiles: 1, user_roles: 1 });
    if (suspended) {
      await profile(admin, { is_active: true });
      await control.goto(app + "/dashboard");
      await identity(control, "מנהל קודם").waitFor();
    }

    stage = "logout and sign in before the old response";
    await control.getByRole("button", { name: "התנתק", exact: true }).click();
    await control.waitForURL(app + "/login");
    if (suspended) await slow.waitForURL(app + "/login");
    else await nav(slow).waitFor({ state: "hidden" });
    await login(control, member);
    await identity(control, "חשבון חדש").waitFor();
    await identity(slow, "חשבון חדש").waitFor();

    stage = "late response must not affect the new account";
    release.resolve();
    await slow.waitForLoadState("networkidle");
    await render(slow);
    assert.equal(logouts, 1);
    assert.equal(await identity(slow, "מנהל קודם").count(), 0);
    assert.equal(await nav(slow).locator('a[href="/admin"]').count(), 0);
    assert.ok(await identity(slow, "חשבון חדש").isVisible());
    console.log(
      "PASS one profile and role on restore, stale",
      suspended ? "suspension" : "admin",
      "ignored",
    );
  } finally {
    release.resolve();
    allowLogin.resolve();
    await context.close();
  }
}

let admin;
try {
  admin = await account();
  const member = await account();
  checked(
    await service.from("user_roles").insert({ role: "admin", user_id: admin.id }),
    "local admin",
  );
  await profile(admin, { full_name: "מנהל קודם" });
  await profile(member, { full_name: "חשבון חדש" });
  await switchAccount(admin, member, false);
  await switchAccount(admin, member, true);

  stage = "active suspension";
  await profile(member, { is_active: false });
  const context = await isolatedBrowser();
  const page = await context.newPage();
  await page.goto(app + "/login");
  await login(page, member);
  await page.waitForURL(app + "/login?reason=suspended");
  await page.getByText(/החשבון שלך הושהה/).waitFor();
  await page.goto(app + "/dashboard");
  await page.waitForURL(app + "/login");
  console.log("PASS the currently suspended user is signed out");
} catch {
  // Keep credentials and account details out of test logs.
  console.error("Local session check failed at", stage);
  process.exitCode = 1;
} finally {
  try {
    await browser.close();
    if (admin)
      checked(
        await service.from("user_roles").delete().eq("user_id", admin.id).eq("role", "admin"),
        "remove local role",
      );
  } finally {
    await cleanupAccounts();
  }
}
