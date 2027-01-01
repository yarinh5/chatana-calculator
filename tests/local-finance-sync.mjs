// node tests/local-finance-sync.mjs <isolated wedding-os-qa-sync> [Playwright root] --realtime [--webkit] [--trial-poll | --payment-edits | --payment-sync | --payment-stall]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the local sync stack");
const { API_URL, app, account, checked, service, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage = "setup";
const paymentEdits = process.argv.includes("--payment-edits");
const paymentSync = process.argv.includes("--payment-sync");
const paymentStall = process.argv.includes("--payment-stall");

async function checkPaymentTimeouts(page, mobile, peer, expenseId, checkTotals) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  await (
    mobile ? button("ניהול תשלומים") : page.getByTitle("ניהול תשלומים", { exact: true })
  ).click();
  const dialog = page
    .getByRole("heading", { name: "היסטוריית תשלומים" })
    .locator("xpath=ancestor::div[.//button[@aria-label='סגור']][1]");
  const amount = dialog.getByLabel("סכום", { exact: true });
  const writes = [];
  let committed;
  let blockVerification = false;
  const verifying = Promise.withResolvers();
  await page.route(API_URL + "/rest/v1/expense_payments?*", async (route) => {
    const method = route.request().method();
    if (
      method === "GET" &&
      blockVerification &&
      new URL(route.request().url()).searchParams.has("id")
    ) {
      verifying.resolve(true);
      return;
    }
    if (!["POST", "PATCH", "DELETE"].includes(method)) return route.continue();
    writes.push(method);
    // The write reaches the local database but its acknowledgement never reaches the UI.
    const response = await route.fetch({ maxRedirects: 0 });
    committed.resolve(response.ok());
    await response.dispose();
  });
  async function stall(action) {
    committed = Promise.withResolvers();
    await button(action).click();
    assert.equal(await Promise.race([committed.promise, page.waitForTimeout(4000)]), true);
    assert.ok(await dialog.getByRole("button", { name: "סגור", exact: true }).isDisabled());
    await page.clock.fastForward(16000);
  }
  stage = "verify stalled POST in payment history without a replay";
  await button("תשלום חדש").click();
  await amount.fill("135");
  await stall("שמור תשלום");
  await amount.waitFor({ state: "hidden", timeout: 4000 });
  await checkTotals(480, 135);
  stage = "verify stalled PATCH against a newer revision";
  await button("ערוך תשלום").click();
  await amount.fill("170");
  await stall("עדכן תשלום");
  await amount.waitFor({ state: "hidden", timeout: 4000 });
  await checkTotals(480, 170);
  stage = "stalled DELETE releases dialog after rereading history without claiming success";
  page.once("dialog", (prompt) => prompt.accept());
  await stall("מחק תשלום");
  await dialog.getByRole("alert").filter({ hasText: "המחיקה לא אושרה" }).waitFor();
  await checkTotals(480, 0);
  assert.ok(await button("תשלום חדש").isEnabled());
  stage = "verification itself stalls, keep draft until the result can be checked";
  blockVerification = true;
  await button("תשלום חדש").click();
  await amount.fill("47");
  await stall("שמור תשלום");
  assert.equal(await Promise.race([verifying.promise, page.waitForTimeout(4000)]), true);
  await page.clock.fastForward(16000);
  await dialog.getByRole("alert").filter({ hasText: "לא הצלחנו לאמת" }).waitFor();
  assert.equal(await amount.inputValue(), "47");
  assert.ok(await button("שמור תשלום").isEnabled());
  await checkTotals(480, 47);
  assert.deepEqual(writes, ["POST", "PATCH", "DELETE", "POST"]);
  assert.deepEqual(
    checked(
      await peer.client.from("expense_payments").select("amount").eq("expense_id", expenseId),
      "check history",
    ),
    [{ amount: 47 }],
  );
  console.log(
    "PASS stalled payment writes, verification, retained draft, no automatic replay",
    mobile ? "mobile" : "desktop",
  );
}

async function checkPaymentEdits(page, mobile, peer, expenseId, checkTotals, eventId) {
  stage = "locate workspace picker";
  const picker = page.getByLabel("בחירת Workspace");
  await picker.waitFor();
  const personalId = await picker
    .locator("option")
    .evaluateAll(
      (options, shared) => options.find((option) => option.value !== shared)?.value,
      eventId,
    );
  assert.ok(personalId);
  stage = "select shared workspace";
  await picker.selectOption(eventId);
  const button = (name) => page.getByRole("button", { name, exact: true });
  stage = "payment summary for shared workspace";
  await checkTotals(480, 100);
  stage = "open payment history";
  await (
    mobile ? button("ניהול תשלומים") : page.getByTitle("ניהול תשלומים", { exact: true })
  ).click();
  const history = page.getByRole("heading", { name: "היסטוריית תשלומים", exact: true });
  const dialog = history.locator("xpath=ancestor::div[.//button[@aria-label='סגור']][1]");
  const amount = dialog.getByLabel("סכום", { exact: true });
  const note = dialog.getByLabel("הערה", { exact: true });
  const failure = dialog.getByRole("alert").filter({ hasText: "העדכון לא אושר" });
  const payments = () => peer.client.from("expense_payments");
  const pattern = API_URL + "/rest/v1/expense_payments?*";
  let mode;
  let blockRead = false;
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  let writes = 0;
  await page.route(pattern, async (route) => {
    if (mode === "switch" && route.request().method() === "GET") {
      const response = await route.fetch({ maxRedirects: 0 });
      pending.resolve(true);
      await release.promise;
      return route.fulfill({ response });
    }
    if (blockRead && route.request().method() === "GET")
      return route.fulfill({ status: 403, json: { message: "unavailable" } });
    if (route.request().method() !== "PATCH") return route.continue();
    writes++;
    if (mode === "normal") return route.continue();
    if (mode === "unchanged") return route.fulfill({ status: 503, json: { message: "offline" } });
    if (mode === "stale") {
      checked(
        await payments()
          .update({ amount: 200.75, note: "תיקון" })
          .eq("expense_id", expenseId)
          .select("id")
          .single(),
        "peer edits first",
      );
      return route.continue();
    }
    const response = await route.fetch({ maxRedirects: 0 });
    assert.equal(response.status(), 200);
    if (mode === "unverified") blockRead = true;
    if (mode === "concurrent") {
      checked(
        await payments()
          .update({ note: "גרסת שותף" })
          .eq("expense_id", expenseId)
          .select("id")
          .single(),
        "peer edits last",
      );
    }
    if (mode === "gateway") return route.fulfill({ status: 502, json: { message: "gateway" } });
    return route.abort("failed");
  });
  for (const [scenario, paid, success] of [
    ["normal", 110.5, true],
    ["lost", 125.25, true],
    ["unchanged", 125.25, false],
    ["gateway", 150.5, true],
    ["concurrent", 180, false],
    ["stale", 200.75, false],
    ["unverified", 215.25, false],
  ]) {
    stage = "payment " + scenario;
    mode = scenario;
    await button("ערוך תשלום").click();
    await amount.fill(String(paid));
    await note.fill("תיקון");
    const before = writes;
    await button("עדכן תשלום").click();
    if (mode === "unverified") {
      await failure.waitFor();
      blockRead = false;
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    }
    await checkTotals(480, paid);
    const record = checked(
      await payments().select("amount,note").eq("expense_id", expenseId).single(),
      "one saved record",
    );
    assert.equal(record.amount, paid);
    assert.equal(record.note, mode === "concurrent" ? "גרסת שותף" : "תיקון");
    stage += " database paid=" + record.amount + ", form result";
    if (success) {
      await amount.waitFor({ state: "hidden", timeout: 3000 });
      assert.equal(await failure.count(), 0);
    } else {
      await failure.waitFor();
      assert.equal(await amount.inputValue(), String(paid));
      assert.equal(await note.inputValue(), "תיקון");
      await dialog.getByRole("button", { name: "ביטול", exact: true }).click();
    }
    assert.equal(writes, before + 1);
    await dialog
      .getByText("נותר", { exact: true })
      .locator("..")
      .getByText(480 - paid + " ₪", { exact: true })
      .waitFor();
  }
  stage = "switch workspace during verification";
  await page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "פרטי התשלום אומתו" })
    .first()
    .waitFor({ state: "hidden" });
  await button("ערוך תשלום").click();
  await amount.fill("245");
  mode = "switch";
  try {
    await button("עדכן תשלום").click();
    assert.equal(await Promise.race([pending.promise, page.waitForTimeout(6000)]), true);
    await picker.selectOption(personalId);
    await history.waitFor({ state: "hidden" });
  } finally {
    release.resolve();
  }
  mode = "done";
  await picker.selectOption(eventId);
  await checkTotals(480, 245);
  assert.equal(await history.count(), 0);
  assert.equal(
    await page.locator("[data-sonner-toast]").filter({ hasText: "פרטי התשלום אומתו" }).count(),
    0,
  );
  assert.equal(writes, 8);
  console.log(
    "PASS payment edits",
    mobile ? "mobile" : "desktop",
    "normal, lost PATCH, unchanged version, 502, conflicting note, stale write, failed verification, balances, workspace switch",
  );
}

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
  if (paymentEdits) {
    checked(
      await peer.client
        .from("expense_payments")
        .insert({
          expense_id: id,
          amount: 100,
          payment_date: "2026-01-02",
          payment_type: "מקדמה",
        })
        .select("id")
        .single(),
      "seed payment",
    );
  }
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
    // Keep REST available while simulating a network that cannot carry WebSockets.
    const polling = paymentSync && mobile;
    await context.routeWebSocket(
      paymentEdits || paymentStall || polling ? /.*/ : /^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/,
      (ws) => ws.close(),
    );
    const page = await context.newPage();
    if (polling || paymentStall) await page.clock.install();
    page.setDefaultTimeout(10000);
    let writes = 0;
    let reads = 0;
    let paymentReads = 0;
    let ledgerReads = 0;
    page.on("request", (r) => {
      const u = new URL(r.url());
      if (u.pathname === "/rest/v1/expense_payments") paymentReads++;
      if (
        u.pathname === "/rest/v1/expense_payments" &&
        r.method() === "GET" &&
        u.searchParams.get("select")?.includes("payment_method")
      )
        ledgerReads++;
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
    const actor = paymentEdits ? peer : owner;
    await page.locator('input[type="email"]').fill(actor.email);
    await page.locator('input[type="password"]').fill(actor.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    if (paymentEdits)
      return await checkPaymentEdits(page, mobile, owner, id, checkTotals, event_id);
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
    if (paymentStall) return await checkPaymentTimeouts(page, mobile, peer, id, checkTotals);
    if (paymentSync) {
      const ledger = () => peer.client.from("expense_payments");
      const checkChange = async (action, expected) => {
        stage = action + " by collaborator with " + (polling ? "WebSockets blocked" : "Realtime");
        if (polling) await page.clock.fastForward(61000);
        try {
          await checkTotals(480, expected, 8500);
        } catch {
          stage +=
            " paid=" + (await totals.getAttribute("aria-valuenow")) + " ledgerReads=" + ledgerReads;
          throw Error("Payment change not reflected");
        }
      };
      const row = checked(
        await ledger()
          .insert({
            expense_id: id,
            amount: 101.75,
            payment_type: "מקדמה",
            payment_date: "2026-01-02",
          })
          .select("id")
          .single(),
        "peer adds payment",
      );
      await checkChange("insert", 101.75);
      checked(
        await ledger().update({ amount: 121.25 }).eq("id", row.id).select("id").single(),
        "peer changes payment",
      );
      await checkChange("update", 121.25);
      const dialog = page
        .getByRole("heading", { name: "היסטוריית תשלומים", exact: true })
        .locator("xpath=ancestor::div[.//button[@aria-label='סגור']][1]");
      const draftAmount = dialog.getByLabel("סכום", { exact: true });
      if (polling) {
        stage = "start another payment while viewing the last balance";
        await button("ניהול תשלומים").click();
        await button("תשלום חדש").click();
        await draftAmount.fill("45");
      }
      checked(
        await ledger().delete().eq("id", row.id).select("id").single(),
        "peer removes payment",
      );
      if (polling) {
        stage = "missed deletion and stalled payment read";
        const warning = page
          .getByRole("alert")
          .filter({ hasText: "מוצגים הנתונים האחרונים שנטענו" });
        const stalled = Promise.withResolvers();
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        let attempts = 0;
        await page.route(API_URL + "/rest/v1/expense_payments?*", async (route) => {
          const fields = new URL(route.request().url()).searchParams.get("select");
          if (!fields?.includes("payment_method")) return route.continue();
          if (++attempts === 1) {
            stalled.resolve(true);
            return;
          }
          if (attempts === 2)
            return route.fulfill({ status: 403, json: { message: "unavailable" } });
          started.resolve(true);
          await release.promise;
          return route.continue();
        });
        try {
          await page.clock.fastForward(61000);
          assert.equal(await Promise.race([stalled.promise, page.waitForTimeout(5000)]), true);
          await page.clock.fastForward(16000);
          await warning.waitFor({ timeout: 3500 });
          const denied = page.waitForResponse(
            (res) => res.url().includes("/expense_payments?") && res.status() === 403,
          );
          await warning.getByRole("button", { name: "נסו שוב" }).click();
          await denied;
          await warning.getByRole("button", { name: "נסו שוב" }).waitFor();
          stage = "stale balance warning inside the open payment dialog";
          assert.equal(
            await dialog
              .getByRole("alert")
              .filter({ hasText: "מוצגים הנתונים האחרונים שנטענו" })
              .count(),
            1,
          );
          assert.ok(await warning.getByRole("button", { name: "נסו שוב" }).isEnabled());
          stage = "keep stale balance warning until a successful payment read";
          await page.clock.fastForward(61000);
          assert.equal(await Promise.race([started.promise, page.waitForTimeout(5000)]), true);
          await page.clock.fastForward(6000);
          assert.equal(attempts, 3);
          assert.ok(await warning.isVisible());
          assert.ok(await warning.getByRole("button", { name: "מרעננים..." }).isDisabled());
        } finally {
          release.resolve();
        }
        await checkTotals(480, 0);
        await warning.waitFor({ state: "hidden" });
        await dialog.getByText("עדיין לא נרשמו תשלומים.").waitFor();
        assert.equal(await draftAmount.inputValue(), "45");
      } else await checkChange("delete", 0);
      assert.ok(ledgerReads >= 4);
      console.log(
        "PASS peer payments 0 -> 101.75 -> 121.25 -> 0 without focus or navigation",
        polling ? "mobile without WebSockets" : "desktop Realtime",
      );
      return;
    }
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
    const balance = page.getByLabel("תאריך יתרה");
    assert.equal(await balance.inputValue(), "2031-06-05");
    if (!mobile && !process.argv.includes("--webkit")) {
      stage = "incomplete payment schedule must not clear a stored date";
      const deposit = page.getByLabel("תאריך מקדמה");
      const required = page.getByRole("checkbox", { name: "נדרשת מקדמה" });
      const warning = page.getByRole("alert").filter({ hasText: "השלימו תאריך תקין" });
      await balance.focus();
      await balance.press("Backspace");
      assert.equal(await balance.evaluate((input) => input.validity.badInput), true);
      await button("שמור פרטי מקדמה").click();
      await warning.waitFor();
      assert.equal(writes, before);
      await verify({ balance_date: "2031-06-05" });
      await balance.fill("2031-06-05");
      await warning.waitFor({ state: "hidden" });
      await deposit.fill("2031-04-02");
      await deposit.press("Backspace");
      assert.equal(await deposit.evaluate((input) => input.validity.badInput), true);
      await required.click();
      assert.equal(await required.isChecked(), true);
      await warning.waitFor();
      assert.equal(writes, before);
      await deposit.fill("2031-04-02");
      await warning.waitFor({ state: "hidden" });
      await deposit.fill("");
    }
    await percent.fill("35");
    await change({ price: 735.75 });
    await visible();
    await checkTotals(735.75);
    await button("שמור פרטי מקדמה").click();
    await editDeposit.waitFor();
    await verify({ price: 735.75, deposit_percent: 35, balance_date: "2031-06-05" });
    stage = "intentionally clear an optional balance date";
    await editDeposit.click();
    await balance.fill("");
    await button("שמור פרטי מקדמה").click();
    await editDeposit.waitFor();
    await verify({ balance_date: null });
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
