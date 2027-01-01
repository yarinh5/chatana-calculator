// Start tests/local-browser-qa.mjs on wedding-os-qa-auth, then run:
// node tests/local-workspace-recovery.mjs <stack directory> [Playwright package root] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, service, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(true);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  serviceWorkers: "block",
  reducedMotion: "reduce",
});
const page = await context.newPage();
page.setDefaultTimeout(9000);
const rpc = API_URL + "/rest/v1/rpc/list_my_workspace_access";
const picker = page.getByRole("combobox", { name: "בחירת Workspace" });
const retry = page.getByRole("button", { name: "נסה שוב", exact: true });
const overview = page.getByRole("region", { name: "סקירת האירוע", exact: true });
let stage = "setup";
let reads = 0;
let failure = null;
let release = Promise.withResolvers();
let sharedSnapshot = false;
let errors = 0;

try {
  const owner = await account();
  const actor = await account();
  const [{ event_id: other }] = await owner.rpc("list_my_workspace_access");
  const [{ event_id: personal }] = await actor.rpc("list_my_workspace_access");
  const grant = async () =>
    checked(
      await service.from("event_members").insert({
        event_id: other,
        user_id: actor.id,
        role: "guest_manager",
      }),
      "membership",
    );
  const revoke = async () =>
    checked(
      await service
        .from("event_members")
        .delete()
        .eq("event_id", other)
        .eq("user_id", actor.id)
        .select("event_id")
        .single(),
      "remove membership",
    );
  await grant();
  await page.clock.install();
  page.on("pageerror", () => errors++);
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  await context.route("**/*", async (route) => {
    const req = route.request();
    if (![API_URL, app].includes(new URL(req.url()).origin)) return route.abort();
    if (req.method() === "POST" && req.url() === rpc) {
      reads++;
      if (failure === "refused") return route.abort("failed");
      if (failure === "stall") {
        const wait = release.promise;
        const response = await route.fetch({ maxRedirects: 0 });
        assert.ok(response.ok());
        sharedSnapshot = (await response.json()).some((row) => row.event_id === other);
        // Let the real response arrive only after the client has stopped waiting.
        await wait;
        return route.fulfill({ response });
      }
    }
    return route.continue();
  });

  stage = "login";
  await page.goto(app + "/login");
  const login = async () => {
    await page.locator("input[type=email]").fill(actor.email);
    await page.locator("input[type=password]").fill(actor.password);
    await page.getByRole("button", { name: "התחבר", exact: true }).click();
    await page.waitForURL(app + "/dashboard");
  };
  await login();
  stage = "personal workspace";
  await overview.waitFor();
  assert.ok((await picker.inputValue()) === personal);

  stage = "sign out and revoke shared event";
  await page.getByRole("button", { name: "תפריט", exact: true }).tap();
  await page.getByRole("menuitem", { name: "התנתק", exact: true }).tap();
  await page.waitForURL(app + "/login");
  await revoke();
  failure = "stall";
  const restored = page.waitForRequest((req) => req.method() === "POST" && req.url() === rpc);
  await login();
  await restored;
  stage = "no stale membership during new sign-in";
  await page.clock.fastForward(2000);
  await page.waitForTimeout(250);
  if (
    await picker
      .locator("option")
      .evaluateAll((rows, id) => rows.some((o) => o.value === id), other)
  ) {
    stage = "revoked workspace still offered after new sign-in";
    throw Error("stale workspace");
  }
  assert.equal(await picker.count(), 0);
  assert.equal(await overview.count(), 0);
  stage = "restore verified personal event";
  failure = null;
  release.resolve();
  await overview.waitFor();
  assert.equal(await picker.count(), 0);
  console.log("PASS new login waits for current permissions after revocation");
  await grant();

  for (const [path, ready] of [
    ["dashboard", overview],
    ["guests", page.getByRole("heading", { name: "רשימת המוזמנים", exact: true })],
    ["tasks", page.getByRole("heading", { name: "משימות וציר זמן" })],
    ["seating", page.getByRole("heading", { name: "סקיצת האולם" })],
    ["transport", page.getByRole("heading", { name: "ניהול הסעות" })],
    ["notifications", page.getByRole("heading", { name: "מרכז התראות" })],
    ["scenarios", page.getByText("מקור: שיעור הגעה צפוי בהגדרות האירוע", { exact: true }).first()],
  ]) {
    stage = path + " initial recovery";
    const before = reads;
    failure = path === "guests" ? "refused" : "stall";
    release = Promise.withResolvers();
    const first = page.waitForRequest((req) => req.method() === "POST" && req.url() === rpc);
    await page.goto(app + "/" + path);
    await first;
    if (failure === "stall") await page.clock.fastForward(16_000);
    await retry.waitFor({ timeout: failure === "stall" ? 2500 : 11000 });
    assert.equal(await picker.count(), 0);
    assert.equal(await ready.count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    stage = path + " retry reads workspace list";
    failure = null;
    await retry.tap();
    await ready.waitFor({ timeout: 5000 });
    assert.ok((await picker.inputValue()) === personal);
    release.resolve();
    assert.equal(reads - before, 2);
    console.log("PASS initial workspace recovery", path);
  }

  stage = "explicit retry while offline";
  const beforeOffline = reads;
  failure = "refused";
  await page.goto(app + "/dashboard");
  await retry.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  // Wait for a complete attempt, not the still-visible button from the first failure.
  failure = "stall";
  release = Promise.withResolvers();
  const attempt = page.waitForRequest((req) => req.method() === "POST" && req.url() === rpc);
  await retry.tap();
  await attempt;
  await retry.waitFor({ state: "detached" });
  await page.clock.fastForward(16_000);
  await retry.waitFor();
  release.resolve();
  assert.equal(reads - beforeOffline, 2);
  stage = "refresh on reconnect";
  failure = null;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await overview.waitFor();
  assert.equal(reads - beforeOffline, 3);
  console.log("PASS explicit retry during disconnection and recovery on reconnect");

  stage = "blocked background refresh";
  const refresh = page.waitForRequest((req) => req.method() === "POST" && req.url() === rpc);
  failure = "stall";
  sharedSnapshot = false;
  release = Promise.withResolvers();
  await page.clock.fastForward(61_000);
  await refresh;
  const until = Date.now() + 4000;
  while (!sharedSnapshot && Date.now() < until) await page.waitForTimeout(25);
  assert.ok(sharedSnapshot);
  await page.clock.fastForward(16_000);
  assert.ok(await overview.isVisible());
  assert.ok((await picker.inputValue()) === personal);
  assert.equal(await retry.count(), 0);
  stage = "next refresh removes revoked event";
  await revoke();
  failure = null;
  await page.clock.fastForward(61_000);
  await picker.waitFor({ state: "detached" });
  release.resolve();
  await page.waitForTimeout(250);
  assert.equal(await picker.count(), 0);
  assert.ok(await overview.isVisible());
  assert.equal(errors, 0);
  console.log("PASS cached workspace survives interruption, then revoked access disappears");
} catch {
  throw Error("Workspace recovery failed at " + stage + " (list reads=" + reads + ")");
} finally {
  release.resolve();
  await browser.close();
  await cleanupAccounts();
}
