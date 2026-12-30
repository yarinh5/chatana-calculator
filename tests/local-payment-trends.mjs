// Run against tests/local-browser-qa.mjs with the isolated wedding-os-qa directory.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, service, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const money = (ils) => ils.toLocaleString("he-IL", { maximumFractionDigits: 2 }) + " ₪";
const month = new Intl.DateTimeFormat("he-IL", { month: "long", year: "numeric", timeZone: "UTC" });
const photo = "צילום לחתונה";
let stage = "setup";

async function exercise(mobile) {
  stage = "create workspace";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const setPlan = async (premium) =>
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: premium ? "premium" : "trial",
          premium_started_at: premium ? new Date().toISOString() : null,
          premium_expires_at: premium ? new Date(Date.now() + 86400000).toISOString() : null,
          trial_started_at: new Date().toISOString(),
          trial_expires_at: new Date(Date.now() + 86400000).toISOString(),
        })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "set local plan",
    );
  await setPlan(true);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" }).format(Date.now());
  const [year, current] = today.split("-").map(Number);
  const date = (offset, day = 1) =>
    new Date(Date.UTC(year, current - 1 + offset, day)).toISOString().slice(0, 10);
  const expense = async (name, price) =>
    checked(
      await owner.client
        .from("expenses")
        .insert({ event_id, name, category: "photo", price, balance_date: date(1, 10) })
        .select("id")
        .single(),
      "create expense",
    ).id;
  const first = await expense(photo, 500);
  const second = await expense("אלבום תמונות", 77.77);
  const payment = (expense_id, amount, payment_date) => ({
    expense_id,
    amount,
    payment_date,
    payment_type: "יתרה",
  });
  checked(
    await owner.client
      .from("expense_payments")
      .insert([
        payment(first, 123.45, date(-2, 15)),
        payment(first, 50.1, date(-1, 15)),
        payment(first, 26.45, today),
        payment(second, 33.33, date(1, 7)),
      ]),
    "payment history",
  );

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
    let failPayments = true;
    await page.route(API_URL + "/rest/v1/expense_payments?*", (route) => {
      if (!failPayments || route.request().method() !== "GET") return route.continue();
      return route.fulfill({ status: 400, json: { message: "Local payment load failure" } });
    });
    let paymentReads = 0;
    let writes = 0;
    let duplicateKeys = false;
    page.on("console", (message) => {
      if (message.text().includes("same key")) duplicateKeys = true;
    });
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (!/^\/rest\/v1\/(expense_payments|expenses)$/.test(path)) return;
      if (["PATCH", "POST", "PUT", "DELETE"].includes(request.method())) writes++;
      if (path.endsWith("/expense_payments") && request.method() === "GET") paymentReads++;
    });
    stage = "sign in";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await page.getByRole("button", { name: "התחבר", exact: true }).click();
    await page.waitForURL(app + "/dashboard");
    stage = "failed initial load and retry";
    const timeline = page.getByRole("region", { name: "ציר זמן תשלומים", exact: true });
    await timeline.getByRole("alert").waitFor();
    assert.equal(await timeline.getByRole("status").count(), 0);
    assert.equal(await timeline.getByRole("meter").count(), 0);
    failPayments = false;
    await page
      .getByRole("alert")
      .filter({ hasText: "נתוני התשלומים" })
      .getByRole("button", { name: "נסו שוב" })
      .click();
    const row = (offset) =>
      timeline.locator("li").filter({
        has: page.getByRole("heading", { name: month.format(new Date(date(offset))), level: 4 }),
      });
    const meter = async (offset, name, amount) => {
      stage = "month " + offset + " scale for " + amount;
      const bar = row(offset).getByRole("meter", { name });
      await bar.waitFor();
      assert.equal(Number(await bar.getAttribute("aria-valuenow")), amount);
      assert.equal(Number(await bar.getAttribute("aria-valuemax")), 377.77);
    };
    await meter(-2, /^שולם/, 123.45);
    assert.equal(await timeline.count(), 1);
    assert.equal(await timeline.getAttribute("dir"), "rtl");
    await meter(-1, /^שולם/, 50.1);
    await meter(0, /^שולם/, 26.45);
    await meter(1, /^רישומים עתידיים/, 33.33);
    await meter(1, /^פתוח לתשלום/, 377.77);
    stage = "cumulative amounts and closed-month comparison";
    for (const [offset, total] of [
      [-2, 123.45],
      [-1, 173.55],
      [0, 200],
    ]) {
      const text = await row(offset).innerText();
      assert.ok(text.includes("שולם במצטבר") && text.includes(money(total)));
    }
    const prior = await row(-1).innerText();
    assert.ok(prior.includes("פחות מהחודש הקודם") && prior.includes(money(73.35)));
    assert.doesNotMatch(await row(0).innerText(), /מהחודש הקודם/);
    assert.doesNotMatch(await row(1).innerText(), /מהחודש הקודם|שולם במצטבר/);
    stage = "totals exclude future records from paid and open amounts";
    for (const [label, total] of [
      ["שולם בפועל", 200],
      ["יתרה פתוחה כוללת", 377.77],
      ["רישומים עתידיים", 33.33],
    ]) {
      await timeline
        .locator("dl")
        .getByText(label, { exact: true })
        .locator("..")
        .getByText(money(total), { exact: true })
        .waitFor();
    }
    stage = "open the correct payment history";
    await row(-1).locator("summary").filter({ hasText: "פירוט החודש" }).click();
    const paymentDate = date(-1, 15).split("-").reverse().join("/");
    const entry = row(-1).getByRole("button", {
      name: new RegExp("(?=.*" + photo + ")(?=.*יתרה)(?=.*" + paymentDate + ")"),
    });
    await entry.waitFor();
    assert.ok(
      await timeline.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await entry.click();
    const history = page.getByRole("heading", { name: "היסטוריית תשלומים", exact: true });
    await history.waitFor();
    const dialog = history.locator("xpath=ancestor::div[.//button[@aria-label='סגור']][1]");
    await dialog.getByRole("heading", { name: photo, exact: true }).waitFor();
    assert.equal(await dialog.getByRole("listitem").count(), 3);
    await dialog.getByRole("button", { name: "סגור", exact: true }).click();
    assert.ok(paymentReads > 0);
    stage = "half-agora rounding across timeline and payment history";
    const depositName = "מקדמה לצילום";
    const { id: depositId } = checked(
      await owner.client
        .from("expenses")
        .insert({
          event_id,
          name: depositName,
          category: "photo",
          price: 1001.35,
          requires_deposit: true,
          deposit_percent: 30,
          deposit_date: date(-1, 15),
          balance_date: date(1, 10),
        })
        .select("id")
        .single(),
      "create rounded deposit",
    );
    const payDeposit = async (amount) =>
      checked(
        await owner.client
          .from("expense_payments")
          .insert({ ...payment(depositId, amount, date(-1, 15)), payment_type: "מקדמה" }),
        "pay deposit",
      );
    await payDeposit(300.4);
    await page.reload();
    await row(-1).locator("summary").click();
    const overdue = row(-1).getByRole("button", { name: /(?=.*מקדמה לצילום)(?=.*באיחור)/ });
    await overdue.getByText(money(0.01), { exact: true }).waitFor();
    await overdue.click();
    await dialog.getByRole("heading", { name: depositName, exact: true }).waitFor();
    await dialog.getByText(money(300.4) + " מתוך " + money(300.41)).waitFor();
    await dialog.getByText("מתוך " + money(700.94)).waitFor();
    await dialog.getByText("שולם חלקית", { exact: true }).first().waitFor();
    await dialog.getByRole("button", { name: "סגור", exact: true }).click();
    stage = "settling the last agora removes only the overdue obligation";
    await payDeposit(0.01);
    await page.reload();
    await row(-1).locator("summary").click();
    await row(-1)
      .getByRole("button", { name: /(?=.*מקדמה לצילום)(?=.*שולם)(?=.*0\.01)/ })
      .waitFor();
    assert.equal(await overdue.count(), 0);
    await row(1).locator("summary").click();
    await row(1)
      .getByRole("button", { name: /(?=.*מקדמה לצילום)(?=.*פתוח לתשלום)/ })
      .getByText(money(700.94), { exact: true })
      .waitFor();
    stage = "expired owner inspects open balance without editing";
    checked(
      await service
        .from("subscriptions")
        .update({
          premium_started_at: new Date(Date.now() - 86400000 * 3).toISOString(),
          premium_expires_at: new Date(Date.now() - 86400000).toISOString(),
          trial_started_at: new Date(Date.now() - 86400000 * 30).toISOString(),
          trial_expires_at: new Date(Date.now() - 86400000 * 9).toISOString(),
        })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "expire local premium",
    );
    await page.reload();
    await row(1).locator("summary").click();
    await row(1)
      .getByRole("button", { name: /(?=.*אלבום תמונות)(?=.*פתוח לתשלום)/ })
      .click();
    await dialog.getByRole("heading", { name: "אלבום תמונות", exact: true }).waitFor();
    assert.equal(
      await dialog
        .getByRole("button", { name: /תשלום חדש|מחק תשלום|ערוך תשלום|שמור פרטי מקדמה/ })
        .count(),
      0,
    );
    await dialog.getByRole("button", { name: "סגור", exact: true }).click();
    stage = "trial hides past and future payments";
    await setPlan(false);
    paymentReads = 0;
    await page.reload();
    await page.getByRole("heading", { name: "תמונת מצב כספית", exact: true }).waitFor();
    assert.equal(await timeline.count(), 0);
    assert.equal(paymentReads, 0);
    assert.equal(writes, 0);
    assert.equal(duplicateKeys, false);
  } finally {
    await context.close();
  }
}

try {
  await exercise(false);
  await exercise(true);
} catch (error) {
  throw Error("Payment trends QA failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
console.log(
  "PASS desktop and mobile payment recovery, scale, totals, history, half-agora deposit, late payment, expiry and Trial gating",
);
