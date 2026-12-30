// Run against tests/local-browser-qa.mjs with the isolated wedding-os-qa directory.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage = "setup";

async function exercise(mobile) {
  stage = "create workspace";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const { id: vendor_id } = checked(
    await owner.client
      .from("vendors")
      .insert({
        event_id,
        business_name: "צילום לדוגמה",
        category: "צילום",
        initial_quote: 500.99,
      })
      .select("id")
      .single(),
    "supplier",
  );
  const { id } = checked(
    await owner.client
      .from("expenses")
      .insert({
        event_id,
        vendor_id,
        category: "photo",
        name: "צילום האירוע",
        price: 100.01,
      })
      .select("id")
      .single(),
    "expense",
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
    stage = "sign in";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await page.getByRole("button", { name: "התחבר", exact: true }).click();
    await page.waitForURL(app + "/dashboard");
    const plan = page.locator("summary").filter({ hasText: "תכנון תקציב" });
    const event = page.locator("#event-plan");
    const expense = page.locator("#plan-" + id);
    const summary = page.getByRole("region", { name: "פירוט כספי לקריאה בלבד" });
    const save = (field) => field.locator("..").getByRole("button");
    stage = "plan fields";
    await plan.click();
    for (const field of [event, expense]) {
      await field.fill("80000000000000.01");
      assert.equal(await field.getAttribute("aria-invalid"), "true");
      assert.ok(await save(field).isDisabled());
    }
    stage = "save separate event and expense goals";
    await event.fill("125.04");
    await save(event).click();
    await summary.locator("strong").getByText("מתחת ליעד 25.03 ₪", { exact: true }).waitFor();
    await expense.fill("41000000000000.02");
    await save(expense).click();
    const rows = summary.locator("tbody tr");
    const planned = rows.getByText("41,000,000,000,000.02 ₪", { exact: true });
    await planned.first().waitFor();
    stage = "reload and verify expense, category, vendor, event";
    await page.reload();
    await planned.first().waitFor();
    await rows.getByText("צילום לדוגמה", { exact: true }).waitFor();
    assert.equal(await planned.count(), 3);
    assert.equal(await rows.getByText("100.01 ₪", { exact: true }).count(), 3);
    assert.equal(
      await rows.getByText("מתחת ליעד 40,999,999,999,900.01 ₪", { exact: true }).count(),
      3,
    );
    assert.equal(await rows.getByText("לא זמין", { exact: true }).count(), 6);
    await plan.click();
    await expense.waitFor();
    assert.equal(await event.inputValue(), "125.04");
    assert.equal(await expense.inputValue(), "41000000000000.02");
    stage = "reject concurrent edit";
    await expense.fill("150.09");
    const scoped = () => owner.client.from("expense_budget_targets");
    checked(
      await scoped().update({ amount: 101.25 }).eq("expense_id", id).select().single(),
      "second editor",
    );
    await save(expense).click();
    await page.locator("[data-sonner-toast]").filter({ hasText: "היעד לא נשמר" }).first().waitFor();
    assert.equal(await expense.inputValue(), "150.09");
    await rows.getByText("101.25 ₪", { exact: true }).first().waitFor();
    assert.equal(
      checked(await scoped().select("amount").eq("expense_id", id).single(), "stored goal").amount,
      101.25,
    );
  } finally {
    await context.close();
  }
}

try {
  await exercise(false);
  await exercise(true);
} catch (error) {
  throw Error("Budget QA failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
console.log(
  "PASS desktop and mobile budget goals, reload, quote isolation, hidden payments and edit conflict",
);
