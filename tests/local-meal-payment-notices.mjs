// node tests/local-meal-payment-notices.mjs <qa-directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the isolated sync stack");
const { app, API_URL, service, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const venue = "אולם לפי מנה";
const fixed = "צלם במחיר קבוע";
const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" }).format(new Date());
const day = (offset) => new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);
let stage = "seed a premium event without a budget target";

try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
      })
      .eq("event_id", event_id)
      .select("id")
      .single(),
    "activate premium",
  );
  assert.deepEqual(
    checked(
      await owner.client.from("event_budget_plans").select("amount").eq("event_id", event_id),
      "read budget",
    ),
    [],
  );
  checked(
    await owner.client
      .from("guest_settings")
      .update({ total_invited: 250, attendance_rate: 80, reserve: 5 })
      .eq("event_id", event_id)
      .select("event_id")
      .single(),
    "save conflicting manual count",
  );
  const group = async (size) => {
    const [guest] = await owner.rpc("create_workspace_guest", {
      _event_id: event_id,
      _full_name: "קבוצת בדיקה " + size,
      _group_size: size,
    });
    return guest.id;
  };
  const groups = [await group(60), await group(40)];
  const { id: expense_id } = checked(
    await owner.client
      .from("expenses")
      .insert({
        event_id,
        name: venue,
        category: "venue",
        price: 0,
        meal_price: 100,
        requires_deposit: true,
        deposit_percent: 20,
        deposit_date: day(-1),
        balance_date: day(90),
      })
      .select("id")
      .single(),
    "save venue expense",
  );
  const pay = async (amount) =>
    checked(
      await owner.client
        .from("expense_payments")
        .insert({ expense_id, amount, payment_type: "מקדמה", payment_date: today })
        .select("id")
        .single(),
      "pay deposit",
    );
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  page.setDefaultTimeout(12000);
  const overview = page.getByRole("region", { name: "התראות באירוע" });
  const score = page.getByRole("region", { name: "מדד מצב החתונה" });
  const card = score.getByRole("heading", { name: "תשלומים", exact: true }).locator("../..");
  const deposit = overview.getByRole("link").filter({ hasText: venue });
  const checkWidth = async () =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const openPayments = async () => {
    await page.goto(app + "/notifications");
    await page.getByRole("checkbox", { name: "תשלומים", exact: true }).waitFor();
    await page.getByRole("combobox", { name: "סוג התראה" }).selectOption("payment");
  };
  const notice = page.getByRole("listitem").filter({ hasText: venue });
  const checkDeposit = async (amount, portions) => {
    await openPayments();
    await notice.getByRole("heading", { name: "תשלום באיחור", exact: true }).waitFor();
    const text = await notice.innerText();
    assert.match(text, /מקדמה/);
    assert.ok(text.includes("₪" + amount + " לפי תחזית של " + portions + " מנות"));
    assert.equal(await notice.count(), 1);
    await checkWidth();
  };

  stage = "preview and health score include the overdue venue deposit";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await page.getByRole("button", { name: "התחבר", exact: true }).click();
  await page.waitForURL(app + "/dashboard");
  await deposit.waitFor();
  assert.match(await deposit.innerText(), /תשלום באיחור/);
  assert.match(await deposit.innerText(), /₪1,700 לפי תחזית של 85 מנות/);
  await card.getByText(/טפלו בתשלומים באיחור/).waitFor();
  await card.getByText(/לפי תחזית של 85 מנות/).waitFor();
  await checkWidth();
  stage = "set a conflicting personal calculator preference";
  const manual = page.getByRole("button", { name: /חישוב ידני/ });
  await page.getByRole("button", { name: /מסונכרן מרשימת המוזמנים/ }).click();
  await manual.waitFor();
  assert.equal(
    await page.getByRole("spinbutton", { name: "מספר מוזמנים", exact: true }).inputValue(),
    "250",
  );
  stage = "notification center identifies the estimate";
  await checkDeposit("1,700", 85);
  stage = "opening a meal notice preserves the shared calculation and personal preference";
  await notice.getByRole("link", { name: "לתקציב ולתשלומים" }).click();
  const modal = page.getByRole("button", { name: "סגור", exact: true }).locator("../..");
  await modal.getByRole("heading", { name: venue, exact: true }).waitFor();
  const depositLine = await modal
    .getByText(/מתוך .* · תאריך/)
    .first()
    .innerText();
  assert.ok(depositLine.includes("1,700"));
  await modal.getByText(/תחזית של 85 מנות.*המחשבון נשאר במצב ידני/).waitFor();
  await modal.getByRole("button", { name: "סגור", exact: true }).click();
  await manual.waitFor();
  await (
    mobile
      ? page.getByRole("button", { name: "ניהול תשלומים", exact: true })
      : page.getByTitle("ניהול תשלומים", { exact: true })
  ).click();
  await modal.getByRole("heading", { name: venue, exact: true }).waitFor();
  assert.match(
    await modal
      .getByText(/מתוך .* · תאריך/)
      .first()
      .innerText(),
    /4,100/,
  );
  await modal.getByRole("button", { name: "סגור", exact: true }).click();
  console.log("PASS payment notice opens with the shared amount without overwriting manual mode");
  console.log("PASS overdue meal deposit in both notice views and health without a budget target");

  // 100 invited guests at 80% plus five reserve places, ₪100 each, 20% deposit.
  stage = "one agora still overdue";
  await pay(1699.99);
  await checkDeposit("0.01", 85);
  stage = "the final agora clears the deposit, with the balance still distant";
  await pay(0.01);
  await openPayments();
  await page.getByText("אין התראות מאומתות לתצוגה הזו.", { exact: true }).waitFor();
  await page.goto(app + "/dashboard");
  await card.getByText("100/100", { exact: true }).waitFor();
  await card.getByText(/לפי תחזית של 85 מנות/).waitFor();
  await overview.getByText("אין התראות חדשות בקטגוריות שבחרתם.", { exact: true }).waitFor();
  assert.equal(await deposit.count(), 0);
  console.log("PASS exact deposit threshold follows the list, not the saved manual count");

  stage = "additional invitations reopen the deposit";
  groups.push(await group(5));
  await checkDeposit("80", 89);
  stage = "an empty list excludes the venue and retains fixed payments";
  for (const guestId of groups)
    assert.equal(await owner.rpc("delete_workspace_guest", { _guest_id: guestId }), true);
  stage = "stale notice cannot fall back to the manual count after the guest list disappears";
  await notice.getByRole("link", { name: "לתקציב ולתשלומים" }).click();
  await page.getByRole("alert").filter({ hasText: "קישור התשלום אינו זמין" }).waitFor();
  assert.equal(
    await page.getByRole("heading", { name: "היסטוריית תשלומים", exact: true }).count(),
    0,
  );
  // The source toggle is hidden without groups. The original manual input remains usable.
  const invited = page.getByRole("spinbutton", { name: "מספר מוזמנים", exact: true });
  assert.equal(await invited.inputValue(), "250");
  assert.ok(await invited.isEnabled());
  console.log("PASS stale meal notice never opens the manual commitment");
  stage = "an empty list still allows verified fixed-price reminders";
  checked(
    await owner.client.from("expenses").insert({
      event_id,
      name: fixed,
      category: "photo",
      price: 500,
      balance_date: day(-1),
    }),
    "save fixed expense",
  );
  await openPayments();
  const photo = page.getByRole("listitem").filter({ hasText: fixed });
  await photo.getByRole("heading", { name: "תשלום באיחור", exact: true }).waitFor();
  await page.waitForLoadState("networkidle");
  assert.doesNotMatch(await photo.innerText(), /לפי תחזית/);
  assert.equal(await notice.count(), 0);
  await page.goto(app + "/dashboard");
  await card.getByText(/חסרה תחזית מאומתת/).waitFor();
  await card.getByText("לא זמין", { exact: true }).waitFor();
  console.log("PASS changed counts recompute the estimate, absent counts preserve fixed notices");
} catch (error) {
  throw Error(
    "Meal notices failed at " +
      stage +
      " (" +
      error.name +
      ", " +
      error.stack?.match(/local-meal-payment-notices\.mjs:\d+/)?.[0] +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
