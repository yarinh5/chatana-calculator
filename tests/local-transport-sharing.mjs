// node tests/local-transport-sharing.mjs <QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const rpc = API_URL + "/rest/v1/rpc/";
const saveUrl = rpc + "save_workspace_transport_plan";
const readUrl = rpc + "get_workspace_transport_plan";
let stage = "fixture";

async function station(actor, sharedId) {
  const mobile = !!sharedId;
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  await page.clock.install();
  page.setDefaultTimeout(9000);
  let writes = 0;
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url() === saveUrl) writes++;
  });
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(actor.email);
  await page.locator("input[type=password]").fill(actor.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  if (mobile) await page.getByLabel("בחירת Workspace").selectOption(sharedId);
  await page.goto(app + "/transport");
  await page.getByText("2 מתוך 8 מקומות").waitFor();
  const capacity = page.getByLabel("קיבולת", { exact: true });
  const save = button(page, "שמור תוכנית");
  const refresh = button(page, "רענון תוכנית");
  const saved = page.getByText("התוכנית שמורה", { exact: true });
  return { page, capacity, save, refresh, saved, writes: () => writes };
}

async function delayResponse(station, url, action, whileWaiting) {
  const { page } = station;
  const release = Promise.withResolvers();
  let ready = false;
  const hold = async (route) => {
    if (ready || route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    ready = response.ok();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  };
  await page.route(url, hold);
  try {
    await action();
    const until = Date.now() + 6000;
    while (!ready && Date.now() < until) await page.waitForTimeout(30);
    assert.ok(ready);
    await whileWaiting();
  } finally {
    release.resolve();
    await page.unroute(url, hold);
  }
}

try {
  const owner = await account();
  const editor = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [invitation] = await owner.rpc("create_event_invitation", {
    ...scope,
    _role: "guest_manager",
    _email: editor.email,
  });
  const [{ member_id }] = await editor.rpc("accept_event_invitation", { _token: invitation.token });
  const [guest] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "משפחת ורד",
    _group_size: 2,
    _needs_transport: true,
    _pickup_location: "חיפה",
  });
  const vehicleId = crypto.randomUUID();
  const routeId = "pickup:haifa";
  const plan = {
    vehicles: [{ id: vehicleId, label: "הסעה צפונית", capacity: 8 }],
    routes: [{ id: routeId, label: "צפון", pickupLocation: "חיפה", vehicleId }],
    assignments: [{ guestId: guest.id, routeId }],
  };
  await owner.rpc("save_workspace_transport_plan", {
    ...scope,
    _expected_version: null,
    _plan: plan,
  });
  const verify = async (version, capacity) => {
    const [row] = await owner.rpc("get_workspace_transport_plan", scope);
    assert.equal(row.version, version);
    assert.deepEqual(row.plan, { ...plan, vehicles: [{ ...plan.vehicles[0], capacity }] });
  };
  stage = "two active operators";
  const a = await station(owner);
  const b = await station(editor, event_id);
  stage = "edit after explicit refresh started";
  await delayResponse(
    b,
    readUrl,
    () => b.refresh.click(),
    async () => {
      await b.capacity.fill("10");
      await b.page.getByText("2 מתוך 10 מקומות").waitFor();
    },
  );
  await b.refresh.waitFor();
  assert.equal(await b.capacity.inputValue(), "10");
  assert.ok(await b.save.isEnabled());
  await verify(1, 8);
  console.log("PASS delayed refresh retains later transport edits");

  stage = "stale save must not replace the other operator's plan";
  await a.capacity.fill("9");
  await a.save.click();
  await a.saved.waitFor();
  await verify(2, 9);
  await b.save.click();
  await b.page.getByText("קיימת גרסה חדשה בשרת", { exact: true }).waitFor();
  assert.equal(await b.capacity.inputValue(), "10");
  assert.ok(await b.save.isDisabled());
  await verify(2, 9);
  b.page.once("dialog", (d) => d.dismiss());
  await b.refresh.click();
  assert.equal(await b.capacity.inputValue(), "10");
  b.page.once("dialog", (d) => d.accept());
  await b.refresh.click();
  await b.saved.waitFor();
  assert.equal(await b.capacity.inputValue(), "9");
  assert.equal(
    await b.page
      .getByRole("alert")
      .filter({ hasText: /שונתה במקביל/ })
      .count(),
    0,
  );
  console.log("PASS stale editor protected and explicit conflict resolution");

  stage = "disconnected before sending, no draft loss or fake conflict";
  const offline = (route) =>
    route.request().method() === "POST" ? route.abort() : route.fallback();
  await b.page.route(saveUrl, offline);
  await b.capacity.fill("11");
  await b.save.click();
  await b.page
    .getByRole("alert")
    .filter({ hasText: /השמירה לא אומתה|לא נשמרה/ })
    .waitFor();
  await b.page.unroute(saveUrl, offline);
  await b.save.and(b.page.locator(":enabled")).waitFor({ timeout: 3500 });
  assert.equal(await b.capacity.inputValue(), "11");
  assert.equal(await b.saved.count(), 0);
  assert.equal(await b.page.getByText("קיימת גרסה חדשה בשרת", { exact: true }).count(), 0);
  await verify(2, 9);
  assert.equal(b.writes(), 2);
  console.log("PASS disconnected write preserves the editable draft without retry");

  stage = "commit completed but acknowledgement stalled";
  await delayResponse(
    b,
    saveUrl,
    () => b.save.click(),
    async () => {
      await verify(3, 11);
      assert.equal(await b.saved.count(), 0);
      await b.page.clock.fastForward(20_000);
      await b.saved.waitFor({ timeout: 4000 });
      assert.equal(b.writes(), 3);
      assert.equal(await b.capacity.inputValue(), "11");
    },
  );
  await verify(3, 11);
  assert.equal(await b.page.getByText("קיימת גרסה חדשה בשרת", { exact: true }).count(), 0);
  assert.ok(await b.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log("PASS verified transport save after missing acknowledgement, once only");

  stage = "group grew while the transport plan was open";
  await b.capacity.fill("12");
  await owner.rpc("save_workspace_guest_details", {
    ...scope,
    _guest_id: guest.id,
    _expected_updated_at: guest.updated_at,
    _full_name: guest.full_name,
    _group_size: 13,
    _needs_transport: true,
    _pickup_location: "חיפה",
  });
  await b.save.click();
  await b.page.getByText("13 מתוך 12 מקומות").waitFor();
  assert.equal(await b.capacity.inputValue(), "12");
  assert.ok(await b.capacity.isEnabled());
  assert.equal(await b.page.getByText("קיימת גרסה חדשה בשרת", { exact: true }).count(), 0);
  await verify(3, 11);
  await b.capacity.fill("14");
  await b.save.click();
  await b.saved.waitFor();
  await verify(4, 14);
  console.log("PASS changed group size detected without losing the draft");

  stage = "denied save after role change";
  await b.capacity.fill("15");
  assert.ok(
    await owner.rpc("update_event_member_role", { _member_id: member_id, _role: "viewer" }),
  );
  const denied = b.page.waitForResponse(
    (r) => r.url() === saveUrl && r.request().method() === "POST",
  );
  await b.save.click();
  assert.equal((await (await denied).json()).code, "42501");
  await b.page.getByText(/השמירה נדחתה|אפשר לנסות לשמור שוב/).waitFor();
  assert.equal(await b.page.getByText(/אפשר לנסות לשמור שוב/).count(), 0);
  await b.page
    .getByText(/מצב צפייה בלבד/)
    .first()
    .waitFor();
  assert.ok(await b.save.isDisabled());
  assert.ok(await b.capacity.isDisabled());
  assert.equal(await b.saved.count(), 0);
  await verify(4, 14);
  console.log("PASS server refusal refreshes permissions and keeps the operator read-only");

  stage = "restored capability, unavailable verification";
  assert.ok(
    await owner.rpc("update_event_member_role", { _member_id: member_id, _role: "guest_manager" }),
  );
  await b.page.clock.fastForward(65_000);
  await b.capacity.and(b.page.locator(":enabled")).waitFor();
  await b.refresh.waitFor();
  await b.capacity.fill("16");
  const attempts = b.writes();
  const lost = async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch({ maxRedirects: 0 });
    assert.ok(response.ok());
    await route.abort();
  };
  await b.page.route(saveUrl, lost);
  await delayResponse(
    b,
    readUrl,
    () => b.save.click(),
    async () => {
      await verify(5, 16);
      await b.page.clock.fastForward(20_000);
      await b.page.getByText(/השמירה לא אומתה.*בלי לשלוח שוב/).waitFor({ timeout: 4000 });
      assert.equal(await b.saved.count(), 0);
      assert.ok(await b.save.isDisabled());
      assert.equal(await b.capacity.inputValue(), "16");
    },
  );
  await b.page.unroute(saveUrl, lost);
  await b.refresh.click();
  await b.saved.waitFor();
  assert.equal(b.writes(), attempts + 1);
  assert.equal(await b.capacity.inputValue(), "16");
  await verify(5, 16);
  console.log("PASS re-grant and explicit read-only recovery without replaying the save");
} catch (error) {
  throw Error(
    stage +
      " (" +
      error.name +
      ", " +
      error.stack?.match(/local-transport-sharing\.mjs:\d+/)?.[0] +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
