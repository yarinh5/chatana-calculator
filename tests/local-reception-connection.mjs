// node tests/local-reception-connection.mjs <isolated QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";
import { stall } from "./local-request-stall.mjs";

const { account, app, API_URL, service, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
assert.equal(API_URL, "http://127.0.0.1:45321");
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const family = "משפחת הדס";
const other = "משפחת עופר";
const rpc = API_URL + "/rest/v1/rpc/";
const save = rpc + "set_workspace_guest_reception";
let stage = "local owner";
try {
  const owner = await account();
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
    "local Premium",
  );
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: family,
    _group_size: 3,
  });
  await owner.rpc("create_workspace_guest", { ...scope, _full_name: other, _group_size: 1 });
  await owner.rpc("set_guest_rsvp_state", { _guest_id: id, _status: "confirmed" });
  checked(
    await owner.client.from("guest_members").insert({ guest_id: id, full_name: "ארבל" }),
    "participant",
  );
  const read = async () =>
    (await owner.rpc("list_workspace_guests", scope)).find((row) => row.id === id);
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(7500);
  // No realtime echoes. An explicit read must recover the authoritative state.
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.clock.install();
  let writes = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().split("?")[0] === save) writes++;
  });
  stage = "login and initial reception data";
  await page.goto(app + "/guests");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/guests");
  await button(page, "מצב יום החתונה").click();
  const region = page.getByRole("region", { name: "מעקב לפי אישורי הגעה" });
  const refresh = button(page, "רענון רשימת המוזמנים");
  const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
  const cards = page.getByRole("article");
  const card = cards.filter({ has: page.getByRole("heading", { name: family, exact: true }) });
  const second = button(page, "סמן את כל קבוצת " + other + " כהגיעה");
  const open = button(card, "הגעה חלקית / מתנה");
  const amount = card.getByLabel("סכום מתנה");
  const method = card.getByLabel("אמצעי תשלום");
  const arrival = card.getByLabel("מספר אנשים שהגיעו");
  const partial = button(card, "שמור הגעה חלקית");
  const gift = button(card, "שמור מתנה");
  const verified = page.getByText(/הרשימה עודכנה/);
  const review = card.getByRole("alert").filter({ hasText: "לא התקבל אישור" });
  const twice = (target) =>
    target.evaluate((el) => {
      el.click();
      el.click();
    });
  const names = async () => {
    await search.fill("ארבל");
    await card.getByText("בקבוצה · ארבל").waitFor();
    await search.fill("");
  };
  await region.getByText("3", { exact: true }).waitFor();
  await names();

  for (const endpoint of ["list_workspace_guest_members", "list_workspace_rsvps"]) {
    stage = "stalled manual read of " + endpoint;
    // Advance virtual time only once all unaffected reads have really returned.
    const ready = [
      "list_workspace_guests",
      "list_seating_layouts",
      "list_guest_gifts",
      "list_workspace_guest_members",
      "list_workspace_rsvps",
    ]
      .filter((name) => name !== endpoint)
      .map(async (name) => {
        const response = await page.waitForResponse(
          (r) => r.request().method() === "POST" && r.url().split("?")[0] === rpc + name && r.ok(),
        );
        await response.finished();
      });
    await stall(page, rpc + endpoint + "*", async () => {
      await twice(refresh);
      await Promise.all(ready);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => resolve(true))),
      );
    });
    await page.getByText(/חלק מנתוני הקבלה לא התרעננו/).waitFor({ timeout: 3600 });
    assert.ok(await refresh.isEnabled());
    assert.ok(await second.isEnabled());
    if (endpoint.endsWith("members")) {
      await page.getByText(/שמות המשתתפים אינם זמינים/).waitFor();
      await search.fill("ארבל");
      assert.equal(await card.count(), 0);
      await search.fill("");
    } else {
      await region.getByText(/לא ניתן לחשב/).waitFor();
      assert.doesNotMatch(await region.innerText(), /\d/);
      assert.ok(await button(page, "אישרו וטרם הגיעו").isDisabled());
    }
    await refresh.click();
    await verified.waitFor();
    await region.getByText("3", { exact: true }).waitFor();
    await names();
    assert.equal(writes, 0);
    console.log("PASS manual refresh releases station and excludes stale " + endpoint);
  }

  stage = "browser goes offline before manual refresh";
  await page.context().setOffline(true);
  try {
    await refresh.click();
    await button(page, "נסה שוב").first().waitFor({ timeout: 3800 });
    await page.getByText(/רשימת המוזמנים לא התעדכנה/).waitFor();
    assert.ok(await second.isDisabled());
  } finally {
    await page.context().setOffline(false);
  }
  if (await page.getByText(/רשימת המוזמנים לא התעדכנה/).isVisible()) {
    await page
      .getByText(/רשימת המוזמנים לא התעדכנה/)
      .locator("..")
      .getByRole("button")
      .click();
  }
  await refresh.waitFor();
  await region.getByText("3", { exact: true }).waitFor();
  await names();
  assert.ok(await second.isEnabled());
  assert.equal(writes, 0);
  console.log("PASS offline refresh ends without a paused query or a check-in");

  stage = "arrival reply is delayed after the row is saved";
  await open.click();
  await arrival.fill("2");
  await amount.fill("327");
  await method.selectOption("מזומן");
  const guestRead = rpc + "list_workspace_guests*";
  const isRevisionCheck = (r) =>
    r.method() === "POST" &&
    r.url().split("?")[0] === rpc + "list_workspace_guests" &&
    new URL(r.url()).searchParams.has("id");
  const checkedVersion = page.waitForResponse((r) => isRevisionCheck(r.request()));
  await stall(page, save, () => twice(partial), { commit: true });
  const response = await checkedVersion;
  assert.ok(response.ok());
  const checkUrl = new URL(response.url());
  assert.equal(checkUrl.searchParams.get("id"), "eq." + id);
  assert.equal(checkUrl.searchParams.get("select"), "id,event_id,updated_at");
  assert.deepEqual(response.request().postDataJSON(), scope);
  await response.finished();
  await review.waitFor({ timeout: 4000 });
  assert.equal((await read()).arrived_count, 2);
  assert.equal(await arrival.inputValue(), "2");
  assert.equal(await amount.inputValue(), "327");
  assert.ok(await partial.isDisabled());
  assert.ok(await second.isEnabled());
  assert.ok(await refresh.isEnabled());
  assert.equal(writes, 1);
  page.once("dialog", (dialog) => dialog.dismiss());
  await refresh.click();
  assert.equal(await amount.inputValue(), "327");
  assert.ok(await gift.isDisabled());
  page.once("dialog", (dialog) => dialog.accept());
  await refresh.click();
  await verified.waitFor();
  await card.getByText("2 מתוך 3 הגיעו").waitFor();
  assert.equal(writes, 1);
  console.log("PASS lost arrival acknowledgment keeps the gift draft until explicit review");

  stage = "gift read-back fails after a committed save";
  await open.click();
  await amount.fill("327");
  await method.selectOption("מזומן");
  const blocked = Promise.withResolvers();
  const interrupt = (route) => {
    if (!isRevisionCheck(route.request())) return route.fallback();
    return route.abort().then(() => blocked.resolve(true));
  };
  await page.route(guestRead, interrupt);
  await stall(page, save, () => twice(gift), { commit: true });
  assert.equal(await Promise.race([blocked.promise, page.waitForTimeout(4000)]), true);
  await review.waitFor({ timeout: 4000 });
  await page.unroute(guestRead, interrupt);
  assert.equal(await amount.inputValue(), "327");
  assert.ok(await gift.isDisabled());
  assert.ok(await second.isEnabled());
  assert.equal(writes, 2);
  const check = await read();
  assert.equal(check.arrived_count, 2);
  assert.equal(check.gift_amount, 327);
  assert.equal(check.payment_method, "מזומן");
  stage = "another family can check in before reviewing the gift";
  page.once("dialog", (dialog) => dialog.accept());
  await second.click();
  await cards
    .filter({ has: page.getByRole("heading", { name: other, exact: true }) })
    .getByText("1 מתוך 1 הגיעו")
    .waitFor();
  assert.equal(
    (await owner.rpc("list_workspace_guests", scope)).find((row) => row.full_name === other)
      .arrived_count,
    1,
  );
  assert.equal(await gift.count(), 0);
  await review.waitFor();
  assert.equal(writes, 3);
  stage = "explicit review does not replay the original gift";
  await refresh.click();
  await verified.waitFor();
  await open.click();
  assert.equal(await amount.inputValue(), "327");
  assert.ok(await gift.isDisabled());
  assert.equal(writes, 3);
  const ledger = (await owner.rpc("list_guest_gifts", scope)).filter((row) => row.guest_id === id);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].amount, 327);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log("PASS no automatic repeat or second gift after a lost save and failed verification");
} catch (error) {
  throw Error(
    "Reception network QA failed at " +
      stage +
      " (" +
      error.name +
      ", line " +
      error.stack?.match(/local-reception-connection\.mjs:(\d+)/)?.[1] +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
