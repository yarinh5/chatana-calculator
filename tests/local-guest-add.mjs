// node tests/local-guest-add.mjs <isolated QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, cleanupAccounts, checked, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const writes = API_URL + "/rest/v1/rpc/create_workspace_guest";
const reads = API_URL + "/rest/v1/rpc/list_workspace_guests";
const first = "משפחת חרוב";
const second = "משפחת נרקיס";
let stage = "fixture";
try {
  const owner = await account();
  const manager = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const [{ event_id: personal }] = await manager.rpc("list_my_workspace_access");
  const [offer] = await owner.rpc("create_event_invitation", {
    _event_id: event_id,
    _email: manager.email,
    _role: "guest_manager",
  });
  const [{ member_id }] = await manager.rpc("accept_event_invitation", { _token: offer.token });
  const saved = () => owner.rpc("list_workspace_guests", { _event_id: event_id });
  const personalList = () => manager.rpc("list_workspace_guests", { _event_id: personal });
  const category = checked(
    await owner.client
      .from("guest_categories")
      .insert({ event_id, name: "חברים מהעבודה", color: "#123456", sort_order: 0 })
      .select("id")
      .single(),
    "create category",
  );
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(10000);
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321|54321)\/)/, (ws) => ws.close());
  let attempts = 0;
  page.on("request", (r) => {
    if (r.url() === writes && r.method() === "POST") attempts++;
  });
  stage = "open shared guest list";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(manager.email);
  await page.locator('input[type="password"]').fill(manager.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  const picker = page.getByLabel("בחירת Workspace");
  await picker.selectOption(event_id);
  await page.getByRole("region", { name: "סקירת האירוע" }).locator('a[href="/guests"]').click();
  const add = button(page, "הוסף אורח");
  const save = button(page, "הוסף לרשימה");
  const cancel = button(page, "ביטול");
  const name = page.getByLabel("שם מלא *", { exact: true });
  const size = page.getByLabel("מספר אנשים", { exact: true });
  const focus = () =>
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
  const wait = async (signal) =>
    assert.equal(await Promise.race([signal.promise, page.waitForTimeout(8000)]), true);
  async function holdWrite(action) {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route(
      writes,
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const response = await route.fetch();
        started.resolve(response.ok());
        await release.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    try {
      await save.click();
      await wait(started);
      await action();
    } finally {
      release.resolve();
    }
  }
  const modal = page.getByRole("dialog", { name: "הוסף אורח" });
  const phone = modal.getByLabel("טלפון", { exact: true });
  const retry = button(modal, "רענון הרשימה בלבד");
  const review = button(modal, "בדקתי, חזרה לעריכת הטיוטה");
  const dismiss = button(modal, "חזרה לרשימה");
  const checkLayout = async () => {
    assert.ok(
      await modal.evaluate(
        (el) =>
          getComputedStyle(el).direction === "rtl" &&
          el.scrollWidth <= el.clientWidth &&
          el.firstElementChild.scrollWidth <= el.firstElementChild.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  };

  stage = "cancel clears personal details and prevents invalid group size";
  await add.click();
  await modal.waitFor();
  await name.fill(first);
  await phone.fill("0501234567");
  await cancel.click();
  await add.click();
  assert.equal(await name.inputValue(), "");
  assert.equal(await phone.inputValue(), "");
  await name.fill(first);
  for (const value of ["", "0", "-2", "1.5"]) {
    await size.fill(value);
    assert.equal(await size.getAttribute("aria-invalid"), "true");
    assert.ok(await save.isDisabled());
  }
  await size.fill("3");
  assert.equal(attempts, 0);

  stage = "removed category is explicit, draft survives";
  await modal.getByText("פרטים נוספים").click();
  const categoryField = modal.getByRole("combobox", { name: /קטגוריית קבוצה/ });
  await categoryField.selectOption({ label: "חברים מהעבודה" });
  await owner.rpc("delete_guest_category", { _category_id: category.id });
  await focus();
  await modal
    .getByRole("alert")
    .filter({ hasText: /הקטגוריה שנבחרה הוסרה/ })
    .waitFor();
  assert.ok(await save.isDisabled());
  await categoryField.selectOption({ label: "ללא קטגוריה" });
  await modal.getByLabel("קרבה").fill("חברים");
  await modal.getByLabel("צריכים הסעה").check();
  await modal.getByLabel("נקודת איסוף").fill("תחנת הרכבת");
  await checkLayout();
  stage = "cannot dismiss or replace a pending form";
  await holdWrite(async () => {
    assert.ok(await name.isDisabled());
    assert.ok(await cancel.isDisabled());
    assert.ok(await button(modal, "סגור").isDisabled());
    assert.ok(await button(modal, "מוסיפים…").isDisabled());
    await page.keyboard.press("Escape");
    assert.ok(await modal.isVisible());
    assert.equal((await saved()).length, 1);
  });
  await modal.waitFor({ state: "hidden" });
  const [row] = await saved();
  assert.equal(attempts, 1);
  assert.equal(row.full_name, first);
  assert.equal(row.group_size, 3);
  assert.equal(row.relationship, "חברים");
  assert.equal(row.needs_transport, true);
  assert.equal(row.pickup_location, "תחנת הרכבת");
  assert.equal(row.group_category, null);

  stage = "committed insert, lost acknowledgement, failed readback";
  await add.click();
  await name.fill(second);
  await phone.fill("0501234567");
  await page.route(
    writes,
    async (route) => {
      const response = await route.fetch();
      assert.ok(response.ok());
      await route.abort();
    },
    { times: 1 },
  );
  await page.route(
    reads + "?*",
    (route) => route.fulfill({ status: 403, json: { code: "42501", message: "QA unavailable" } }),
    { times: 1 },
  );
  await save.click();
  await modal.getByText(/טעינת הרשימה נכשלה/).waitFor();
  assert.equal(await phone.inputValue(), "0501234567");
  assert.ok(await save.isDisabled());
  assert.equal(await review.count(), 0);
  assert.equal((await saved()).length, 2);
  await retry.click();
  await modal.getByText(second, { exact: true }).waitFor();
  await checkLayout();
  assert.ok(await save.isDisabled());
  await retry.click();
  await review.waitFor();
  await dismiss.click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(attempts, 2);
  assert.equal((await saved()).filter((g) => g.full_name === second).length, 1);

  stage = "explicit denial, no fabricated success";
  await add.click();
  const third = "משפחת שקד";
  await name.fill(third);
  const role = async (value) =>
    assert.equal(
      await owner.rpc("update_event_member_role", { _member_id: member_id, _role: value }),
      true,
    );
  await role("viewer");
  await save.click();
  await modal.getByRole("alert").filter({ hasText: /נדחתה/ }).waitFor();
  assert.equal(await name.inputValue(), third);
  assert.equal((await saved()).length, 2);
  await role("guest_manager");

  stage = "unconfirmed result, review and deliberate retry after pre-commit timeout";
  await page.route(
    writes,
    (route) => route.fulfill({ status: 408, json: { message: "QA timeout" } }),
    { times: 1 },
  );
  await save.click();
  await modal.getByText(/לא נמצאה קבוצה/).waitFor();
  assert.ok(await save.isDisabled());
  await review.click();
  assert.equal(attempts, 4);
  assert.equal(await name.inputValue(), third);
  await save.click();
  await modal.waitFor({ state: "hidden" });
  assert.equal((await saved()).length, 3);
  assert.equal(attempts, 5);

  stage = "wrong-event response is not a receipt";
  await add.click();
  const fourth = "משפחת אלון";
  await name.fill(fourth);
  await page.route(
    writes,
    (route) =>
      route.fulfill({ json: [{ ...row, event_id: personal, full_name: fourth, group_size: 1 }] }),
    { times: 1 },
  );
  await save.click();
  await modal.getByText(/לא נמצאה קבוצה/).waitFor();
  assert.ok(await save.isDisabled());
  await review.click();
  assert.equal(await name.inputValue(), fourth);

  stage = "workspace removed while insert response pending";
  const late = page.waitForResponse(
    (r) => r.url() === writes && r.request().method() === "POST" && r.ok(),
  );
  await holdWrite(async () => {
    assert.equal(await owner.rpc("remove_event_member", { _member_id: member_id }), true);
    await focus();
    await picker.waitFor({ state: "detached" });
    await modal.waitFor({ state: "hidden" });
    await add.click();
    assert.equal(await name.inputValue(), "");
    await name.fill("טיוטה באירוע האישי");
  });
  await (await late).finished();
  assert.equal(await name.inputValue(), "טיוטה באירוע האישי");
  await cancel.click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(await page.getByText(fourth, { exact: true }).count(), 0);
  assert.equal((await saved()).filter((g) => g.full_name === fourth).length, 1);
  assert.equal((await personalList()).length, 0);
  assert.equal(attempts, 7);
  console.log(
    "PASS guest add, validation, category removal, pending writes, recovery, denied and stale responses",
    mobile ? "WebKit mobile" : "Chromium desktop",
  );
} catch (error) {
  console.error("Failed at", stage);
  throw error;
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
