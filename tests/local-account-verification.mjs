// With local-browser-qa.mjs running: node tests/local-account-verification.mjs <qa-dir> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Use the isolated local sync project");
const { app, API_URL, service, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage;

async function verify(person, scenario, invite, shared) {
  const restore = scenario === "restore";
  const stalled = scenario === "stalled";
  const suspended = scenario === "suspended";
  const join = scenario === "invitation";
  const logout = scenario === "logout";
  const mobile = join || logout || stalled;
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  context.setDefaultTimeout(8000);
  if (stalled) await context.clock.install();
  const page = await context.newPage();
  const button = (name) => page.getByRole("button", { name, exact: true });
  const failed = page.getByText("לא הצלחנו לאמת את פרטי החשבון", { exact: true });
  const target = join || restore ? "profiles" : "user_roles";
  let active = !restore,
    reads = 0,
    logins = 0,
    workspaces = 0,
    accepts = 0;
  const release = Promise.withResolvers();
  const retried = Promise.withResolvers();
  try {
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    await context.route("**/*", async (route) => {
      const req = route.request();
      const { origin, pathname, searchParams } = new URL(req.url());
      if (origin !== API_URL && origin !== app) return route.abort();
      if (origin !== API_URL) return route.continue();
      if (req.method() === "POST") {
        if (pathname === "/auth/v1/token") logins++;
        if (active && pathname.endsWith("/list_my_workspace_access")) workspaces++;
        if (pathname.endsWith("/accept_event_invitation")) accepts++;
      }
      if (
        active &&
        req.method() === "GET" &&
        pathname === "/rest/v1/" + target &&
        searchParams.get(target === "profiles" ? "id" : "user_id") === "eq." + person.id
      ) {
        reads++;
        if (scenario === "admin" && reads === 3) {
          return route.fulfill({ status: 500, json: { message: "temporary failure" } });
        }
        if (reads === 2) {
          retried.resolve();
          await release.promise;
        }
        if (reads === 1 || logout) {
          if (stalled) await release.promise;
          if (restore || scenario === "missing-role")
            return route.fulfill({ status: 200, json: [] });
          return route.fulfill({ status: 403, json: { message: "private-test-diagnostic" } });
        }
      }
      return route.continue();
    });
    stage = scenario + " login";
    await page.goto(app + (join ? "/workspace/join/" + invite.token : "/login"));
    await page.locator("input[type=email]").fill(person.email);
    await page.locator("input[type=password]").fill(person.password);
    const waiting = stalled
      ? page.waitForRequest(
          (r) => r.method() === "GET" && new URL(r.url()).pathname === "/rest/v1/" + target,
        )
      : null;
    await button("התחבר").click();
    if (waiting) {
      stage = "stalled initial verification";
      await waiting;
      await page.clock.fastForward(20_000);
      await failed.waitFor();
    }
    if (restore) {
      await page.waitForURL(app + "/dashboard");
      await page.getByLabel("בחירת Workspace").waitFor();
      active = true;
      await page.goto(app + "/guests");
    }
    if (suspended) {
      await page.waitForURL(app + "/login?reason=suspended");
      assert.equal(reads, 1);
      assert.equal(workspaces, 0);
      return;
    }
    stage = scenario + " before retry";
    await failed
      .or(page.getByRole("navigation", { name: "ניווט באירוע" }))
      .first()
      .waitFor();
    await page.waitForLoadState("networkidle");
    assert.equal(accepts, 0, "invitation consumed before retry");
    assert.equal(workspaces, 0, "workspace accessed before retry");
    await failed.waitFor();
    assert.equal(reads, 1);
    assert.equal(new URL(page.url()).pathname, restore ? "/guests" : "/login");
    assert.equal(await page.getByText(/ברוך הבא!|private-test-diagnostic/).count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.keyboard.press("Escape");
    assert.ok(await failed.isVisible());
    stage = scenario + " one retry";
    await button("בדיקה חוזרת").evaluate((b) => {
      b.click();
      b.click();
    });
    await Promise.race([retried.promise, page.waitForTimeout(4000)]);
    assert.equal(reads, 2);
    assert.equal(accepts, 0);
    assert.equal(workspaces, 0);
    release.resolve();
    if (logout) {
      await failed.waitFor();
      await button("התנתק").click();
      await failed.waitFor({ state: "hidden" });
      await page.goto(app + "/guests");
      await page.waitForURL(app + "/login");
      assert.equal(workspaces, 0);
    } else {
      const path = restore ? "/guests" : scenario === "admin" ? "/admin" : "/dashboard";
      await page.waitForURL(app + path);
      if (join) assert.ok((await page.getByLabel("בחירת Workspace").inputValue()) === shared);
    }
    assert.equal(accepts, join ? 1 : 0);
    assert.equal(logins, 1);
    assert.equal(reads, 2);
    if (scenario === "admin") {
      // Use the Vite app's client and the local Auth server. Never copy tokens into test code.
      async function refresh() {
        const roleRead = page.waitForResponse((r) => {
          const url = new URL(r.url());
          return (
            r.request().method() === "GET" &&
            url.origin === API_URL &&
            url.pathname === "/rest/v1/user_roles" &&
            url.searchParams.get("user_id") === "eq." + person.id
          );
        });
        const refreshed = await page.evaluate(async () => {
          const { supabase } = await import("/src/integrations/supabase/client.ts");
          const { error } = await supabase.auth.refreshSession();
          return !error;
        });
        assert.ok(refreshed);
        await roleRead;
        await page.waitForLoadState("networkidle");
      }
      stage = "transient background failure";
      await page.waitForLoadState("networkidle");
      await refresh();
      assert.equal(reads, 3);
      assert.equal(new URL(page.url()).pathname, "/admin");
      assert.equal(await failed.count(), 0);
      stage = "confirmed demotion";
      checked(
        await service
          .from("user_roles")
          .delete()
          .eq("user_id", person.id)
          .eq("role", "admin")
          .select("role")
          .single(),
        "demote",
      );
      await refresh();
      await page.waitForURL(app + "/dashboard");
      assert.equal(reads, 4);
    }
  } finally {
    release.resolve();
    await context.close();
  }
}

let admin;
try {
  const owner = await account();
  admin = await account();
  const member = await account(),
    paused = await account();
  const [{ event_id: shared }] = await owner.rpc("list_my_workspace_access");
  const [invite] = await owner.rpc("create_event_invitation", {
    _event_id: shared,
    _email: member.email,
    _role: "guest_manager",
  });
  checked(await service.from("user_roles").insert({ role: "admin", user_id: admin.id }), "admin");
  checked(
    await service
      .from("profiles")
      .update({ is_active: false })
      .eq("id", paused.id)
      .select("id")
      .single(),
    "suspend",
  );
  for (const scenario of [
    "stalled",
    "invitation",
    "admin",
    "restore",
    "missing-role",
    "logout",
    "suspended",
  ]) {
    await verify(
      scenario === "admin" ? admin : scenario === "suspended" ? paused : member,
      scenario,
      invite,
      shared,
    );
    console.log("PASS", scenario);
  }
} catch (error) {
  // Never log an invitation, password, account identifier or auth URL.
  console.error(
    "FAIL",
    stage,
    error.name,
    error.stack?.match(/local-account-verification\.mjs:\d+/)?.[0],
    error.code === "ERR_ASSERTION" && typeof error.actual === "number" ? error.actual : "",
  );
  process.exitCode = 1;
} finally {
  try {
    await browser.close();
    if (admin)
      checked(
        await service.from("user_roles").delete().eq("user_id", admin.id).eq("role", "admin"),
        "remove role",
      );
  } finally {
    await cleanupAccounts();
  }
}
