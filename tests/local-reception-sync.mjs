// node tests/local-reception-sync.mjs <qa-directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the isolated sync stack");
const { app, API_URL, service, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const group = "משפחת ארז";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const rpc = API_URL + "/rest/v1/rpc/";
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage = "local account setup";

async function station(actor, sharedId) {
  const mobile = !!sharedId;
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  if (mobile) await context.clock.install();
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const posted = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().startsWith(rpc))
      posted.push(new URL(r.url()).pathname.split("/").at(-1));
  });
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(actor.email);
  await page.locator('input[type="password"]').fill(actor.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  if (sharedId) await page.getByLabel("בחירת Workspace").selectOption(sharedId);
  await page.goto(app + "/guests");
  await button(page, "מצב יום החתונה").click();
  const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
  await search.fill(group);
  const card = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: group, exact: true }) });
  await button(card, "הגעה חלקית / מתנה").click();
  const amount = card.getByLabel("סכום מתנה");
  const count = card.getByLabel("מספר אנשים שהגיעו");
  await amount.waitFor();
  const requests = (name) => posted.filter((n) => n === name).length;
  const show = (n) => card.getByText(n + " מתוך 4 הגיעו").waitFor({ timeout: 6500 });
  const focus = () =>
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
  const update = async (n) => {
    await count.fill(String(n));
    await button(card, "שמור הגעה חלקית").click();
    await show(n);
    await card.getByText("שומרים...").waitFor({ state: "hidden" });
  };
  return { page, card, amount, count, search, show, focus, update, requests };
}

// The server finishes the first request. Delay only that HTTP response.
async function holdResponse(station, name, submit, whilePending) {
  const target = rpc + name + "*";
  const release = Promise.withResolvers();
  const committed = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  let held = false;
  const hold = async (route) => {
    if (held || route.request().method() !== "POST") return route.fallback();
    held = true;
    const response = await route.fetch({ maxRedirects: 0 });
    committed.resolve(response.ok());
    await release.promise;
    await route.fulfill({ response });
    await response.dispose();
    delivered.resolve();
  };
  await station.page.route(target, hold);
  try {
    await submit();
    assert.ok(
      await Promise.race([
        committed.promise,
        station.page.waitForTimeout(8000).then(
          () => false,
          () => false,
        ),
      ]),
    );
    await whilePending();
  } finally {
    release.resolve();
    await Promise.race([delivered.promise, station.page.waitForTimeout(2000)]);
    await station.page.unroute(target, hold);
  }
}

async function holdSave(station, submit, whilePending) {
  await holdResponse(station, "set_workspace_guest_reception", submit, async () => {
    await station.card.getByText("שומרים...").waitFor();
    await whilePending();
  });
  await station.card.getByText("שומרים...").waitFor({ state: "hidden" });
}

try {
  const owner = await account();
  const editor = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", event_id)
      .select("event_id")
      .single(),
    "activate local premium",
  );
  const [invitation] = await owner.rpc("create_event_invitation", {
    ...scope,
    _role: "editor",
    _email: editor.email,
  });
  await editor.rpc("accept_event_invitation", { _token: invitation.token });
  const [guest] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: group,
    _group_size: 4,
  });
  await owner.rpc("set_guest_rsvp_state", { _guest_id: guest.id, _status: "confirmed" });
  stage = "owner desktop and invited mobile editor open the same group";
  const [a, b] = await Promise.all([station(owner), station(editor, event_id)]);
  await Promise.all([a.show(0), b.show(0)]);
  // Let both initial reads and the subscription handshake settle before writing.
  await b.page.waitForTimeout(1200);
  const read = async () => (await owner.rpc("list_workspace_guests", scope))[0];

  stage = "a second station receives a partial check-in without pressing refresh";
  await holdSave(
    a,
    async () => {
      await a.count.fill("1");
      await button(a.card, "שמור הגעה חלקית").click();
    },
    async () => {
      await b.show(1);
      assert.equal(await b.count.inputValue(), "1");
      assert.equal(await b.search.inputValue(), group);
      assert.equal((await read()).arrived_count, 1);
      stage = "new gift reaches the owner while the arrival response is in flight";
      await b.amount.fill("460");
      await b.card.getByLabel("אמצעי תשלום").selectOption("מזומן");
      await button(b.card, "שמור מתנה").click();
      await b.page.getByText("460 ₪", { exact: true }).waitFor();
      await a.page.getByText("460 ₪", { exact: true }).waitFor({ timeout: 6500 });
      assert.equal(await a.amount.inputValue(), "460");
    },
  );
  stage = "late arrival response cannot undo a more recent gift in the owner view";
  assert.equal(await a.amount.inputValue(), "460");
  assert.equal((await read()).gift_amount, 460);
  console.log("PASS automatic arrival and gift survive out-of-order responses in two sessions");

  stage = "remote changes preserve both drafts and require explicit review";
  await b.count.fill("2");
  await b.amount.fill("810");
  await b.page.waitForLoadState("networkidle");
  stage = "a stalled gift read cannot block a new arrival on the other station";
  const pairedRead = b.page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().startsWith(rpc + "list_workspace_guests"),
  );
  await holdResponse(b, "list_guest_gifts", b.focus, async () => {
    await pairedRead;
    await a.update(3);
    await b.focus();
    await b.page.clock.fastForward(16_000);
    await b.show(3);
    assert.equal(await b.count.inputValue(), "2");
    assert.equal(await b.amount.inputValue(), "810");
  });
  const conflict = b.card.getByRole("alert").filter({ hasText: "עודכנו בעמדה אחרת" });
  await conflict.waitFor();
  assert.equal(await b.count.inputValue(), "2");
  assert.equal(await b.amount.inputValue(), "810");
  assert.ok(await button(b.card, "שמור הגעה חלקית").isDisabled());
  assert.ok(await button(b.card, "שמור מתנה").isDisabled());
  const prior = b.requests("list_workspace_guests");
  const refreshed = b.page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().startsWith(rpc + "list_workspace_guests"),
  );
  await b.focus();
  await refreshed;
  await conflict.waitFor();
  assert.ok(b.requests("list_workspace_guests") > prior);
  assert.equal(await b.amount.inputValue(), "810");
  assert.equal(b.requests("set_workspace_guest_reception"), 1);
  b.page.once("dialog", (d) => d.accept());
  await button(b.page, "רענון רשימת המוזמנים").click();
  await b.page.getByText(/הרשימה עודכנה/).waitFor();
  await button(b.card, "הגעה חלקית / מתנה").click();
  assert.equal(await b.count.inputValue(), "3");
  assert.equal(await b.amount.inputValue(), "460");
  console.log("PASS two conflicting drafts retained until explicit review");

  stage = "a stalled guest read reports stale data and recovers without clearing an edit";
  await b.count.fill("2");
  await holdResponse(b, "list_workspace_guests", b.focus, async () => {
    const alert = b.page.getByRole("alert").filter({ hasText: "רשימת המוזמנים לא התעדכנה" });
    await b.page.clock.fastForward(16_000);
    await alert.waitFor();
    assert.equal(await b.count.inputValue(), "2");
    assert.ok(await button(b.card, "שמור הגעה חלקית").isDisabled());
    await b.focus();
    await alert.waitFor({ state: "hidden" });
    assert.ok(await button(b.card, "שמור הגעה חלקית").isEnabled());
    await a.update(4);
    await b.show(4);
  });
  // The original reply contains 3 arrivals. A late delivery must not undo 4.
  await b.page.waitForLoadState("networkidle");
  await b.show(4);
  await conflict.waitFor();
  assert.equal(await b.count.inputValue(), "2");
  b.page.once("dialog", (d) => d.accept());
  await button(b.card, "סגור פרטים").click();
  await button(b.card, "הגעה חלקית / מתנה").click();
  assert.equal(await b.count.inputValue(), "4");
  console.log("PASS background deadlines release guest and gift reads, retain drafts and recover");

  stage = "a gift-restricted event manager still sees arrivals without gift details";
  const [member] = await owner.rpc("list_workspace_members", scope);
  let maskedReads;
  await holdSave(
    b,
    async () => {
      await b.amount.fill("500");
      await button(b.card, "שמור מתנה").click();
    },
    async () => {
      await a.page.getByText("500 ₪", { exact: true }).waitFor();
      await owner.rpc("update_event_member_role", {
        _member_id: member.member_id,
        _role: "event_manager",
      });
      await b.focus();
      await b.amount.waitFor({ state: "hidden" });
      await b.show(4);
      maskedReads = b.requests("list_guest_gifts");
    },
  );
  stage = "the delayed unmasked response cannot restore hidden gifts at the same revision";
  assert.equal(await b.amount.count(), 0);
  assert.equal(b.requests("list_guest_gifts"), maskedReads);
  const access = await editor.rpc("list_workspace_guests", scope);
  assert.equal(access[0].can_view_gifts, false);
  assert.equal(access[0].gift_amount, null);
  // Wait past the immediate permission-change read so only the polling fallback remains.
  await b.page.waitForTimeout(1200);
  const ledgerReads = b.requests("list_guest_gifts");
  const guestReads = b.requests("list_workspace_guests");
  await a.update(2);
  await b.card.getByText("2 מתוך 4 הגיעו").waitFor({ timeout: 21000 });
  assert.ok(b.requests("list_workspace_guests") > guestReads);
  assert.equal(b.requests("list_guest_gifts"), ledgerReads);
  assert.equal(await b.page.getByText("500 ₪", { exact: true }).count(), 0);
  assert.equal(b.requests("set_workspace_guest_reception"), 2);
  assert.equal(a.requests("set_workspace_guest_reception"), 4);
  assert.equal((await read()).gift_amount, 500);
  console.log("PASS restricted operator sees the next change without access to gifts");

  stage = "failed refresh keeps the operator's draft and blocks editing until recovery";
  if (!(await b.count.isVisible())) await button(b.card, "הגעה חלקית").click();
  await b.count.fill("1");
  const guestList = rpc + "list_workspace_guests*";
  const failRead = (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 400, json: { message: "test read failed" } })
      : route.fallback();
  await b.page.route(guestList, failRead);
  await b.focus();
  const stale = b.page.getByRole("alert").filter({ hasText: "רשימת המוזמנים לא התעדכנה" });
  await stale.waitFor();
  assert.equal(await b.count.inputValue(), "1");
  assert.ok(await button(b.card, "שמור הגעה חלקית").isDisabled());
  await b.page.unroute(guestList, failRead);
  await b.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await stale.waitFor({ state: "hidden" });
  assert.equal(await b.count.inputValue(), "1");
  assert.ok(await button(b.card, "שמור הגעה חלקית").isEnabled());
  console.log("PASS refresh failure and reconnect preserve the draft");

  stage = "a removed group with unsaved changes requires explicit confirmation";
  assert.equal(await owner.rpc("delete_workspace_guest", { _guest_id: guest.id }), true);
  await b.focus();
  await b.card.waitFor({ state: "hidden" });
  const missing = b.page.getByRole("alert").filter({ hasText: "הקבוצה אינה ברשימה" });
  await missing.waitFor({ timeout: 2500 });
  b.page.once("dialog", (d) => d.dismiss());
  await button(b.page, "רענון רשימת המוזמנים").click();
  await missing.waitFor();
  b.page.once("dialog", (d) => d.accept());
  await button(b.page, "רענון רשימת המוזמנים").click();
  await missing.waitFor({ state: "hidden" });
  assert.equal(b.requests("set_workspace_guest_reception"), 2);
  console.log("PASS group removal warns before discarding the open draft");
} catch (error) {
  // Do not log credentials, invitation links or request bodies.
  throw Error(
    "Reception sync failed at " +
      stage +
      " (" +
      error.name +
      ", " +
      error.stack?.match(/local-reception-sync\.mjs:\d+/)?.[0] +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
