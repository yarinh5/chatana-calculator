// Start tests/local-browser-qa.mjs with the isolated wedding-os-qa directory first.
// Pass that directory, the optional Playwright package root and optionally --webkit.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, service, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const money = (agorot) =>
  (agorot / 100).toLocaleString("he-IL", { maximumFractionDigits: 2 }) + " ₪";
const person = "דנה לוי";
let stage = "setup";

async function exercise(mobile) {
  stage = "create Trial gifts";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [group] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "משפחת לוי",
    _group_size: 2,
  });
  const member = checked(
    await owner.client
      .from("guest_members")
      .insert({ guest_id: group.id, full_name: person })
      .select("id")
      .single(),
    "create gift recipient",
  );
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" });
  const today = day.format(Date.now());
  const future = day.format(Date.now() + 7 * 86400000);
  const seed = async (agorot, due, status, memberId = null) => {
    const id = randomUUID();
    await owner.rpc("save_guest_gift", {
      ...scope,
      _guest_id: group.id,
      _gift_id: id,
      _member_id: memberId,
      _expected_version: null,
      _payment_method: status === "not_applicable" ? "Bit" : "צ'ק",
      _amount: agorot / 100,
      _received_on: today,
      _check_due_on: due,
      _deposit_status: status,
      _deposited_on: status === "deposited" ? today : null,
      _notes: null,
    });
    return id;
  };
  const dueId = await seed(12345, today, "pending", member.id);
  await seed(9004, future, "pending");
  await seed(5011, null, "pending");
  await seed(8806, future, "deposited");
  await seed(3550, null, "not_applicable");

  const verifyCash = async (received, pending) => {
    const [cash] = await owner.rpc("get_event_gift_balance", scope);
    assert.equal(cash.as_of, today);
    assert.equal(cash.recorded_agorot, 38716);
    assert.equal(cash.received_agorot, received);
    assert.equal(cash.pending_checks_agorot, pending);
    assert.equal(cash.future_gifts_agorot, 8806);
    assert.equal(cash.paid_agorot, null);
  };
  await verifyCash(3550, 26360);
  const before = await owner.rpc("list_guest_gifts", scope);
  assert.equal(before.length, 5);
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const releaseOld = Promise.withResolvers();
  try {
    await context.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    let writes = 0;
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        /\/rpc\/(save|delete)_guest_gift$/.test(new URL(request.url()).pathname)
      )
        writes++;
    });
    stage = "sign in";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await page.getByRole("button", { name: "התחבר", exact: true }).click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/guests");
    const details = page.getByRole("region", { name: "מתנות מפורטות", exact: true });
    const ledger = details.getByRole("region", { name: "פירוט מתנות שנרשמו", exact: true });
    const rows = ledger.getByRole("listitem");
    const checks = ledger.getByRole("combobox", { name: /סינון צ׳קים/ });
    const status = ledger.getByRole("status");
    const verifyFilter = async (filter, amounts) => {
      stage = "check filter " + (filter || "all");
      await checks.selectOption(filter);
      const total = amounts.reduce((sum, n) => sum + n, 0);
      await status.filter({ hasText: money(total) }).waitFor();
      const text = await status.innerText();
      assert.match(text, /קבוצות\s+1\b/);
      assert.match(text, new RegExp("רשומות\\s+" + amounts.length + "\\s+מתוך\\s+5\\b"));
      assert.equal(await rows.count(), amounts.length);
      for (const amount of amounts) await rows.getByText(money(amount), { exact: true }).waitFor();
    };
    const checkLayout = async () => {
      assert.ok(
        await details.evaluate(
          (el) =>
            getComputedStyle(el).direction === "rtl" &&
            el.scrollWidth <= el.clientWidth &&
            document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    };
    await verifyFilter("", [12345, 9004, 5011, 8806, 3550]);
    assert.equal(await details.getByRole("button", { name: "ערוך", exact: true }).count(), 5);
    await checkLayout();
    await verifyFilter("pending", [12345, 9004, 5011]);
    await verifyFilter("undated", [5011]);
    await verifyFilter("deposited", [8806]);
    await verifyFilter("upcoming", [9004, 8806]);
    for (const text of await rows.allInnerTexts()) {
      assert.ok(text.includes(future.split("-").reverse().join("/")));
    }
    stage = "search by member within pending checks";
    await checks.selectOption("pending");
    await rows.getByText(person, { exact: false }).waitFor();
    const search = ledger.getByRole("textbox", { name: /חיפוש|קבוצה או משתתף/ });
    await search.fill("דנה");
    await status.filter({ hasText: money(12345) }).waitFor();
    assert.equal(await rows.count(), 1);
    await search.fill("");
    await verifyFilter("due", [12345]);
    const cash = page.getByRole("region", { name: "תוצאה כספית בפועל" });
    const received = cash.getByText("מתנות שנכללו עד היום", { exact: true }).locator("..");
    await received.getByText(money(3550), { exact: true }).waitFor();
    if (mobile) {
      stage = "hold old balance during check deposit";
      const [old] = await owner.rpc("get_event_gift_balance", scope);
      const path = API_URL + "/rest/v1/rpc/get_event_gift_balance*";
      await page.route(
        path,
        async (route) => {
          await releaseOld.promise;
          await route.fulfill({ json: old }).catch(() => {
            /* previous query may have been aborted */
          });
        },
        { times: 1 },
      );
      const requested = page.waitForRequest(path);
      await cash.getByRole("button", { name: "רענון הסיכום" }).click();
      await requested;
    }
    stage = "deposit today's check";
    await rows.getByRole("button", { name: "ערוך", exact: true }).click();
    if (!mobile && !process.argv.includes("--webkit")) {
      stage = "partial due date must not clear an existing check date";
      const due = details.getByLabel(/תאריך פירעון/);
      await due.focus();
      await due.press("Backspace");
      assert.equal(await due.evaluate((input) => input.validity.badInput), true);
      await details.getByRole("button", { name: "שמור מתנה", exact: true }).click();
      await details.getByRole("alert").filter({ hasText: "השלימו תאריך תקין" }).waitFor();
      assert.equal(writes, 0);
      assert.deepEqual(await owner.rpc("list_guest_gifts", scope), before);
      await due.fill("10000-01-01");
      await details.getByRole("button", { name: "שמור מתנה", exact: true }).click();
      await details.getByRole("alert").filter({ hasText: "השלימו תאריך תקין" }).waitFor();
      assert.equal(writes, 0);
      await due.fill(today);
    }
    await details.getByRole("combobox", { name: /מצב הפקדה/ }).selectOption("deposited");
    const deposited = details.getByLabel("תאריך הפקדה");
    await deposited.fill(today);
    await checkLayout();
    assert.equal(writes, 0);
    await details.getByRole("button", { name: "שמור מתנה", exact: true }).click();
    await details.getByText("המתנה נשמרה.", { exact: true }).waitFor();
    stage = "new balance after deposit without manual refresh";
    await received.getByText(money(15895), { exact: true }).waitFor();
    releaseOld.resolve();
    await checks.waitFor();
    assert.equal(await checks.inputValue(), "due");
    assert.equal(await rows.count(), 0);
    await verifyFilter("deposited", [12345, 8806]);
    await verifyFilter("pending", [9004, 5011]);
    stage = "verify persisted rows and cash after deposit";
    const after = await owner.rpc("list_guest_gifts", scope);
    assert.deepEqual(
      after.map((g) => g.id),
      before.map((g) => g.id),
    );
    for (const gift of after) {
      const original = before.find((g) => g.id === gift.id);
      if (gift.id !== dueId) assert.deepEqual(gift, original);
      else {
        assert.equal(gift.member_id, member.id);
        assert.equal(gift.version, original.version + 1);
        assert.equal(gift.deposit_status, "deposited");
        assert.equal(gift.deposited_on, today);
        assert.equal(gift.check_due_on, today);
      }
    }
    await verifyCash(15895, 14015);
    assert.ok(await received.getByText(money(15895), { exact: true }).isVisible());
    stage = "expired Trial";
    checked(
      await service
        .from("subscriptions")
        .update({
          trial_started_at: new Date(Date.now() - 30 * 86400000).toISOString(),
          trial_expires_at: new Date(Date.now() - 9 * 86400000).toISOString(),
        })
        .eq("event_id", event_id)
        .select("event_id")
        .single(),
      "expire Trial",
    );
    await page.reload();
    await verifyFilter("deposited", [12345, 8806]);
    assert.equal(await details.getByRole("button", { name: /^(ערוך|מחק|הוסף מתנה)$/ }).count(), 0);
    assert.equal(writes, 1);
  } finally {
    releaseOld.resolve();
    await context.close();
  }
}

try {
  await exercise(false);
  await exercise(true);
} catch (error) {
  throw Error("Local gift checks failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
console.log(
  "PASS desktop and mobile check filters, deposit, cash reconciliation and expired Trial",
);
