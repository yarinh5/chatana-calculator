// With tests/local-browser-qa.mjs running:
// node tests/local-vendor-writes.mjs <wedding-os-qa directory> [Playwright package root] [create|edit|delete]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, chromium, account, checked, cleanupAccounts } = localAuthFixture(false);
const only = process.argv[4];
if (only && !["create", "edit", "delete"].includes(only)) throw Error("Unknown vendor scenario");
const endpoint = API_URL + "/rest/v1/vendors";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const nameInput = (dialog) => dialog.getByRole("textbox", { name: /שם העסק/ });
const status = (dialog) => dialog.getByRole("combobox", { name: "סטטוס", exact: true });
let stage = "browser";

async function openCreate(page, name) {
  await button(page, "ספק חדש").click();
  const form = page.getByRole("dialog", { name: "ספק חדש" });
  await nameInput(form).fill(name);
  await form.getByRole("textbox", { name: /קטגוריה/ }).fill("צילום");
  await form.getByRole("spinbutton", { name: "הצעת מחיר ראשונית" }).fill("4999.95");
  return form;
}

async function lostReply(page, mobile, rows) {
  const name = "צילום עננים";
  stage = "open create";
  const form = await openCreate(page, name);
  const save = button(form, "שמירה");
  let creates = 0;
  page.on("request", (request) => {
    if (request.url().startsWith(endpoint + "?") && request.method() === "POST") creates++;
  });
  let inserted = 0;
  const drop = async (route) => {
    const method = route.request().method();
    if (method === "POST" && !inserted) {
      const response = await route.fetch({ maxRedirects: 0 });
      inserted = response.status();
      return route.abort();
    }
    // Simulate a longer outage on mobile, including the first readback.
    if (mobile && inserted && method === "GET") return route.abort();
    return route.continue();
  };
  stage = "drop committed POST";
  await page.route(endpoint + "?**", drop);
  try {
    await Promise.all([
      page.waitForEvent(
        "requestfailed",
        (r) => r.method() === "POST" && r.url().startsWith(endpoint + "?"),
      ),
      save.click(),
    ]);
    assert.equal(inserted, 201);
    await Promise.race([
      form.waitFor({ state: "hidden" }),
      save.and(page.locator(":enabled")).waitFor(),
    ]);
  } finally {
    await page.unroute(endpoint + "?**", drop);
  }
  stage = "verify first insert";
  const first = await rows(name);
  assert.equal(first.length, 1);
  assert.equal(first[0].initial_quote, 4999.95);
  if (mobile) {
    stage = "changed draft must not accept previous insert";
    const notes = form.getByRole("textbox", { name: "הערות" });
    await notes.fill("הערה חדשה");
    await save.click();
    await page.getByText(/הספק נשמר עם פרטים אחרים/).waitFor();
    assert.ok(await form.isVisible());
    assert.equal(await notes.inputValue(), "הערה חדשה");
    assert.equal(creates, 1);
    await notes.fill("");
  }
  stage = "same-form recovery";
  if (await form.isVisible()) {
    assert.equal(await nameInput(form).inputValue(), name);
    await save.click();
    await form.waitFor({ state: "hidden" });
  }
  await button(page, name).first().waitFor();
  assert.deepEqual(await rows(name), first);
  assert.equal(creates, 1);
  assert.equal(await button(page, name).count(), 1);
  stage = "fresh identical add";
  const fresh = await openCreate(page, name);
  await button(fresh, "שמירה").click();
  await fresh.waitFor({ state: "hidden" });
  await button(page, name).nth(1).waitFor();
  const repeated = await rows(name);
  assert.equal(creates, 2);
  assert.equal(repeated.length, 2);
  assert.ok(repeated.some((r) => r.id === first[0].id));
}

async function conflict(page, table, eventId, rows, deleting) {
  const name = deleting ? "הגברה בגליל" : "מוזיקה בנגב";
  const action = deleting ? "delete" : "edit";
  stage = action + " setup";
  const { id } = checked(
    await table()
      .insert({ event_id: eventId, business_name: name, category: "מוזיקה" })
      .select("id")
      .single(),
    "seed vendor",
  );
  await page.goto(app + "/vendors");
  await page.getByPlaceholder("חיפוש לפי עסק, איש קשר או קטגוריה").fill(name);
  await button(page, name).waitFor();
  const edit = page.getByRole("dialog", { name: "עריכת ספק · " + name });
  const submit = deleting ? button(page, "מחק ספק") : button(edit, "שמירה");
  async function open() {
    await button(page, deleting ? "מחיקה" : "עריכה").click();
    await submit.waitFor();
  }
  await open();
  if (!deleting) {
    assert.equal(await status(edit).inputValue(), "interested");
    await status(edit).selectOption("booked");
  }
  stage = action + " in second session";
  checked(
    await table()
      .update(deleting ? { is_required: true } : { status: "cancelled" })
      .eq("event_id", eventId)
      .eq("id", id)
      .select("id")
      .single(),
    "concurrent update",
  );
  const changed = await rows(name);
  assert.equal(changed.length, 1);
  stage = "stale " + action + " must preserve concurrent update";
  const method = deleting ? "DELETE" : "PATCH";
  await Promise.all([
    page.waitForResponse(
      (r) => r.request().method() === method && r.url().startsWith(endpoint + "?"),
    ),
    submit.click(),
  ]);
  assert.deepEqual(await rows(name), changed);
  stage = "stale " + action + " warning";
  await page
    .getByText(/הספק השתנה/)
    .first()
    .waitFor();
  assert.ok(await submit.isVisible());
  if (!deleting) assert.equal(await status(edit).inputValue(), "booked");
  await button(page, "ביטול").click();
  await submit.waitFor({ state: "hidden" });
  stage = "fresh " + action;
  await page
    .getByText(deleting ? "נדרש לחתונה" : "בוטל", { exact: true })
    .filter({ visible: true })
    .first()
    .waitFor();
  await open();
  if (!deleting) {
    assert.equal(await status(edit).inputValue(), "cancelled");
    await status(edit).selectOption("booked");
  }
  await submit.click();
  await submit.waitFor({ state: "hidden" });
  const final = await rows(name);
  if (deleting) assert.equal(final.length, 0);
  else assert.deepEqual(final, [{ ...changed[0], status: "booked" }]);
}

async function run(browser, mobile) {
  stage = "local sign-in";
  const user = await account();
  const [{ event_id: eventId }] = await user.rpc("list_my_workspace_access");
  const table = () => user.client.from("vendors");
  const rows = async (name) =>
    checked(
      await table()
        .select("id,status,is_required,initial_quote")
        .eq("event_id", eventId)
        .eq("business_name", name),
      "verify vendor state",
    );
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    context.setDefaultTimeout(12000);
    await context.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(user.email);
    await page.locator('input[type="password"]').fill(user.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    if (!only || only === "create") {
      await page.goto(app + "/vendors");
      await lostReply(page, mobile, rows);
    }
    if (!only || only === "edit") await conflict(page, table, eventId, rows, false);
    if (!only || only === "delete") await conflict(page, table, eventId, rows, true);
    console.log(
      "PASS vendor writes",
      only ?? "create, edit and delete",
      mobile ? "mobile" : "desktop",
    );
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch();
try {
  for (const mobile of [false, true]) {
    try {
      await run(browser, mobile);
    } catch {
      // No raw browser errors, assertion diffs, request URLs or credentials.
      throw Error("Vendor write QA failed at " + stage + (mobile ? " (mobile)" : " (desktop)"));
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
