// node tests/local-gift-recovery.mjs <isolated QA directory> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage = "create local owner";

try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [{ id }] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "משפחת הרקפת",
  });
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
  await context.routeWebSocket("**/*", (ws) => ws.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  stage = "login";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/guests");
  const details = page.getByRole("region", { name: "מתנות מפורטות", exact: true });
  const form = details.getByRole("group", { name: "עריכת מתנה" });
  const amount = form.getByLabel("סכום", { exact: true });
  const notes = form.getByRole("textbox", { name: /הערה/ });
  const summary = page.getByRole("region", { name: "סיכום מתנות", exact: true });
  const cash = page.getByRole("region", { name: "תוצאה כספית בפועל" });
  const rpc = API_URL + "/rest/v1/rpc/";
  const writes = [];
  let reads = 0;
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const target = new URL(request.url()).pathname.split("/").at(-1);
    if (target === "save_guest_gift" || target === "delete_guest_gift")
      writes.push(request.postDataJSON());
    if (target === "list_guest_gifts") reads++;
  });
  const verify = async (total, version) => {
    const label = total + " ₪";
    for (const [panel, heading] of [
      [summary, "סה״כ מתנות"],
      [cash, "מתנות שנכללו עד היום"],
      [details, "סך מתנות לפי הרישומים"],
    ]) {
      await panel
        .getByText(heading, { exact: true })
        .locator("..")
        .getByText(label, { exact: true })
        .waitFor();
    }
    const gifts = await owner.rpc("list_guest_gifts", scope);
    assert.equal(gifts.length, version === null ? 0 : 1);
    if (version !== null) {
      assert.equal(gifts[0].id, writes[0]._gift_id);
      assert.equal(gifts[0].guest_id, id);
      assert.equal(gifts[0].amount, total);
      assert.equal(gifts[0].version, version);
    }
    const [group] = await owner.rpc("list_workspace_guests", scope);
    assert.equal(group.gift_amount, total);
    const [balance] = await owner.rpc("get_event_gift_balance", scope);
    assert.equal(balance.received_agorot, Math.round(total * 100));
  };
  await button(details, "הוסף מתנה").click();
  const save = button(form, "שמור מתנה");
  await amount.fill("345.67");
  await notes.fill("הערת המקור");
  stage = "lost response after first insert";
  const start = reads;
  await page.route(rpc + "save_guest_gift*", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    if (writes.length === 1) {
      await route.fetch({ maxRedirects: 0 });
      return route.abort("failed");
    }
    if (writes.length === 2) {
      // Successful HTTP response, no actual write and no receipt.
      return route.fulfill({ json: [], headers: { "access-control-allow-origin": app } });
    }
    if (writes.length === 3) {
      // Another editor wins the version with an otherwise identical plan.
      await owner.rpc("save_guest_gift", {
        ...route.request().postDataJSON(),
        _notes: "הערה מעמדה אחרת",
      });
      return route.abort("failed");
    }
    return route.continue();
  });
  await save.click();
  await details.getByText("המתנה נשמרה.", { exact: true }).waitFor();
  await form.waitFor({ state: "hidden" });
  await verify(345.67, 1);
  assert.equal(writes.length, 1);
  assert.equal(reads - start, 1);
  stage = "empty acknowledgement is not a save";
  await button(details, "ערוך").click();
  await amount.fill("123.45");
  await save.click();
  await details.getByText(/לא ניתן לאמת שהמתנה נשמרה/).waitFor();
  assert.equal(await amount.inputValue(), "123.45");
  await verify(345.67, 1);
  stage = "same version and amount but a different note";
  await notes.fill("הערה מקומית");
  await save.click();
  await details.getByText(/לא ניתן לאמת שהמתנה נשמרה/).waitFor();
  assert.equal(await notes.inputValue(), "הערה מקומית");
  await verify(123.45, 2);
  stage = "explicit stale retry encounters PT409";
  await save.click();
  await details.getByText(/המתנה השתנתה במקום אחר/).waitFor();
  assert.equal(await notes.inputValue(), "הערה מקומית");
  assert.deepEqual(
    writes.map((row) => row._expected_version),
    [null, 1, 1, 1],
  );
  await button(form, "ביטול").click();
  stage = "lost delete response updates group, ledger and cash without claiming success";
  await page.route(rpc + "delete_guest_gift*", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fetch({ maxRedirects: 0 });
    await route.abort("failed");
  });
  page.once("dialog", (d) => d.accept());
  await button(details, "מחק").click();
  await details.getByText(/לא ניתן לאמת שהמתנה נמחקה/).waitFor();
  await verify(0, null);
  assert.equal(writes.length, 5);
  assert.equal(writes[4]._expected_version, 2);
  assert.equal(new Set(writes.map((row) => row._gift_id)).size, 1);
  assert.equal(await details.getByText("רישום המתנה נמחק.", { exact: true }).count(), 0);
  await context.close();
  console.log(
    "PASS",
    mobile ? "WebKit mobile" : "Chromium desktop",
    "gift recovery, mismatched note, stale retry and lost delete",
  );
} catch (error) {
  throw new Error("Local gift recovery failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
