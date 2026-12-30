// Run against tests/local-browser-qa.mjs. Use --realtime for the wedding-os-qa-sync stack.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, service, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const realtime = process.argv.includes("--realtime");
const money = (amount) => amount.toLocaleString("he-IL", { maximumFractionDigits: 2 }) + " ₪";
let stage = "setup";

async function exercise(mobile) {
  const layout = mobile ? "mobile" : "desktop";
  stage = layout + " Premium workspace";
  // The fixture client stays signed in independently of the browser's session.
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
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
    "set local premium",
  );
  const addExpense = async (name, price) =>
    checked(
      await owner.client
        .from("expenses")
        .insert({ event_id, category: "photo", name, price })
        .select("id,name,price")
        .single(),
      "add expense",
    );
  const first = await addExpense("צילום באולם", 100);
  const second = await addExpense("אלבום משפחתי", 200);
  const revised = { ...first, price: 125.5 };
  async function verifyExpenses(expected) {
    const rows = checked(
      await owner.client
        .from("expenses")
        .select("id,name,price")
        .eq("event_id", event_id)
        .order("price"),
      "read expenses",
    );
    assert.deepEqual(rows, expected);
  }
  // Read children independently of the owner's RLS visibility after a parent is removed.
  async function verifyLinked(expenseId, payments, targets) {
    for (const [table, expected] of [
      ["expense_payments", payments],
      ["expense_budget_targets", targets],
    ]) {
      const rows = checked(
        await service.from(table).select("amount").eq("expense_id", expenseId),
        "verify " + table,
      );
      assert.deepEqual(
        rows.map((row) => row.amount),
        expected,
      );
    }
  }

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
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321|54321)\/)/, (ws) =>
      ws.close(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const breakdown = page.getByRole("region", { name: "פירוט כספי לקריאה בלבד" });
    const paid = (amount) =>
      page
        .locator('[aria-label="ציר זמן תשלומים"] dl')
        .getByText("שולם בפועל", { exact: true })
        .locator("..")
        .getByText(money(amount), { exact: true });
    async function ready(expenses, amount = 0, target = null) {
      await paid(amount).waitFor();
      for (const { name, price } of expenses) {
        const row = breakdown.locator("tbody tr").filter({
          has: page.getByRole("rowheader", { name, exact: true }),
        });
        await row.getByText(money(price), { exact: true }).first().waitFor();
        if (target !== null) await row.getByText(money(target), { exact: true }).waitFor();
      }
    }
    async function open(reset = false) {
      await button(reset ? "איפוס הכל" : "מחק").click();
      const heading = page.getByRole("heading", {
        name: reset ? "לאפס את כל ההוצאות?" : "למחוק את ההוצאה?",
        exact: true,
      });
      await heading.waitFor();
      const dialog = heading.locator("..");
      const confirm = dialog.getByRole("button", {
        name: reset ? "כן, אפס הכל" : "מחק",
        exact: true,
      });
      await confirm.waitFor();
      return {
        dialog,
        async submit(expectedCount) {
          const [response] = await Promise.all([
            page.waitForResponse(
              (res) =>
                res.request().method() === "POST" &&
                res.url() === API_URL + "/rest/v1/rpc/delete_workspace_expenses",
            ),
            confirm.click(),
          ]);
          if (expectedCount === null) {
            assert.equal(response.status(), 409);
            await page.locator('[data-sonner-toast][data-type="error"]').first().waitFor();
          } else {
            assert.equal(response.status(), 200);
            assert.equal(await response.json(), expectedCount);
          }
          await heading.waitFor({ state: "hidden" });
        },
      };
    }

    stage = layout + " sign in and load both expenses";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await ready([first, second]);

    stage = layout + " reject the entire stale reset";
    const staleReset = await open(true);
    checked(
      await owner.client
        .from("expenses")
        .update({ price: revised.price })
        .eq("event_id", event_id)
        .eq("id", first.id)
        .select("id")
        .single(),
      "second session price change",
    );
    await staleReset.submit(null);
    await verifyExpenses([revised, second]);
    await ready([revised, second]);

    stage = layout + " reset only the reviewed expenses";
    const reset = await open(true);
    const late = await addExpense("צילום נוסף", 350);
    await reset.submit(2);
    await verifyExpenses([late]);

    stage = layout + " preserve a payment recorded after confirmation opened";
    await page.reload();
    await ready([late]);
    const beforePayment = await open();
    const amount = 80.25;
    checked(
      await owner.client
        .from("expense_payments")
        .insert({ expense_id: late.id, amount, payment_type: "יתרה" })
        .select("id")
        .single(),
      "second session payment",
    );
    if (realtime) await paid(amount).waitFor();
    await beforePayment.submit(null);
    await verifyExpenses([late]);
    await verifyLinked(late.id, [amount], []);
    await ready([late], amount);

    stage = layout + " preserve a revised planning target";
    const targets = () => owner.client.from("expense_budget_targets");
    checked(
      await targets().insert({ expense_id: late.id, amount: 380 }).select("expense_id").single(),
      "initial planning target",
    );
    await page.reload();
    await ready([late], amount, 380);
    const beforeRevision = await open();
    checked(
      await targets()
        .update({ amount: 420 })
        .eq("expense_id", late.id)
        .select("expense_id")
        .single(),
      "second session target change",
    );
    await beforeRevision.submit(null);
    await verifyExpenses([late]);
    await verifyLinked(late.id, [amount], [420]);
    await ready([late], amount, 420);

    stage = layout + " confirm fresh deletion and linked data cleanup";
    const fresh = await open();
    const message = await fresh.dialog.innerText();
    assert.match(message, /תשלומים מקושרים:\s*1\b/);
    assert.match(message, /יעדי תכנון:\s*1\b/);
    await fresh.submit(1);
    await verifyExpenses([]);
    await verifyLinked(late.id, [], []);
    await paid(0).waitFor();
    await button("מחק").waitFor({ state: "hidden" });
  } finally {
    await context.close();
  }
}

try {
  await exercise(false);
  await exercise(true);
} catch (error) {
  throw Error("Expense deletion QA failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
console.log(
  "PASS desktop and mobile atomic reset, late additions, payment and target conflicts, and fresh deletion cascade",
);
