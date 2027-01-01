// Run against the disposable local sync stack with admin-actions and local-browser-qa.mjs.
// node tests/local-account-refresh.mjs <qa-dir> [playwright-root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Use the isolated local sync project");
const { app, API_URL, service, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
let stage = "local accounts";

async function run(actor, other, scenario) {
  const demote = scenario === "demotion";
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  await context.clock.install();
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  let mode = "login";
  let checks = 0,
    roles = 0,
    logins = 0,
    logouts = 0,
    workspaceReads = 0;
  const picker = page.getByLabel("בחירת Workspace");
  const heading = page.getByRole("heading", { name: "ניהול משתמשים", exact: true });
  const release = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  let selectedEvent;
  try {
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.route("**/*", async (route) => {
      const req = route.request();
      const { origin, pathname, searchParams } = new URL(req.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL) return route.abort();
      if (req.method() === "POST") {
        if (pathname === "/auth/v1/token") logins++;
        if (pathname === "/auth/v1/logout") logouts++;
        if (pathname.endsWith("/list_my_workspace_access")) {
          workspaceReads++;
          if (mode !== "login")
            return route.fulfill({ status: 500, json: { message: "workspace offline" } });
        }
      }
      if (req.method() === "GET") {
        const mine = (key) => searchParams.get(key) === "eq." + actor.id;
        if (pathname === "/rest/v1/profiles" && mine("id")) {
          checks++;
          if (mode === "revoked" && demote) await delayed.promise;
          if (mode === "offline") await release.promise;
          if (mode === "offline" || (demote && mode === "revoked"))
            return route.fulfill({ status: 500, json: { message: "profile offline" } });
        }
        if (pathname === "/rest/v1/user_roles" && mine("user_id")) {
          roles++;
          if (mode === "revoked" && !demote) await delayed.promise;
          if (mode === "offline" || (!demote && mode === "revoked"))
            return route.fulfill({ status: 500, json: { message: "roles offline" } });
        }
      }
      return route.continue();
    });
    stage = scenario + " login";
    await page.goto(app + "/login");
    await page.locator("input[type=email]").fill(actor.email);
    await page.locator("input[type=password]").fill(actor.password);
    await page.getByRole("button", { name: "התחבר", exact: true }).click();
    const start = app + (demote ? "/admin" : "/dashboard");
    await page.waitForURL(start);
    stage = scenario + " initial access";
    if (demote) {
      await heading.waitFor();
      await page.getByText(other.email, { exact: true }).filter({ visible: true }).waitFor();
      const [{ event_id }] = await other.rpc("list_my_workspace_access");
      selectedEvent = event_id;
      await picker.selectOption(event_id);
      assert.equal(await picker.inputValue(), event_id);
    } else {
      await page.getByRole("heading", { name: "פירוט ההוצאות" }).waitFor();
    }
    await page.waitForLoadState("networkidle");
    stage = scenario + " one pending check across two visible cycles";
    mode = "offline";
    const request = page.waitForRequest(
      (r) => r.method() === "GET" && new URL(r.url()).pathname === "/rest/v1/profiles",
    );
    await page.clock.fastForward(61_000);
    await request;
    await page.clock.fastForward(61_000);
    release.resolve();
    await page.waitForLoadState("networkidle");
    stage = scenario + " transient verification failure";
    assert.deepEqual({ checks, roles }, { checks: 2, roles: 2 });
    assert.equal(page.url(), start);
    assert.equal(await page.getByText("לא הצלחנו לאמת את פרטי החשבון").count(), 0);
    assert.equal(logouts, 0);
    if (demote) assert.equal(await picker.inputValue(), selectedEvent);
    stage = scenario + " external change";
    if (demote) {
      checked(
        await service
          .from("user_roles")
          .delete()
          .eq("user_id", actor.id)
          .eq("role", "admin")
          .select("role")
          .single(),
        "demote",
      );
      const denied = await actor.client.functions.invoke("admin-actions", {
        body: { action: "list_users" },
      });
      assert.equal(denied.error?.context?.status, 403);
    } else {
      checked(
        await service
          .from("profiles")
          .update({ is_active: false })
          .eq("id", actor.id)
          .select("id")
          .single(),
        "suspend",
      );
      assert.deepEqual(await actor.rpc("list_my_workspace_access"), []);
    }
    stage = scenario + " active tab after server revocation";
    mode = "revoked";
    // Stay on the same tab, with the original token and no focus or input events.
    const decisive = page.waitForResponse((response) => {
      const { origin, pathname, searchParams } = new URL(response.url());
      return (
        response.ok() &&
        response.request().method() === "GET" &&
        origin === API_URL &&
        pathname === "/rest/v1/" + (demote ? "user_roles" : "profiles") &&
        searchParams.get(demote ? "user_id" : "id") === "eq." + actor.id
      );
    });
    await page.clock.fastForward(61_000);
    await decisive;
    assert.ok(workspaceReads >= 2, "the visible tab reached a refresh cycle");
    if (demote) {
      await page.waitForURL(app + "/dashboard");
      await page.getByRole("navigation", { name: "ניווט באירוע" }).waitFor();
      assert.equal(await heading.count(), 0);
      assert.equal(await page.getByText(other.email, { exact: true }).count(), 0);
      stage = "discard admin-only workspaces even with the list unavailable";
      assert.equal(await picker.count(), 0);
      await page.getByRole("heading", { name: "פירוט ההוצאות" }).waitFor();
      delayed.resolve();
      await page.waitForLoadState("networkidle");
      assert.equal(page.url(), app + "/dashboard");
      assert.equal(await picker.count(), 0);
      assert.equal(logouts, 0);
    } else {
      await page.waitForURL(app + "/login?reason=suspended");
      await page.getByText(/החשבון שלך הושהה/).waitFor();
      assert.equal(logouts, 1);
    }
    assert.deepEqual({ checks, roles, logins }, { checks: 3, roles: 3, logins: 1 });
    console.log("PASS", scenario, "without token refresh", browser.browserType().name());
  } finally {
    delayed.resolve();
    release.resolve();
    await context.close();
  }
}

let admin;
try {
  admin = await account();
  const member = await account();
  checked(await service.from("user_roles").insert({ user_id: admin.id, role: "admin" }), "grant");
  await run(admin, member, "demotion");
  await run(member, admin, "suspension");
} catch (error) {
  // Do not log browser traces, credentials, request bodies or identifiers.
  console.error(
    "FAIL",
    stage,
    error.name,
    error.stack?.match(/local-account-refresh\.mjs:\d+/)?.[0],
  );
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
