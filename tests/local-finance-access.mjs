// With tests/local-browser-qa.mjs running on wedding-os-qa-sync:
// node tests/local-finance-access.mjs <QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the local sync stack");
const { API_URL, app, account, checked, service, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
let stage = "Premium workspace";
try {
  const owner = await account();
  const peer = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString();
  async function setPlan(plan) {
    const trial = plan === "trial";
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: trial ? "trial" : "premium",
          trial_started_at: day(trial ? -1 : -22),
          trial_expires_at: day(trial ? 20 : -1),
          premium_started_at: trial ? null : day(-2),
          premium_expires_at: trial ? null : day(plan === "expired" ? -1 : 1),
        })
        .eq("event_id", event_id)
        .select("id")
        .single(),
      "local subscription",
    );
  }
  await setPlan("premium");
  const [invite] = await owner.rpc("create_event_invitation", {
    _event_id: event_id,
    _email: peer.email,
    _role: "editor",
  });
  const [{ member_id }] = await peer.rpc("accept_event_invitation", { _token: invite.token });
  const expenses = () => owner.client.from("expenses");
  const payments = () => owner.client.from("expense_payments");
  const { id: expense_id } = checked(
    await expenses()
      .insert({ event_id, category: "photo", name: "צילום זוגי", price: 480 })
      .select("id")
      .single(),
    "expense",
  );
  const eventGoals = () => owner.client.from("event_budget_plans");
  const lineGoals = () => owner.client.from("expense_budget_targets");
  checked(await eventGoals().insert({ event_id, amount: 950 }), "event target");
  checked(await lineGoals().insert({ expense_id, amount: 650 }), "expense target");
  checked(
    await payments()
      .insert({ expense_id, payment_date: "2026-01-02", amount: 100 })
      .select("id")
      .single(),
    "payment",
  );
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(10000);
  await page.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  const button = (name) => page.getByRole("button", { name, exact: true });
  const picker = page.getByLabel("בחירת Workspace");
  const totals = (price, paid) =>
    page
      .getByRole("progressbar", { name: "חלק ההתחייבויות שכוסה בתשלומים" })
      .and(page.locator('[aria-valuemax="' + price + '"][aria-valuenow="' + paid + '"]'))
      .waitFor();
  async function refresh(role) {
    if (role)
      assert.equal(
        await owner.rpc("update_event_member_role", { _member_id: member_id, _role: role }),
        true,
      );
    const next = page.waitForResponse(
      (res) =>
        res.url().endsWith("/rpc/list_my_workspace_access") &&
        res.request().method() === "POST" &&
        res.ok(),
    );
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true })),
    );
    const access = (await (await next).json()).find((row) => row.event_id === event_id);
    assert.equal(access?.workspace_role, role ?? "editor");
    await button("הוסף הוצאה").waitFor({ state: role === "viewer" ? "detached" : "visible" });
    assert.ok((await picker.inputValue()) === event_id);
  }

  stage = "editor login";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(peer.email);
  await page.locator('input[type="password"]').fill(peer.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await picker.selectOption(event_id);
  await totals(480, 100);

  const plan = page.locator("details").filter({ has: page.locator("#event-plan") });
  const eventTarget = plan.locator("#event-plan");
  const expenseTarget = plan.locator("#plan-" + expense_id);
  const planButton = (name) => plan.getByRole("button", { name, exact: true });
  const saveGoal = (field) =>
    field.locator("..").getByRole("button", { name: "שמור", exact: true });
  // The authorized change commits first. Only the HTTP acknowledgement is delayed.
  async function delayEventSave(value, whilePending) {
    const pattern = API_URL + "/rest/v1/event_budget_plans?*";
    const committed = Promise.withResolvers();
    const release = Promise.withResolvers();
    const delivered = Promise.withResolvers();
    let holding = false;
    const hold = async (route) => {
      if (holding || route.request().method() !== "PATCH") return route.fallback();
      holding = true;
      const response = await route.fetch({ maxRedirects: 0 });
      const data = await response.json();
      committed.resolve(
        response.ok() && (Array.isArray(data) ? data[0] : data)?.amount === Number(value),
      );
      await release.promise;
      await route.fulfill({ response });
      delivered.resolve();
    };
    await page.route(pattern, hold);
    try {
      await eventTarget.fill(value);
      await saveGoal(eventTarget).click();
      assert.equal(await Promise.race([committed.promise, page.waitForTimeout(5000)]), true);
      await whilePending();
    } finally {
      release.resolve();
      if (holding) await Promise.race([delivered.promise, page.waitForTimeout(5000)]);
      await page.unroute(pattern, hold);
    }
    await page.waitForLoadState("networkidle");
  }
  const question = page.getByRole("region", { name: "יועץ AI" }).locator("textarea");
  const targetState = async () => [
    await eventTarget.inputValue(),
    await expenseTarget.inputValue(),
    await planButton("בטל שינוי").count(),
    await plan.getByRole("alert").count(),
  ];
  stage = "plan drafts survive ordinary refresh";
  await page.locator("summary").filter({ hasText: "תכנון תקציב" }).click();
  await eventTarget.fill("1250");
  await expenseTarget.fill("660.002");
  await question.fill("שאלת תקציב");
  await refresh();
  assert.deepEqual(await targetState(), ["1250", "660.002", 2, 1]);
  stage = "view and restored edit access show saved targets only";
  await refresh("viewer");
  assert.ok(await eventTarget.isDisabled());
  assert.ok(await expenseTarget.isDisabled());
  const viewerState = await targetState();
  await refresh("editor");
  assert.ok(await eventTarget.isEnabled());
  assert.equal(await question.inputValue(), "שאלת תקציב");
  const restoredState = await targetState();
  const savedState = ["950", "650", 0, 0];
  assert.deepEqual(viewerState, savedState);
  assert.deepEqual(restoredState, savedState);
  stage = "a delayed write must not keep the promoted editor locked";
  await delayEventSave("980", async () => {
    checked(
      await eventGoals()
        .update({ amount: 990 })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "owner changed target",
    );
    const goalRead = page.waitForResponse(
      (r) =>
        r.request().method() === "GET" &&
        r.url().startsWith(API_URL + "/rest/v1/event_budget_plans?") &&
        r.url().includes("version"),
    );
    await refresh("viewer");
    const latest = await (await goalRead).json();
    assert.equal((Array.isArray(latest) ? latest[0] : latest).amount, 990);
    await refresh("editor");
    assert.ok(await eventTarget.isEnabled());
    assert.equal(await eventTarget.inputValue(), "990");
    await eventTarget.fill("1000");
    await saveGoal(eventTarget).click();
    await planButton("בטל שינוי").waitFor({ state: "detached" });
    await eventTarget.fill("1010");
  });
  stage = "a late response cannot replace the new editor's draft";
  assert.equal(await eventTarget.inputValue(), "1010");
  await planButton("בטל שינוי").click();
  assert.equal(await eventTarget.inputValue(), "1000");
  assert.equal(
    checked(
      await eventGoals().select("amount").eq("event_id", event_id).single(),
      "event target after late response",
    ).amount,
    1000,
  );
  stage = "expiry and renewal cannot restore event or expense targets in progress";
  await eventTarget.fill("1020");
  await expenseTarget.fill("680");
  await setPlan("expired");
  await refresh();
  await plan.getByText(/אין הרשאה לערוך אותם/).waitFor();
  assert.deepEqual(await targetState(), ["1000", "650", 0, 0]);
  await setPlan("premium");
  await refresh();
  await saveGoal(eventTarget).waitFor();
  assert.deepEqual(await targetState(), ["1000", "650", 0, 0]);
  console.log("PASS view and restored edit access show only persisted plan targets");

  stage = "ordinary refresh preserves inline draft";
  const price = page.getByRole("spinbutton", { name: "מחיר ההוצאה", exact: true });
  await button("ערוך").click();
  await price.fill("700");
  checked(
    await expenses().update({ price: 490 }).eq("id", expense_id).select("id").single(),
    "peer price",
  );
  await refresh();
  await totals(490, 100);
  assert.equal(await price.inputValue(), "700");
  stage = "guest refetch failure must hide the unreliable forecast and preserve the expense draft";
  const guestsUrl = API_URL + "/rest/v1/rpc/list_workspace_guests*";
  await page.route(guestsUrl, (route) =>
    route.request().method() === "OPTIONS"
      ? route.continue()
      : route.fulfill({
          status: 503,
          headers: { "Access-Control-Allow-Origin": app },
          json: { message: "Temporary guest list outage" },
        }),
  );
  const outage = page.getByRole("alert").filter({ hasText: "רשימת המוזמנים אינה זמינה לחישוב" });
  await delayEventSave("1030", async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await outage.waitFor({ timeout: 18000 });
    assert.equal(await page.getByRole("region", { name: "תחזית כספית" }).count(), 0);
  });
  await page.unroute(guestsUrl);
  await outage.getByRole("button", { name: "נסו לטעון שוב" }).click();
  await totals(490, 100);
  stage = "after guest read recovery the pending price should still be 700";
  assert.equal(await price.inputValue(), "700");
  stage = "a save acknowledged while the forecast was hidden releases the form";
  assert.deepEqual(await targetState(), ["1030", "650", 0, 0]);
  assert.ok(await eventTarget.isEnabled());
  await plan.locator("summary").click();
  console.log("PASS a plan save can finish while the guest source is unavailable");
  stage = "viewer must lose inline editor";
  await refresh("viewer");
  await totals(490, 100);
  assert.equal(await price.count(), 0);
  stage = "promotion must not reopen inline draft";
  await refresh("editor");
  await button("ערוך").waitFor();
  assert.equal(await price.count(), 0);

  const history = page.getByRole("heading", { name: "היסטוריית תשלומים", exact: true });
  const amount = page.getByLabel("סכום", { exact: true });
  async function showHistory(paid) {
    await totals(490, paid);
    if (!(await history.isVisible()))
      await (
        mobile ? button("ניהול תשלומים") : page.getByTitle("ניהול תשלומים", { exact: true })
      ).click();
    await history.waitFor();
  }
  stage = "viewer sees peer payment without edit controls";
  await showHistory(100);
  await button("ערוך תשלום").click();
  await amount.fill("333");
  const revised = { amount: 125.75, note: "עדכון של השותף" };
  checked(
    await payments().update(revised).eq("expense_id", expense_id).select("id").single(),
    "peer payment",
  );
  await refresh("viewer");
  await showHistory(revised.amount);
  const readOnly = page.getByText("התשלומים ופרטי המקדמה זמינים לצפייה בלבד.", { exact: true });
  await readOnly.waitFor();
  await page.getByText(revised.note, { exact: false }).first().waitFor();
  assert.equal(await button("ערוך תשלום").count(), 0);
  assert.equal(await amount.count(), 0);
  stage = "promotion must not revive obsolete payment draft";
  await refresh("editor");
  await showHistory(revised.amount);
  await button("ערוך תשלום").waitFor();
  assert.equal(await amount.count(), 0);
  await button("ערוך תשלום").click();
  assert.equal(await amount.inputValue(), String(revised.amount));
  stage = "expiry during payment and deposit drafts";
  await button("ביטול").click();
  await button("תשלום חדש").click();
  await amount.fill("44");
  await button("עריכת פרטי מקדמה ויתרה").click();
  await button("שמור פרטי מקדמה").waitFor();
  await setPlan("expired");
  await refresh();
  await readOnly.waitFor();
  await totals(490, revised.amount);
  assert.equal(await amount.count(), 0);
  assert.equal(await button("שמור פרטי מקדמה").count(), 0);
  stage = "renewal must not restore old drafts";
  await setPlan("premium");
  await refresh();
  await button("תשלום חדש").waitFor();
  assert.equal(await amount.count(), 0);
  assert.equal(await button("שמור פרטי מקדמה").count(), 0);
  stage = "active Trial closes Premium history until reopened explicitly";
  await setPlan("trial");
  await refresh();
  await page.getByText("1 מתוך 5", { exact: true }).waitFor();
  await history.waitFor({ state: "detached" });
  await setPlan("premium");
  await refresh();
  await totals(490, revised.amount);
  assert.equal(await history.count(), 0);
  await showHistory(revised.amount);
  await button("סגור").click();

  stage = "viewer must lose paid expense deletion confirmation";
  const deletion = page.getByRole("heading", { name: "למחוק את ההוצאה?", exact: true });
  await button("מחק").click();
  await deletion.waitFor();
  await page.getByText("תשלומים מקושרים: 1", { exact: true }).waitFor();
  await refresh("viewer");
  await totals(490, revised.amount);
  assert.equal(await deletion.count(), 0);
  stage = "promotion must not reopen destructive action";
  await refresh("editor");
  await totals(490, revised.amount);
  assert.equal(await deletion.count(), 0);
  stage = "revoking edit access cancels the open market import";
  const market = page.locator('[role="dialog"][aria-labelledby="market-import-title"]');
  await button("הוסף הוצאות ממחירון").click();
  await market.waitFor();
  await refresh("viewer");
  assert.equal(await market.count(), 0);
  await refresh("editor");
  assert.equal(await market.count(), 0);
  assert.deepEqual(
    checked(await expenses().select("price").eq("event_id", event_id), "expense read"),
    [{ price: 490 }],
  );
  assert.deepEqual(
    checked(await payments().select("amount,note").eq("expense_id", expense_id), "payment read"),
    [revised],
  );
  console.log(
    "PASS",
    mobile ? "WebKit mobile" : "Chromium desktop",
    "refresh, downgrade and restore, expiry, renewal, Trial, expense, payment, deletion and market import",
  );
} catch (error) {
  throw Error(
    "Shared financial access failed at " +
      stage +
      " (" +
      error.name +
      ", " +
      error.stack?.match(/local-finance-access\.mjs:\d+/)?.[0] +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
