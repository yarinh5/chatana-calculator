// Run after tests/local-browser-qa.mjs on the isolated wedding-os-qa stack.
// Pass the QA directory, optional Playwright root and optionally --webkit.
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, app, account, checked, service, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const anonymous = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const day = 86_400_000;
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage = "setup";

async function exercise(mobile) {
  stage = "new Trial and existing RSVP link";
  const owner = await account();
  const [initial] = await owner.rpc("list_my_workspace_access");
  assert.equal(initial.wedding_date, null);
  const eventId = initial.event_id;
  const scope = { _event_id: eventId };
  const [guest] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "משפחת לוי",
    _group_size: 2,
  });
  const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: guest.id });
  const tasks = () => owner.rpc("list_workspace_tasks", scope);
  const verifyDate = async (expected) => {
    const event = checked(
      await owner.client.from("events").select("wedding_date").eq("id", eventId).single(),
      "read stored date",
    );
    assert.equal(event.wedding_date, expected);
    const [invite] = checked(await anonymous.rpc("get_public_rsvp", { _token: token }), "RSVP");
    assert.equal(invite.wedding_date, expected);
  };
  await verifyDate(null);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" }).format(new Date());
  const dateIn = (days) => new Date(Date.parse(today) + day * days).toISOString().slice(0, 10);
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    await context.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const add = button(page, "הגדרת תאריך החתונה");
    const edit = button(page, "עריכת תאריך החתונה");
    const checklist = button(page, "הוסף תבנית משימות לפי תאריך החתונה");
    const dialog = page.getByRole("dialog");
    const input = dialog.getByLabel("תאריך החתונה", { exact: true });
    const save = button(dialog, "שמירת תאריך");
    const dashboardCount = (days) =>
      page
        .getByRole("region", { name: "סקירת האירוע" })
        .getByText("ימים עד החתונה", { exact: true })
        .locator("..")
        .getByText(String(days), { exact: true });
    const taskCount = (days) => page.getByText(days + " ימים לחתונה", { exact: true });
    const open = async (original, next) => {
      await (original ? edit : add).click();
      await input.waitFor();
      assert.equal(await input.inputValue(), original ?? "");
      await input.fill(next);
      assert.ok(
        await dialog.evaluate(
          (el) =>
            getComputedStyle(el).direction === "rtl" &&
            el.scrollWidth <= el.clientWidth &&
            document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    };

    stage = "empty date on Tasks and Dashboard";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await add.waitFor();
    await page.goto(app + "/tasks");
    await add.waitFor();
    assert.ok(await checklist.isDisabled());
    await page.goto(app + "/dashboard");
    stage = "failed save retains draft and retry updates the countdown without reloading";
    const writes = [];
    await page.route(API_URL + "/rest/v1/events?*", (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      writes.push(route.request().postDataJSON());
      return writes.length === 1
        ? route.fulfill({ status: 403, json: { message: "QA_REJECT_PATCH" } })
        : route.continue();
    });
    await open(null, dateIn(400));
    await save.click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await input.inputValue(), dateIn(400));
    await verifyDate(null);
    await dialog.locator("form").evaluate((form) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await dialog.waitFor({ state: "hidden" });
    await edit.waitFor();
    await dashboardCount(400).waitFor();
    assert.deepEqual(writes, [{ wedding_date: dateIn(400) }, { wedding_date: dateIn(400) }]);
    await verifyDate(dateIn(400));

    stage = "create checklist once with date-relative deadlines";
    await page.goto(app + "/tasks");
    await taskCount(400).waitFor();
    await checklist.click();
    await page.getByText("7 משימות התבנית נשמרו.", { exact: true }).waitFor();
    const savedTasks = await tasks();
    assert.equal(savedTasks.length, 7);
    assert.equal(new Set(savedTasks.map((task) => task.template_key)).size, 7);
    assert.equal(savedTasks.find((task) => task.template_key === "venue").due_date, dateIn(35));
    assert.equal(savedTasks.find((task) => task.template_key === "final").due_date, dateIn(393));
    await checklist.click();
    await page.getByText("כל משימות התבנית כבר נמצאות ברשימה.", { exact: true }).waitFor();
    assert.deepEqual(await tasks(), savedTasks);

    stage = "edit date on Tasks without rescheduling existing tasks";
    await open(dateIn(400), dateIn(425));
    await save.click();
    await dialog.waitFor({ state: "hidden" });
    await taskCount(425).waitFor();
    await verifyDate(dateIn(425));
    await page.reload();
    await taskCount(425).waitFor();
    await checklist.click();
    await page.getByText("כל משימות התבנית כבר נמצאות ברשימה.", { exact: true }).waitFor();
    assert.deepEqual(await tasks(), savedTasks);

    stage = "reject stale edit and retain draft";
    await open(dateIn(425), dateIn(450));
    checked(
      await owner.client
        .from("events")
        .update({ wedding_date: dateIn(460) })
        .eq("id", eventId)
        .select("id")
        .single(),
      "second editor",
    );
    await save.click();
    await dialog.getByRole("alert").waitFor();
    assert.equal(await input.inputValue(), dateIn(450));
    await verifyDate(dateIn(460));
    await page.goto(app + "/dashboard");
    await dashboardCount(460).waitFor();

    stage = "removing a date requires confirmation and preserves the checklist";
    await edit.click();
    const remove = button(dialog, "הסרת תאריך");
    page.once("dialog", (prompt) => prompt.dismiss());
    await remove.click();
    await verifyDate(dateIn(460));
    page.once("dialog", (prompt) => prompt.accept());
    await remove.click();
    await dialog.waitFor({ state: "hidden" });
    await add.waitFor();
    await verifyDate(null);
    assert.deepEqual(await tasks(), savedTasks);
    await open(null, dateIn(460));
    await save.click();
    await dashboardCount(460).waitFor();

    stage = "expired Trial retains date and tasks without editor";
    checked(
      await service
        .from("subscriptions")
        .update({
          trial_started_at: new Date(Date.now() - 30 * day).toISOString(),
          trial_expires_at: new Date(Date.now() - 9 * day).toISOString(),
        })
        .eq("event_id", eventId)
        .select("event_id")
        .single(),
      "expire Trial",
    );
    await page.goto(app + "/tasks");
    await page.getByText(/אין הרשאת עריכה או שהמנוי/).waitFor();
    await taskCount(460).waitFor();
    assert.ok(await checklist.isDisabled());
    assert.equal(await edit.count(), 0);
    assert.equal(await add.count(), 0);
    assert.deepEqual(await tasks(), savedTasks);
    const denied = await owner.client
      .from("events")
      .update({ wedding_date: dateIn(480) })
      .eq("id", eventId)
      .select("id");
    assert.ok(denied.error?.code === "42501" || (!denied.error && denied.data.length === 0));
    await verifyDate(dateIn(460));
  } finally {
    await context.close();
  }
}

try {
  await exercise(false);
  await exercise(true);
} catch (error) {
  throw Error("Local wedding date failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
console.log(
  "PASS wedding date from Dashboard and Tasks, RSVP, checklist, concurrent edit and expiry",
);
