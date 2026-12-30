// node tests/local-finance-sync.mjs <isolated wedding-os-qa-sync> [Playwright root] --realtime [--webkit] [--trial-poll]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the local sync stack");
const { API_URL, app, account, checked, service, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage = "setup";

async function exercise(mobile, trial = false) {
  const owner = await account();
  const peer = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  if (!trial)
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: "premium",
          premium_started_at: new Date().toISOString(),
          premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
        })
        .eq("event_id", event_id)
        .select("id")
        .single(),
      "premium",
    );
  const [invitation] = await owner.rpc("create_event_invitation", {
    _event_id: event_id,
    _email: peer.email,
    _role: "editor",
  });
  await peer.rpc("accept_event_invitation", { _token: invitation.token });
  const add = async (name, price) =>
    checked(
      await peer.client
        .from("expenses")
        .insert({
          event_id,
          name,
          price,
          category: "photo",
          ...(!trial && { requires_deposit: true, deposit_percent: 30 }),
        })
        .select("id")
        .single(),
      "add shared expense",
    ).id;
  const id = await add("צילום זוגי", 480);
  if (trial) for (const name of ["פרחים", "טבעות", "הזמנות"]) await add(name, 20);
  const change = async (patch) =>
    checked(
      await peer.client
        .from("expenses")
        .update(patch)
        .eq("event_id", event_id)
        .eq("id", id)
        .select("id")
        .single(),
      "other editor update",
    );
  const verify = async (expected) => {
    const row = checked(
      await peer.client
        .from("expenses")
        .select("name,price,deposit_percent,balance_date")
        .eq("event_id", event_id)
        .eq("id", id)
        .single(),
      "read current fields",
    );
    for (const [key, value] of Object.entries(expected)) assert.equal(row[key], value);
  };
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  try {
    await context.route("**/*", (r) =>
      [API_URL, app].includes(new URL(r.request().url()).origin) ? r.continue() : r.abort(),
    );
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    let writes = 0;
    let reads = 0;
    let paymentReads = 0;
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (u.pathname === "/rest/v1/expense_payments") paymentReads++;
      if (u.pathname !== "/rest/v1/expenses") return;
      if (r.method() === "PATCH") writes++;
      if (r.method() === "GET" && u.searchParams.get("select")?.includes("position")) reads++;
    });
    const button = (name) => page.getByRole("button", { name, exact: true });
    const totals = page
      .getByRole("region", { name: "פירוט כספי לקריאה בלבד" })
      .getByRole("progressbar", { name: "חלק ההתחייבויות שכוסה בתשלומים" });
    const checkTotals = async (cost, paid = 0, timeout = 8000) => {
      const expected = totals.and(
        page.locator('[aria-valuemax="' + cost + '"][aria-valuenow="' + paid + '"]'),
      );
      await expected.waitFor({ timeout });
    };
    // Browser visibility events propagate from the document to window.
    const visible = () =>
      page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
    stage = "login";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    if (trial) {
      stage = "Trial count before remote change";
      const counter = (n) => page.getByText(n + " מתוך 5", { exact: true });
      const checkVisible = async (name) =>
        page.getByText(name, { exact: true }).filter({ visible: true }).first().waitFor();
      await counter(4).waitFor();
      await checkVisible("טבעות");
      const fifth = await add("איפור כלה", 150);
      stage = "Trial background update without focus or navigation";
      await counter(5).waitFor({ timeout: 75000 });
      await checkVisible("איפור כלה");
      await button("הוסף הוצאות ממחירון").click();
      await page.getByText("הגעתם למגבלת 5 הפריטים", { exact: true }).waitFor();
      await button("לא עכשיו").click();
      stage = "Trial after collaborator deletes the fifth item";
      checked(
        await peer.client.from("expenses").delete().eq("id", fifth).select("id").single(),
        "remove fifth",
      );
      await visible();
      await counter(4).waitFor();
      await page
        .getByText("איפור כלה", { exact: true })
        .filter({ visible: true })
        .first()
        .waitFor({ state: "hidden" });
      await button("הוסף הוצאות ממחירון").click();
      await page.getByRole("dialog").waitFor();
      assert.equal(await page.getByText("הגעתם למגבלת 5 הפריטים", { exact: true }).count(), 0);
      assert.equal(paymentReads, 0);
      console.log(
        "PASS Trial 4 -> 5 without navigation, upgrade, 5 -> 4 after focus, market reopens, no payment reads",
      );
      return;
    }
    await checkTotals(480);
    stage = "other editor price after tab becomes visible";
    await change({ price: 600.25 });
    await visible();
    try {
      await checkTotals(600.25, 0, 4200);
    } catch {
      throw Error("committed=" + (await totals.getAttribute("aria-valuemax")) + " reads=" + reads);
    }
    stage = "same-field collision";
    await button("ערוך").click();
    const price = page.getByRole("spinbutton", { name: "מחיר ההוצאה", exact: true });
    await price.fill("610");
    await change({ price: 620 });
    await visible();
    await checkTotals(620);
    assert.equal(await price.inputValue(), "610");
    await button("שמור").click();
    await page
      .locator("[data-sonner-toast]")
      .filter({ hasText: "ההוצאה השתנתה" })
      .first()
      .waitFor();
    assert.equal(await price.inputValue(), "610");
    await verify({ price: 620 });
    await button("ביטול").click();
    stage = "merge different fields";
    await button("ערוך").click();
    const editor = price.locator("xpath=ancestor::*[self::tr or self::div[select]][1]");
    const text = editor.getByRole("textbox");
    await text.fill("צילום זוגי בשקיעה");
    await change({ price: 645.75 });
    await visible();
    await checkTotals(645.75);
    assert.equal(await text.inputValue(), "צילום זוגי בשקיעה");
    await button("שמור").click();
    await button("ערוך").waitFor();
    await verify({ name: "צילום זוגי בשקיעה", price: 645.75 });

    stage = "deposit draft after change of balance date";
    await (
      mobile ? button("ניהול תשלומים") : page.getByTitle("ניהול תשלומים", { exact: true })
    ).click();
    stage = "open deposit form";
    const editDeposit = button("עריכת פרטי מקדמה ויתרה");
    await editDeposit.click();
    const percent = page.getByRole("spinbutton", { name: "אחוז מקדמה" });
    await percent.fill("35");
    stage = "peer edits balance date";
    await change({ balance_date: "2031-06-05", price: 655.75 });
    await visible();
    await checkTotals(655.75);
    stage = "detect stale deposit";
    const before = writes;
    await button("שמור פרטי מקדמה").click();
    await page
      .getByRole("alert")
      .filter({ hasText: /פרטי המקדמה או היתרה השתנו/ })
      .waitFor();
    assert.equal(await percent.inputValue(), "35");
    assert.equal(writes, before);
    stage = "preserve date on fresh edit";
    await button("ביטול").click();
    await editDeposit.click();
    assert.equal(await page.getByLabel("תאריך יתרה").inputValue(), "2031-06-05");
    await percent.fill("35");
    await change({ price: 735.75 });
    await visible();
    await checkTotals(735.75);
    await button("שמור פרטי מקדמה").click();
    await editDeposit.waitFor();
    await verify({ price: 735.75, deposit_percent: 35, balance_date: "2031-06-05" });
    await button("סגור").click();

    stage = "connection restored";
    await context.setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    const second = await add("זר כלה", 137.25);
    checked(
      await peer.client
        .from("expense_payments")
        .insert({
          expense_id: second,
          amount: 37.25,
          payment_type: "מקדמה",
          payment_date: "2026-01-02",
        })
        .select("id")
        .single(),
      "add payment during disconnect",
    );
    await context.setOffline(false);
    await checkTotals(873, 37.25);
    stage = "editor deletes another item";
    checked(
      await peer.client.from("expenses").delete().eq("id", second).select("id").single(),
      "delete linked expense",
    );
    await visible();
    await checkTotals(735.75, 0);
    stage = "failed background read and retry";
    let rejectRead = true;
    let holdRead = false;
    const pendingRead = Promise.withResolvers();
    const releaseRead = Promise.withResolvers();
    await page.route(API_URL + "/rest/v1/expenses?*", async (route) => {
      const url = new URL(route.request().url());
      if (
        route.request().method() === "GET" &&
        url.searchParams.get("select")?.includes("position")
      ) {
        if (rejectRead)
          return route.fulfill({ status: 503, json: { message: "local read failure" } });
        if (holdRead) {
          holdRead = false;
          const response = await route.fetch({ maxRedirects: 0 });
          pendingRead.resolve(true);
          await releaseRead.promise;
          return route.fulfill({ response });
        }
      }
      return route.continue();
    });
    await change({ price: 740 });
    await visible();
    const warning = page.getByRole("alert").filter({ hasText: "רענון ההוצאות נכשל" });
    await warning.waitFor();
    await checkTotals(735.75, 0);
    rejectRead = false;
    await warning.getByRole("button", { name: "נסו שוב" }).click();
    await warning.waitFor({ state: "hidden" });
    await checkTotals(740);
    stage = "old read cannot undo committed write";
    await button("ערוך").click();
    await price.fill("810.55");
    holdRead = true;
    try {
      await visible();
      assert.equal(await Promise.race([pendingRead.promise, page.waitForTimeout(6500)]), true);
      await button("שמור").click();
      await checkTotals(810.55);
    } finally {
      releaseRead.resolve();
    }
    await verify({ price: 810.55 });
    await page.waitForTimeout(300);
    await checkTotals(810.55);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    console.log(
      "PASS shared finances",
      mobile ? "mobile" : "desktop",
      "refresh, drafts, concurrent deposit, offline return, delete, read failure, delayed snapshot",
    );
  } catch (error) {
    const result = error.message?.match(/^committed=[0-9.]+ reads=\d+$/)?.[0];
    throw Error(
      "Shared finances " +
        (mobile ? "mobile" : "desktop") +
        " failed at " +
        stage +
        (result ? " " + result : ""),
    );
  } finally {
    await context.close();
  }
}

try {
  if (process.argv.includes("--trial-poll")) await exercise(true, true);
  else for (const mobile of [false, true]) await exercise(mobile);
} finally {
  await browser.close();
  await cleanupAccounts();
}
