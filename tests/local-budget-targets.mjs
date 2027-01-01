// Run with tests/local-browser-qa.mjs on wedding-os-qa or wedding-os-qa-sync (--realtime).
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
    await context.routeWebSocket("**/*", (ws) => {
      const target = new URL(ws.url());
      target.protocol = "http:";
      if ([app, API_URL].includes(target.origin)) ws.connectToServer();
      else ws.close();
    });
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
    await page.getByRole("button", { name: "בטל שינוי", exact: true }).click();

    const peer = await account();
    const [invite] = await owner.rpc("create_event_invitation", {
      _event_id: event_id,
      _email: peer.email,
      _role: "editor",
    });
    await peer.rpc("accept_event_invitation", { _token: invite.token });

    // Deleting a target and then inserting a different one restarts version at 1.
    // A refresh must update the summary without rebasing an already open draft.
    async function checkReplacement(field, table, column, key, report, clearing) {
      stage = table + (clearing ? " stale DELETE" : " stale PATCH");
      const targets = () => peer.client.from(table);
      const fields = "amount,version,updated_at";
      const read = async () =>
        checked(await targets().select(fields).eq(column, key).maybeSingle(), "stored target");
      const replace = async (amount) => {
        checked(await targets().delete().eq(column, key), "remove target");
        return checked(
          await targets()
            .insert({ [column]: key, amount })
            .select(fields)
            .single(),
          "replace target",
        );
      };
      const refresh = async (amount) => {
        await page.getByRole("button", { name: "רעננו יעדים שמורים" }).click();
        await report
          .getByText(amount + " ₪", { exact: true })
          .first()
          .waitFor();
      };
      const submit = async () => {
        await save(field).click();
        await field.locator("..").getByRole("button", { name: "שמור", exact: true }).waitFor();
      };
      const initial = await replace(214);
      await refresh(214);
      assert.equal(await field.inputValue(), "214");
      await field.fill("333");
      const replacement = await replace(287);
      assert.equal(initial.version, 1);
      assert.equal(replacement.version, initial.version);
      assert.notEqual(replacement.updated_at, initial.updated_at);
      await refresh(287);
      assert.equal(await field.inputValue(), "333");
      const draft = clearing ? "" : "334";
      await field.fill(draft);
      await submit();
      const stored = await read();
      if (stored?.amount !== replacement.amount)
        stage += ` replaced ${replacement.amount} with ${stored?.amount ?? "no row"}`;
      assert.deepEqual(stored, replacement);
      assert.equal(await field.inputValue(), draft);
      await page.getByRole("button", { name: "בטל שינוי", exact: true }).click();
      assert.equal(await field.inputValue(), "287");
      stage = table + (clearing ? " fresh DELETE" : " fresh PATCH");
      await field.fill(clearing ? "" : "390");
      await submit();
      assert.equal((await read())?.amount ?? null, clearing ? null : 390);
      assert.equal(await page.getByRole("button", { name: "בטל שינוי", exact: true }).count(), 0);
    }
    for (const clearing of [false, true]) {
      await checkReplacement(
        event,
        "event_budget_plans",
        "event_id",
        event_id,
        summary.locator("strong"),
        clearing,
      );
      await checkReplacement(expense, "expense_budget_targets", "expense_id", id, rows, clearing);
    }
    console.log(
      "PASS",
      mobile ? "mobile" : "desktop",
      "replacement survives stale PATCH and DELETE on both targets; fresh edits succeed",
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
