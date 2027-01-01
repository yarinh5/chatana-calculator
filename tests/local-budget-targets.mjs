// Run with tests/local-browser-qa.mjs on wedding-os-qa or wedding-os-qa-sync (--realtime).
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage = "setup";
const recovery = process.argv.includes("--recovery");

async function checkRecovery(page, mobile, owner, eventId, expenseId) {
  const peer = await account();
  const [invite] = await owner.rpc("create_event_invitation", {
    _event_id: eventId,
    _email: peer.email,
    _role: "editor",
  });
  await peer.rpc("accept_event_invitation", { _token: invite.token });
  const goals = () => peer.client.from("event_budget_plans");
  const change = async (amount) =>
    checked(
      await goals().update({ amount }).eq("event_id", eventId).select("amount").single(),
      "peer target",
    );
  checked(await goals().insert({ event_id: eventId, amount: 150 }), "event target");
  const event = page.locator("#event-plan");
  const expense = page.locator("#plan-" + expenseId);
  const submit = (input) => input.locator("..").getByRole("button");
  const plan = page.locator("summary").filter({ hasText: "תכנון תקציב" });
  const summary = page.getByRole("region", { name: "פירוט כספי לקריאה בלבד" });
  const health = page.getByRole("region", { name: "מדד מצב החתונה" });
  const overrun = page
    .getByRole("region", { name: "התראות באירוע" })
    .getByText("חריגה ממסגרת התקציב");
  const refresh = page.getByRole("button", { name: "רעננו יעדים שמורים" });
  const cancel = page.getByRole("button", { name: "בטל שינוי", exact: true });
  const stored = (amount) => summary.locator("strong").getByText(amount + " ₪", { exact: true });
  const checkDashboard = async (amount) => {
    await stored(amount).waitFor({ timeout: 4000 });
    const current = health.getByText(new RegExp("מסגרת ₪" + amount + "\\b"));
    try {
      await current.waitFor({ timeout: 4000 });
    } catch {
      stage +=
        " breakdown=" +
        amount +
        " previous health still 150=" +
        (await health.getByText(/מסגרת ₪150/).isVisible()) +
        " alert=" +
        (await overrun.isVisible());
      throw Error("health target out of sync");
    }
    await overrun.waitFor({ state: amount < 100.01 ? "visible" : "hidden", timeout: 4000 });
  };
  await page.clock.install();
  const firstHealth = Promise.withResolvers();
  const release = Promise.withResolvers();
  let holdHealth = mobile;
  let delayedAck;
  let stall;
  let reached;
  const writes = [];
  await page.route(
    (url) =>
      url.origin === API_URL &&
      /^\/rest\/v1\/(event_budget_plans|expense_budget_targets)$/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const method = req.method();
      if (method === "GET" && url.searchParams.get("select") === "amount") {
        if (!holdHealth) return route.continue();
        holdHealth = false;
        const response = await route.fetch({ maxRedirects: 0 });
        firstHealth.resolve(response.ok());
        await release.promise;
        return route.fulfill({ response }).catch(() => {});
      }
      if (method !== "GET") writes.push(method);
      if (stall !== method) return route.continue();
      stall = null;
      const response = await route.fetch({ maxRedirects: 0 });
      reached.resolve(response.ok());
      if ((method === "PATCH" || method === "POST") && delayedAck) {
        await delayedAck.promise;
        return route.fulfill({ response }).catch(() => {});
      }
      await response.dispose();
    },
  );
  const hold = async (method, act) => {
    stall = method;
    reached = Promise.withResolvers();
    await act();
    assert.equal(await Promise.race([reached.promise, page.waitForTimeout(4000)]), true);
  };
  stage = "start separate budget and health reads";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await page.getByRole("button", { name: "התחבר", exact: true }).click();
  await page.waitForURL(app + "/dashboard");
  await plan.click();
  await stored(150).waitFor();
  if (mobile) {
    stage = "old first health read cannot undo a confirmed save";
    try {
      assert.equal(await Promise.race([firstHealth.promise, page.waitForTimeout(4000)]), true);
      await event.fill("80");
      await submit(event).click();
      await stored(80).waitFor();
    } finally {
      release.resolve();
    }
    await checkDashboard(80);
    assert.deepEqual(writes.splice(0), ["PATCH"]);
  } else {
    await checkDashboard(150);
    stage = "peer target updates the plan, dashboard score and alert on manual refresh";
    await event.fill("333");
    await change(80);
    await refresh.click();
    await checkDashboard(80);
    assert.equal(await event.inputValue(), "333");
    await cancel.click();
    assert.equal(await event.inputValue(), "80");
  }
  stage = "stalled read hides stale summary, keeps draft for retry even when panel collapsed";
  await expense.fill("144.01");
  await change(220);
  await hold("GET", () => refresh.click());
  await plan.click();
  await page.clock.fastForward(16000);
  const warning = page.getByRole("alert").filter({ hasText: "יעדי תכנון" });
  await warning.waitFor({ timeout: 4000 });
  assert.equal(await summary.count(), 0);
  await warning.getByRole("button", { name: "נסו שוב" }).click();
  await checkDashboard(220);
  await plan.click();
  assert.equal(await expense.inputValue(), "144.01");
  stage = "missing insert response, verify before editing the same target again";
  await hold("POST", () => submit(expense).click());
  await page.clock.fastForward(16000);
  await cancel.waitFor({ state: "hidden", timeout: 4000 });
  await expense.fill("145.02");
  await submit(expense).click();
  await summary.getByText("145.02 ₪", { exact: true }).first().waitFor();
  stage = "missing event update response, verify summary and dependent dashboard reads";
  await event.fill("70");
  await hold("PATCH", () => submit(event).click());
  await page.clock.fastForward(16000);
  await checkDashboard(70);
  assert.equal(await cancel.count(), 0);
  stage = "partner supersedes a committed request, keep the draft without certifying it";
  await event.fill("50");
  await hold("PATCH", () => submit(event).click());
  await change(160);
  await page.clock.fastForward(16000);
  await checkDashboard(160);
  assert.equal(await event.inputValue(), "50");
  await cancel.click();
  assert.equal(await event.inputValue(), "160");
  stage = "late acknowledgement cannot roll back a newer read in the same session";
  delayedAck = Promise.withResolvers();
  await event.fill("120");
  try {
    await hold("PATCH", () => submit(event).click());
    await change(90);
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true })),
    );
    await checkDashboard(90);
    // Hold the refresh after the acknowledgement so it cannot mask a stale cache write.
    await hold("GET", () => delayedAck.resolve());
    await checkDashboard(90);
    assert.equal(await event.inputValue(), "120");
    await cancel.click();
    assert.equal(await event.inputValue(), "90");
  } finally {
    delayedAck.resolve();
  }
  await page.clock.fastForward(16000);
  await warning.waitFor({ timeout: 4000 });
  await warning.getByRole("button", { name: "נסו שוב" }).click();
  await checkDashboard(90);
  stage = "absence after interrupted deletion cannot certify the write";
  await event.fill("");
  await hold("DELETE", () => submit(event).click());
  await page.clock.fastForward(16000);
  await health.getByText(/אין מסגרת תקציב כוללת שמורה/).waitFor({ timeout: 4000 });
  await overrun.waitFor({ state: "hidden" });
  assert.ok(await cancel.isEnabled());
  await cancel.click();
  assert.equal(await event.inputValue(), "");
  assert.deepEqual(writes, ["POST", "PATCH", "PATCH", "PATCH", "PATCH", "DELETE"]);

  stage = "an insert acknowledgement must not restore a target already deleted by the peer";
  delayedAck = Promise.withResolvers();
  await event.fill("190");
  let restored;
  try {
    await hold("POST", () => submit(event).click());
    checked(
      await goals().delete().eq("event_id", eventId).select().single(),
      "delete inserted target",
    );
    // A changed expense proves that the subsequent combined read reached the UI.
    checked(
      await peer.client
        .from("expense_budget_targets")
        .update({ amount: 175.25 })
        .eq("expense_id", expenseId)
        .select()
        .single(),
      "mark fresh read",
    );
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true })),
    );
    await summary.getByText("175.25 ₪", { exact: true }).first().waitFor();
    await hold("GET", () => delayedAck.resolve());
    await page.getByText("מרעננים יעדים שמורים…").waitFor();
    restored = await stored(190).isVisible();
  } finally {
    delayedAck.resolve();
  }
  stage = "late insert restored deleted target=" + restored + ", recover failed first read";
  checked(await goals().insert({ event_id: eventId, amount: 150 }), "target before reload");
  await hold("GET", () => page.reload());
  await health.getByText(/מסגרת ₪150/).waitFor();
  await page.clock.fastForward(16000);
  await warning.waitFor({ timeout: 4000 });
  await change(80);
  await warning.getByRole("button", { name: "נסו שוב" }).click();
  await checkDashboard(80);
  assert.equal(restored, false);
  assert.equal(writes.length, 7);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log(
    "PASS",
    mobile ? "mobile" : "desktop",
    "budget health and alerts, partner updates, pending reads, lost write responses, no replay",
  );
}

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
    if (recovery) return await checkRecovery(page, mobile, owner, event_id, id);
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
if (!recovery)
  console.log(
    "PASS desktop and mobile budget goals, reload, quote isolation, hidden payments and edit conflict",
  );
