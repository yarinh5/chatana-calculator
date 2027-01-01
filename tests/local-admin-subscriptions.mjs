// local-browser-qa.mjs + admin-actions on wedding-os-qa-sync, with no external auth or mail.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";
import { stall } from "./local-request-stall.mjs";

const { API_URL, app, service, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
assert.equal(API_URL, "http://127.0.0.1:45321");
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const write = API_URL + "/rest/v1/rpc/admin_set_subscription";
const subscriptions = (url) =>
  url.pathname === "/rest/v1/events" && url.searchParams.get("select")?.includes("subscriptions(");
const date = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", dateStyle: "short" });
let admin;
let stage = "setup";
try {
  admin = await account();
  const owner = await account();
  checked(await service.from("user_roles").insert({ user_id: admin.id, role: "admin" }), "grant");
  const [workspace] = await owner.rpc("list_my_workspace_access");
  const eventId = workspace.event_id;
  await admin.rpc("admin_set_subscription", {
    _event_id: eventId,
    _action: "grant_premium",
    _months: 1,
  });
  const extensions = async () =>
    checked(
      await service
        .from("subscription_events")
        .select("id")
        .eq("event_id", eventId)
        .eq("action", "extend_premium"),
      "audit",
    );
  const expiry = async () =>
    checked(
      await owner.client
        .from("subscriptions")
        .select("premium_expires_at")
        .eq("event_id", eventId)
        .single(),
      "expiry",
    ).premium_expires_at;
  const before = await expiry();
  const page = await browser.newPage({
    serviceWorkers: "block",
    timezoneId: "Asia/Jerusalem",
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  page.setDefaultTimeout(9000);
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.clock.install();
  let writes = 0;
  page.on("request", (request) => {
    if (request.url() === write && request.method() === "POST") writes++;
  });
  stage = "sign-in";
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(admin.email);
  await page.locator("input[type=password]").fill(admin.password);
  await page.getByRole("button", { name: "התחבר", exact: true }).click();
  await page.waitForURL(app + "/admin");
  const email = page.getByText(owner.email, { exact: true }).filter({ visible: true });
  const row = mobile ? email.locator("../../..") : email.locator("..");
  const open = async () => {
    const details = row.locator("details");
    await details.waitFor();
    if (!(await details.evaluate((d) => d.open))) await details.locator("summary").click();
  };
  const extend = row.getByRole("button", { name: "הארכה ב-6 חודשים", exact: true });
  const retry = page.getByRole("button", { name: "רענון נתוני המנויים", exact: true });
  const twice = () =>
    extend.evaluate((node) => {
      node.click();
      node.click();
    });
  stage = "initial subscription";
  await row.getByText("תוקף: " + date.format(new Date(before)), { exact: false }).waitFor();
  await open();
  stage = "lost confirmation";
  const dropReply = async (route) => {
    const reply = await route.fetch();
    assert.ok(reply.ok());
    await route.abort();
  };
  await page.route(write, dropReply);
  const committed = page.waitForEvent("requestfailed", (request) => request.url() === write);
  await twice();
  await committed;
  await page.unroute(write, dropReply);
  const updated = await expiry();
  assert.notEqual(updated, before);
  assert.equal((await extensions()).length, 1);
  assert.equal(writes, 1);
  stage = "server extended once, UI must reflect the new expiry";
  await row.getByText("תוקף: " + date.format(new Date(updated)), { exact: false }).waitFor();
  await page.getByText("המנוי עודכן בהצלחה", { exact: true }).waitFor();
  console.log("PASS single extension after double click and lost response");
  await page.clock.fastForward(8000);
  await open();
  stage = "interrupted before commit";
  await stall(page, write, () => extend.click());
  await retry.waitFor();
  assert.equal(await row.locator("details").count(), 0);
  assert.equal(await page.getByText("המנוי עודכן בהצלחה", { exact: true }).count(), 0);
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  await row.getByText("תוקף: " + date.format(new Date(updated)), { exact: false }).waitFor();
  assert.equal(writes, 2);
  assert.equal((await extensions()).length, 1);
  console.log("PASS no false success on lost request, verification only reads");
  stage = "acknowledged reset, refresh denied";
  await open();
  const deny = (route) =>
    route.fulfill({
      status: 403,
      headers: { "access-control-allow-origin": "*" },
      json: { code: "42501", message: "denied" },
    });
  await page.route(subscriptions, deny);
  page.once("dialog", (dialog) => dialog.accept());
  await row.getByRole("button", { name: "איפוס ניסיון", exact: true }).click();
  await retry.waitFor();
  await page.getByText(/השינוי במנוי נשמר/).waitFor();
  assert.equal(await expiry(), null);
  assert.equal(await row.getByText("Premium פעיל", { exact: true }).count(), 0);
  assert.equal(await row.getByText("ניסיון פעיל", { exact: true }).count(), 0);
  await page.unroute(subscriptions, deny);
  await retry.click();
  await row.getByText("ניסיון פעיל", { exact: true }).waitFor();
  assert.equal(writes, 3);
  assert.equal((await extensions()).length, 1);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log(
    "PASS committed reset, failed refresh hides stale actions, read-only retry restores Trial",
  );
  stage = "server refusal";
  await open();
  await page.route(write, deny);
  await extend.click();
  await page.getByText(/השרת דחה את השינוי/).waitFor();
  await page.unroute(write, deny);
  await row.getByText("ניסיון פעיל", { exact: true }).waitFor();
  assert.equal(await expiry(), null);
  assert.equal(await retry.count(), 0);
  assert.equal((await extensions()).length, 1);
  console.log("PASS rejected write keeps Trial without a misleading success");
  stage = "grant after rejection";
  await open();
  await row.getByRole("button", { name: "Premium לחודש", exact: true }).click();
  await row.getByText("Premium פעיל", { exact: true }).waitFor();
  await page.getByText("המנוי עודכן בהצלחה", { exact: true }).waitFor();
  assert.ok(await expiry());
  assert.equal(writes, 5);
  console.log("PASS ordinary grant updates plan without another sign-in");
} catch {
  throw Error("Admin subscription QA failed at " + stage);
} finally {
  try {
    await browser.close();
    if (admin)
      checked(
        await service.from("user_roles").delete().eq("user_id", admin.id).eq("role", "admin"),
        "role cleanup",
      );
  } finally {
    await cleanupAccounts();
  }
}
