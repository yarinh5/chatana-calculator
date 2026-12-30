// Run tests/local-browser-qa.mjs, then node tests/local-logout-recovery.mjs <qa-dir> [Playwright root] --realtime [--webkit].
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Use the isolated local sync project");
const { app, API_URL, service, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage;

async function exercise(person, shared, mobile, scenario, nextAccount) {
  const suspended = scenario === "suspended";
  const switching = scenario === "switch";
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  context.setDefaultTimeout(7000);
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const retry = Promise.withResolvers();
  let calls = 0,
    allow = false;
  const button = (name) => page.getByRole("button", { name, exact: true });
  const switcher = page.getByLabel("בחירת Workspace");
  const selection = () =>
    page.evaluate((id) => localStorage.getItem("wb-active-workspace:" + id), person.id);
  const failure = page.getByRole("alert").filter({ hasText: /ההתנתקות נכשלה/ });
  const nav = page.getByRole("navigation", { name: "ניווט באירוע" });
  async function logoutControl(tab = page) {
    if (mobile) await tab.getByRole("button", { name: "תפריט", exact: true }).click();
    return tab.getByRole(mobile ? "menuitem" : "button", { name: "התנתק", exact: true });
  }
  try {
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    await context.route("**/*", async (route) => {
      const req = route.request();
      const { origin, pathname } = new URL(req.url());
      if (origin !== API_URL && origin !== app) return route.abort();
      if (origin !== API_URL || pathname !== "/auth/v1/logout" || req.method() !== "POST")
        return route.continue();
      calls++;
      if (calls === 1) {
        arrived.resolve();
        await release.promise;
        return route.fulfill({ status: 429, json: { message: "simulated QA refusal" } });
      }
      // A broken automatic suspension redirect must never spin in the test.
      if (!allow) {
        retry.resolve("automatic");
        return;
      }
      return route.continue();
    });
    stage = "login";
    await page.goto(app + "/login");
    await page.evaluate(
      ({ id, suspended }) => {
        localStorage.setItem("wb-active-workspace:unrelated", "other");
        if (suspended) localStorage.setItem("wb-active-workspace:" + id, "previous");
      },
      { id: person.id, suspended },
    );
    await page.locator("input[type=email]").fill(person.email);
    await page.locator("input[type=password]").fill(person.password);
    await button("התחבר").click();
    if (!suspended) {
      await page.waitForURL(app + "/dashboard");
      await switcher.selectOption(shared);
      await page.goto(app + "/" + (switching ? "pricing" : scenario));
      await nav.waitFor();
      await switcher.waitFor();
      assert.ok((await switcher.inputValue()) === shared && (await selection()) === shared);
      await (await logoutControl()).click();
    }
    stage = "logout started";
    await Promise.race([arrived.promise, page.waitForTimeout(6000)]);
    assert.equal(calls, 1);
    if (!suspended) {
      stage = "workspace while request pending";
      await page.evaluate(
        () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
      );
      assert.ok((await selection()) === shared && (await switcher.inputValue()) === shared);
      const pending = await logoutControl();
      await pending.waitFor();
      assert.ok(await pending.isDisabled());
      if (mobile) await page.keyboard.press("Escape");
    }
    if (switching) {
      stage = "other tab signs out and changes account before first logout fails";
      allow = true;
      const control = await context.newPage();
      await control.goto(app + "/pricing");
      await control.getByLabel("בחירת Workspace").waitFor();
      await (await logoutControl(control)).click();
      await nav.waitFor({ state: "hidden" });
      await control.waitForURL(app + "/login");
      await control.locator("input[type=email]").fill(nextAccount.email);
      await control.locator("input[type=password]").fill(nextAccount.password);
      await control.getByRole("button", { name: "התחבר", exact: true }).click();
      await control.waitForURL(app + "/dashboard");
      await nav.waitFor();
      await page.waitForFunction(
        (id) => !!localStorage.getItem("wb-active-workspace:" + id),
        nextAccount.id,
      );
      stage = "late denial must not affect new account";
      const rejected = page.waitForResponse(
        (r) => r.status() === 429 && new URL(r.url()).pathname === "/auth/v1/logout",
      );
      release.resolve();
      await rejected;
      await page.waitForLoadState("networkidle");
      assert.equal(calls, 2);
      assert.equal(await failure.count(), 0);
      assert.equal(await selection(), null);
      assert.equal(page.url(), app + "/pricing");
      assert.ok(await nav.isVisible());
      assert.ok(await (await logoutControl()).isEnabled());
      return;
    }
    stage = "show failure without navigation or a second automatic logout";
    release.resolve();
    const result = await Promise.race([
      retry.promise,
      failure.waitFor({ timeout: 3500 }).then(() => "message"),
    ]);
    assert.equal(result, "message");
    assert.equal(calls, 1);
    if (suspended) {
      await page
        .getByText(/החשבון שלך הושהה/)
        .first()
        .waitFor();
      assert.equal(await nav.count(), 0);
      assert.equal(await button("התחבר").count(), 0);
    } else {
      assert.ok(page.url() === app + "/" + scenario);
      assert.ok((await selection()) === shared && (await switcher.inputValue()) === shared);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    stage = "one explicit retry and cleanup";
    allow = true;
    await button("נסו להתנתק שוב").evaluate((el) => {
      el.click();
      el.click();
    });
    await page.waitForURL(app + "/login" + (suspended ? "?reason=suspended" : ""));
    await button("התחבר").waitFor();
    assert.equal(calls, 2);
    assert.equal(await selection(), null);
    assert.equal(
      await page.evaluate(() => localStorage.getItem("wb-active-workspace:unrelated")),
      "other",
    );
    assert.equal(await failure.count(), 0);
    await page.goto(app + "/dashboard");
    await page.waitForURL(app + "/login");
    assert.equal(await nav.count(), 0);
  } finally {
    release.resolve();
    await context.close();
  }
}

try {
  const host = await account(),
    member = await account(),
    paused = await account();
  const [{ event_id: shared }] = await host.rpc("list_my_workspace_access");
  checked(
    await service
      .from("event_members")
      .insert({ event_id: shared, user_id: member.id, role: "guest_manager" }),
    "share",
  );
  checked(
    await service
      .from("profiles")
      .update({ is_active: false })
      .eq("id", paused.id)
      .select("id")
      .single(),
    "suspend",
  );
  for (const mobile of [false, true]) {
    for (const scenario of ["suspended", "guests", "pricing", "switch"]) {
      const mode = mobile ? "mobile" : "desktop";
      try {
        await exercise(scenario === "suspended" ? paused : member, shared, mobile, scenario, host);
        console.log("PASS", mode, scenario, "rejected logout, guarded retry and cleanup");
      } catch (error) {
        console.error(
          "FAIL",
          mode,
          scenario,
          stage,
          error.name,
          error.stack?.match(/local-logout-recovery\.mjs:\d+/)?.[0],
        );
        process.exitCode = 1;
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
