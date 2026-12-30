// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-gift-balance.mjs <wedding-os-qa directory> [Playwright package root] [--realtime [--payment-notices]] [--webkit]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

const [, , directory, packageRoot] = process.argv;
// Use --realtime with the isolated wedding-os-qa-sync stack on 45321.
const realtime = process.argv.includes("--realtime");
const paymentNotices = process.argv.includes("--payment-notices");
if (paymentNotices && !realtime) throw Error("Use --realtime for notice checks");
const project = realtime ? "wedding-os-qa-sync" : "wedding-os-qa";
const port = realtime ? 45321 : 54321;
if (
  !directory ||
  /^project_id\s*=\s*"([^"]+)"\s*$/m.exec(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )?.[1] !== project
)
  throw Error("Select the isolated " + project + " workspace");

function localKeys() {
  try {
    return JSON.parse(
      execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    throw Error("Unable to read local Supabase status");
  }
}
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = localKeys();
if (API_URL !== `http://127.0.0.1:${port}` || !ANON_KEY || !SERVICE_ROLE_KEY)
  throw Error("Local keys required");
const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium, webkit } = require("playwright");
function checked({ error, data }, action) {
  if (error)
    throw Error(
      "Local gift balance fixture failed at " + action + " (" + (error.code ?? "unknown") + ")",
    );
  return data;
}

async function seed(userId, credentials, premium) {
  const owner = createClient(API_URL, ANON_KEY, options);
  checked(await owner.auth.signInWithPassword(credentials), "sign in");
  const { id: eventId } = checked(
    await owner.from("events").select("id").eq("owner_id", userId).single(),
    "owner event",
  );
  if (premium) {
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: "premium",
          premium_started_at: new Date().toISOString(),
          premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
        })
        .eq("event_id", eventId)
        .select("event_id")
        .single(),
      "Premium fixture",
    );
  }
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" });
  const today = day.format(Date.now());
  const future = day.format(Date.now() + 10 * 86400000);
  const [group] = checked(
    await owner.rpc("create_workspace_guest", {
      _event_id: eventId,
      _full_name: "קבוצת בדיקת סיכום",
      _group_size: 2,
    }),
    "create group",
  );
  // Several gifts for one group. The compatibility total on guests must not be
  // added again or treated as the sum of gifts already received.
  async function gift(amount, method, received, due = null, deposited = null) {
    checked(
      await owner.rpc("save_guest_gift", {
        _event_id: eventId,
        _guest_id: group.id,
        _gift_id: randomUUID(),
        _expected_version: null,
        _member_id: null,
        _amount: amount,
        _payment_method: method,
        _received_on: received,
        _check_due_on: due,
        _deposit_status:
          method === "צ'ק" ? (deposited ? "deposited" : "pending") : "not_applicable",
        _deposited_on: deposited,
        _notes: null,
      }),
      "save gift",
    );
  }
  await gift(1200.15, "מזומן", null);
  await gift(34.11, "Bit", today);
  await gift(265.89, "צ'ק", today, today, today);
  // A future due date must not count a pending check in two buckets.
  await gift(300.01, "צ'ק", today, today);
  await gift(3.02, "צ'ק", today, future);
  await gift(222.22, "העברה", future);
  await gift(444.44, "צ'ק", today, today, future);
  await gift(111.11, "צ'ק", today, future, today);
  await gift(10.1, "PayBox", future);
  if (!premium) return null;

  const { id: expenseId } = checked(
    await owner
      .from("expenses")
      .insert({
        event_id: eventId,
        name: "ספק לבדיקה",
        category: "photo",
        price: 5000,
        ...(paymentNotices ? { balance_date: "2025-02-02" } : {}),
      })
      .select("id")
      .single(),
    "create expense",
  );
  const { id: paidId } = checked(
    await owner
      .from("expense_payments")
      .insert({
        expense_id: expenseId,
        amount: 1000.14,
        payment_date: today,
      })
      .select("id")
      .single(),
    "record current payment",
  );
  checked(
    await owner.from("expense_payments").insert({
      expense_id: expenseId,
      amount: 600.17,
      payment_date: future,
    }),
    "record future payment",
  );
  const updatePaid = async (amount) => {
    checked(
      await owner
        .from("expense_payments")
        .update({ amount })
        .eq("id", paidId)
        .eq("expense_id", expenseId)
        .select("id")
        .single(),
      "change current payment",
    );
  };
  return { owner, eventId, expenseId, today, future, updatePaid };
}

const button = (root, name) => root.getByRole("button", { name, exact: true });
const endpoint = API_URL + "/rest/v1/rpc/get_event_gift_balance";
const isPaymentRequest = (request) =>
  request.url().split("?")[0] === API_URL + "/rest/v1/expense_payments";
const netLabels = ["רווח על בסיס מזומן", "איזון על בסיס מזומן", "הפסד על בסיס מזומן"];
const paidLabel = "שולם לספקים עד היום";
const futureLabel = "תשלומים למועד עתידי";
const money = (amount) => amount.toLocaleString("he-IL", { maximumFractionDigits: 2 }) + " ₪";
// Recorded gifts include pending and future amounts. The five checks belong
// to the same group and must contribute once each to the amount, once together to its count.
const methodAgorot = new Map([
  ["מזומן", 120015],
  ["צ'ק", 112447],
  ["העברה", 22222],
  ["Bit", 3411],
  ["PayBox", 1010],
]);
const totalAgorot = 259105;

async function watchDashboardLedger(page, deny) {
  const pattern = API_URL + "/rest/v1/rpc/list_guest_gifts*";
  const selections = [];
  await page.route(pattern, (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.continue();
    const fields = new URL(request.url()).searchParams.get("select") ?? "";
    selections.push(fields.split(",").sort().join(","));
    if (!deny) return route.continue();
    return route.fulfill({
      status: 403,
      headers: { "Access-Control-Allow-Origin": app },
      json: { message: "Synthetic QA denial", code: "42501" },
    });
  });
  return async () => {
    const chart = page.getByRole("region", { name: "מתנות שנשמרו", exact: true });
    const bars = chart.getByRole("progressbar");
    if (deny) {
      await chart
        .getByText(/לא ניתן לטעון את נתוני המתנות\./)
        .first()
        .waitFor();
      assert.equal(await bars.count(), 0);
      deny = false;
      await button(chart, "נסו שוב").click();
    }
    await chart
      .getByText(money(totalAgorot / 100) + " · 1 קבוצה עם מתנה", { exact: true })
      .waitFor();
    assert.ok(
      selections.length &&
        selections.every((fields) => fields === "amount,event_id,guest_id,id,payment_method"),
      "Dashboard should request only gift identity, amount and payment method",
    );
    await page.unroute(pattern);
    assert.equal(await bars.count(), methodAgorot.size);
    let total = 0;
    for (const [method, cents] of methodAgorot) {
      const bar = chart.getByRole("progressbar", {
        name: "מתנות לפי אמצעי תשלום: " + method,
        exact: true,
      });
      const value = Number(await bar.getAttribute("aria-valuenow"));
      assert.equal(value, cents / 100);
      assert.equal(Number(await bar.getAttribute("aria-valuemax")), totalAgorot / 100);
      assert.ok(/·\s*(?:1 קבוצה|קבוצה אחת)\s*$/.test(await bar.locator("..").innerText()));
      total += Math.round(value * 100);
    }
    assert.equal(total, totalAgorot);
  };
}

async function verifyGuestMethods(page) {
  const summary = page.getByRole("region", { name: "סיכום מתנות", exact: true });
  const methods = summary
    .getByRole("heading", { name: "לפי אמצעי תשלום", exact: true })
    .locator("..");
  for (const [method, cents] of methodAgorot) {
    const row = methods.getByText(method + " · קבוצה אחת", { exact: true }).locator("..");
    await row.getByText(money(cents / 100), { exact: true }).waitFor();
  }
  assert.equal(await methods.getByText(/ · קבוצה אחת$/).count(), methodAgorot.size);
  const ledger = page.getByRole("region", { name: "פירוט מתנות שנרשמו", exact: true });
  const filter = ledger.getByRole("combobox", { name: /אמצעי תשלום/ });
  const entries = ledger.getByRole("listitem");
  assert.equal(await entries.count(), 9);
  await filter.selectOption("Bit");
  await entries.getByText(money(34.11), { exact: true }).waitFor();
  assert.equal(await entries.count(), 1);
  await filter.selectOption("צ'ק");
  assert.equal(await entries.count(), 5);
  await filter.selectOption("");
  assert.equal(await entries.count(), 9);
  const details = page.getByRole("region", { name: "מתנות מפורטות", exact: true });
  for (const [label, amount] of [
    ["צ׳קים שטרם הופקדו", 303.03],
    ["צ׳קים עתידיים שטרם הופקדו", 3.02],
  ]) {
    await details
      .getByText(label, { exact: true })
      .locator("..")
      .getByText(money(amount), { exact: true })
      .waitFor();
  }
  for (const [label, expected] of [
    ["סה״כ מתנות", money(totalAgorot / 100)],
    ["קבוצות עם מתנה", "1"],
    ["ממוצע לקבוצה", money(totalAgorot / 100)],
  ]) {
    await summary
      .getByText(label, { exact: true })
      .locator("..")
      .getByText(expected, { exact: true })
      .waitFor();
  }
}

async function verifySummary(region, balance = null) {
  const present = [
    ["מתנות שנכללו עד היום", 1500.15],
    ["צ׳קים שטרם הופקדו", 303.03],
    ["מתנות למועד עתידי", 787.87],
  ];
  if (balance) {
    present.push([paidLabel, balance.paid], [futureLabel, 600.17], [balance.label, balance.amount]);
  }
  await region.getByText(present.at(-1)[0], { exact: true }).waitFor();
  // Match each amount to its own term, never the gift ledger or another summary row.
  const rows = await region.locator("dt").evaluateAll((terms) =>
    terms.map((term) => [
      term.innerText.trim(),
      term.parentElement
        .querySelector(":scope > dd")
        ?.innerText.replace(/[\u200e\u200f]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    ]),
  );
  for (const [label, amount] of present) {
    const matches = rows.filter(([term]) => term === label);
    const expected = money(amount);
    assert.ok(
      matches.length === 1 && matches[0][1] === expected,
      "Missing or incorrect amount for " + label,
    );
  }
  const hidden = [paidLabel, futureLabel, ...netLabels].filter(
    (label) => !present.some(([term]) => term === label),
  );
  for (const label of hidden)
    assert.equal(
      await region.getByText(label, { exact: true }).count(),
      0,
      "Unexpected metric " + label,
    );
  assert.ok(
    await region.evaluate(
      (el) =>
        getComputedStyle(el).direction === "rtl" &&
        el.scrollWidth <= el.clientWidth &&
        document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
    "RTL or horizontal overflow in gift balance",
  );
}

async function checkDashboardPayments(page, mobile, fixture, stream) {
  const timeline = page.getByRole("region", { name: "ציר זמן תשלומים", exact: true });
  const snapshot = page
    .getByRole("heading", { name: "תמונת מצב כספית", exact: true })
    .locator("..");
  const history = page.getByRole("heading", { name: "היסטוריית תשלומים", exact: true });
  await snapshot.waitFor();
  if (!fixture) {
    assert.equal(await timeline.count(), 0);
    assert.equal(await history.count(), 0);
    return;
  }

  const moneyIn = async (scope, label, amount) => {
    await scope
      .getByText(label, { exact: true })
      .locator("..")
      .getByText(money(amount), { exact: true })
      .waitFor();
  };
  const totals = async (paid, remaining, future) => {
    await moneyIn(timeline, "שולם בפועל", paid);
    await moneyIn(timeline, "יתרה פתוחה כוללת", remaining);
    await moneyIn(timeline, "רישומים עתידיים", future);
    await moneyIn(snapshot, "התחייבות", 5000);
    await moneyIn(snapshot, "שולם", paid);
    await moneyIn(snapshot, "נותר", remaining);
  };
  await totals(1000.14, 3999.86, 600.17);
  const open = mobile
    ? button(page, "ניהול תשלומים")
    : page.getByTitle("ניהול תשלומים", { exact: true });
  if (paymentNotices) return checkPaymentNotices(page, fixture, stream, totals, open, history);
  if (stream) return checkPaymentStream(page, fixture, stream, totals, open, history);
  await open.click();
  await history.waitFor();
  const dialog = history.locator("xpath=ancestor::div[.//button[@aria-label='סגור']][1]");
  // Identify the record by its distinct amount, even after both dates become today.
  const row = dialog
    .getByRole("listitem")
    .filter({ has: page.getByText(money(600.17), { exact: true }) });
  const badge = row.getByText(/תשלום עתידי/);
  const checkDialog = async (paid, remaining, isFuture) => {
    await moneyIn(dialog, "שולם", paid);
    await moneyIn(dialog, "נותר", remaining);
    assert.equal(await dialog.getByRole("listitem").count(), 2);
    assert.equal(await badge.count(), isFuture ? 1 : 0);
  };
  const changeDate = async (from, to) => {
    await button(row, "ערוך תשלום").click();
    const date = dialog.locator('input[type="date"]');
    const submit = button(dialog, "עדכן תשלום");
    const warning = submit.locator("../..").getByText(/תשלום עתידי/);
    assert.equal(await date.inputValue(), from);
    assert.equal(await warning.count(), from === fixture.future ? 1 : 0);
    await date.fill(to);
    assert.equal(await warning.count(), to === fixture.future ? 1 : 0);
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => isPaymentRequest(r.request()) && r.request().method() === "PATCH",
      ),
      submit.click(),
    ]);
    assert.ok(response.ok(), "Payment update failed");
    const saved = await response.json();
    assert.ok(saved.payment_date === to && saved.amount === 600.17, "Wrong payment update");
    await submit.waitFor({ state: "hidden" });
  };
  await checkDialog(1000.14, 3999.86, true);
  await changeDate(fixture.future, fixture.today);
  await checkDialog(1600.31, 3399.69, false);
  await totals(1600.31, 3399.69, 0);
  await changeDate(fixture.today, fixture.future);
  await checkDialog(1000.14, 3999.86, true);
  await totals(1000.14, 3999.86, 600.17);
  await checkPaymentWrites(page, dialog, fixture, totals);
  await button(dialog, "סגור").click();
  await history.waitFor({ state: "hidden" });
}

async function checkPaymentWrites(page, dialog, fixture, totals) {
  const { owner, expenseId, today, future } = fixture;
  await button(dialog, "עריכת פרטי מקדמה ויתרה").click();
  await dialog.getByLabel("נדרשת מקדמה").check();
  await dialog.getByLabel("אחוז מקדמה").fill("35");
  await dialog.getByLabel("תאריך מקדמה").fill(today);
  await dialog.getByLabel("תאריך יתרה").fill(future);
  await button(dialog, "שמור פרטי מקדמה").click();
  await dialog.getByText("מקדמה (35%)", { exact: true }).waitFor();
  assert.deepEqual(
    checked(
      await owner
        .from("expenses")
        .select("requires_deposit,deposit_percent,deposit_date,balance_date")
        .eq("id", expenseId)
        .single(),
      "read deposit",
    ),
    { requires_deposit: true, deposit_percent: 35, deposit_date: today, balance_date: future },
  );

  const note = "בדיקת שמירה חוזרת";
  const records = async () =>
    checked(
      await owner
        .from("expense_payments")
        .select("id,amount")
        .eq("expense_id", expenseId)
        .eq("note", note),
      "payment reconciliation",
    );
  const save = button(dialog, "שמור תשלום");
  const amount = dialog.getByLabel("סכום", { exact: true });
  const startSamePayment = async () => {
    await button(dialog, "תשלום חדש").click();
    await amount.fill("320.18");
    await dialog.getByLabel("הערה", { exact: true }).fill(note);
  };
  const pattern = API_URL + "/rest/v1/expense_payments*";
  const attempts = [];
  let offline = false;
  let dropReply = true;
  await page.route(pattern, async (route) => {
    const request = route.request();
    if (request.method() === "GET" && offline) return route.abort("failed");
    if (request.method() === "POST") {
      attempts.push(request.postDataJSON().id);
      if (dropReply) {
        // Commit under real RLS. Lose the response, and on the first run also block read-back.
        dropReply = false;
        const response = await route.fetch({ maxRedirects: 0 });
        assert.ok(response.ok());
        await response.dispose();
        offline = attempts.length === 1;
        return route.abort("failed");
      }
    }
    return route.continue();
  });
  await startSamePayment();
  await save.click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await amount.inputValue(), "320.18");
  const committed = await records();
  assert.equal(committed.length, 1);
  assert.equal(attempts[0], committed[0].id);
  offline = false;

  // Different data with a reused ID must neither overwrite the original nor report success.
  await amount.fill("320.19");
  await save.click();
  await dialog.getByText(note, { exact: false }).waitFor();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await amount.inputValue(), "320.19");
  assert.deepEqual(await records(), committed);
  await amount.fill("320.18");
  await save.click();
  // The button changes its label during a save. Only the field disappearing proves completion.
  await amount.waitFor({ state: "hidden" });
  assert.deepEqual(await records(), committed);
  assert.deepEqual(attempts, Array(3).fill(committed[0].id));
  await totals(1320.32, 3679.68, 600.17);
  const entries = dialog.getByRole("listitem").filter({ hasText: note });
  assert.equal(await entries.count(), 1, "Retry counted the same payment twice in the UI");

  // A separate intentional payment of the same amount is allowed. Read-back is now online.
  dropReply = true;
  await startSamePayment();
  await save.click();
  await amount.waitFor({ state: "hidden" });
  assert.equal(attempts.length, 4);
  assert.notEqual(attempts[3], attempts[0]);
  assert.equal((await records()).length, 2);
  await totals(1640.5, 3359.5, 600.17);
  await page.unroute(pattern);
  const remove = async () => {
    page.once("dialog", (confirm) => confirm.accept());
    await button(entries.last(), "מחק תשלום").click();
  };
  await remove();
  await totals(1320.32, 3679.68, 600.17);
  const [target] = await records();

  await withEditor(fixture, async (editor) => {
    // Change the payment from another session after the owner submits, before SQL runs.
    const intercept = (method, value) => async (route) => {
      if (route.request().method() !== method) return route.continue();
      checked(
        await editor
          .from("expense_payments")
          .update({ amount: value })
          .eq("id", target.id)
          .select("id")
          .single(),
        "concurrent change",
      );
      return route.continue();
    };
    await button(entries, "ערוך תשלום").click();
    await amount.fill("350");
    await page.route(pattern, intercept("PATCH", 320.21));
    await button(dialog, "עדכן תשלום").click();
    await dialog.getByRole("alert").filter({ hasText: "העדכון לא אושר" }).waitFor();
    await entries.getByText(money(320.21)).waitFor();
    assert.equal(await amount.inputValue(), "350");
    assert.deepEqual(await records(), [{ id: target.id, amount: 320.21 }]);
    await button(dialog, "ביטול").click();
    await page.unroute(pattern);
    await page.route(pattern, intercept("DELETE", 320.22));
    await remove();
    await dialog.getByRole("alert").filter({ hasText: "המחיקה לא אושרה" }).waitFor();
    await entries.getByText(money(320.22)).waitFor();
    assert.deepEqual(await records(), [{ id: target.id, amount: 320.22 }]);
    await page.unroute(pattern);
    await button(entries, "ערוך תשלום").click();
    await amount.fill("350");
    await button(dialog, "עדכן תשלום").click();
    await amount.waitFor({ state: "hidden" });
    await totals(1350.14, 3649.86, 600.17);
    await remove();
    await totals(1000.14, 3999.86, 600.17);
    assert.deepEqual(await records(), []);
  });
  console.log(
    "PASS deposit dates, lost replies, changed retry, separate identical payments, stale edit/delete, totals and cleanup",
  );
}

async function withEditor(fixture, exercise) {
  const { owner } = fixture;
  const credentials = {
    email: "qa-payments-editor-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "create editor",
  );
  try {
    const editor = createClient(API_URL, ANON_KEY, options);
    checked(await editor.auth.signInWithPassword(credentials), "editor login");
    const [invitation] = checked(
      await owner.rpc("create_event_invitation", {
        _event_id: fixture.eventId,
        _email: credentials.email,
        _role: "editor",
      }),
      "invite editor",
    );
    checked(
      await editor.rpc("accept_event_invitation", { _token: invitation.token }),
      "accept editor",
    );
    await exercise(editor);
  } finally {
    checked(await service.auth.admin.deleteUser(user.id), "remove editor");
  }
}

// Forward real Realtime traffic. Disconnect only this browser and hold the next
// connection so the second account can commit while no stream is available.
async function watchPaymentStream(context, eventId) {
  let disconnect;
  let joins = 0;
  let changes = 0;
  let paused;
  await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:45321\/realtime\//, async (ws) => {
    if (paused) await paused.promise;
    const server = ws.connectToServer();
    disconnect = async () => {
      paused = Promise.withResolvers();
      await ws.close({ code: 4000 });
      await server.close();
    };
    server.onMessage((message) => {
      ws.send(message);
      if (typeof message !== "string") return;
      const frame = JSON.parse(message);
      const [, , topic, event, payload] = Array.isArray(frame)
        ? frame
        : [null, null, frame.topic, frame.event, frame.payload];
      if (topic !== "realtime:expense_payments_" + eventId) return;
      if (event === "system" && payload.extension === "postgres_changes" && payload.status === "ok")
        joins++;
      if (event === "postgres_changes") changes++;
    });
  });
  return {
    async waitForJoin(expected) {
      const until = Date.now() + 12000;
      while (joins < expected && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(joins >= expected, "Expected payment channel to be ready");
    },
    async duringOutage(write) {
      await disconnect();
      try {
        await write();
      } finally {
        paused.resolve();
        paused = null;
      }
    },
    changes: () => changes,
  };
}

async function checkPaymentNotices(page, fixture, stream, totals, open, history) {
  const notices = page.getByRole("region", { name: "התראות באירוע" });
  const overdue = notices.getByText("תשלום באיחור", { exact: true });
  const health = page.getByRole("region", { name: "מדד מצב החתונה" });
  async function check(due, late) {
    await health
      .getByText(`${due} הוצאות עם יתרה מתוזמנת · ${late} באיחור`, { exact: true })
      .waitFor({ timeout: 5000 });
    await overdue.waitFor({ state: late ? "visible" : "hidden", timeout: 3000 });
  }
  await stream.waitForJoin(1);
  await check(1, 1);
  // Hold a real projection read that still contains the old debt. The calculator
  // uses a different, more detailed payment projection for the edit dialog.
  const stale = Promise.withResolvers();
  const release = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let hold = true;
  const pattern = API_URL + "/rest/v1/expense_payments?*";
  await page.route(pattern, async (route) => {
    const request = route.request();
    const fields = new URL(request.url()).searchParams.get("select") ?? "";
    if (
      !hold ||
      request.method() !== "GET" ||
      !fields.includes("expenses!inner") ||
      fields.includes("payment_method")
    )
      return route.continue();
    hold = false;
    const response = await route.fetch({ maxRedirects: 0 });
    stale.resolve(response.ok() && (await response.json()).length === 2);
    await release.promise;
    // A cancelled fetch no longer has a client waiting for its response.
    await route.fulfill({ response }).catch(() => {});
    finished.resolve();
  });
  try {
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true })),
    );
    assert.equal(
      await Promise.race([stale.promise, page.waitForTimeout(6000)]),
      true,
      "Expected a pending notice read",
    );
    await withEditor(fixture, async (editor) => {
      const payments = () => editor.from("expense_payments");
      const { id } = checked(
        await payments()
          .insert({
            expense_id: fixture.expenseId,
            amount: 3999.86,
            payment_date: fixture.today,
            payment_type: "יתרה",
          })
          .select("id")
          .single(),
        "settle overdue balance",
      );
      await totals(5000, 0, 600.17);
      console.log(
        "Peer settled all 5000. Checking dashboard notice and health without navigation.",
      );
      await check(0, 0);
      release.resolve();
      await finished.promise;
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await check(0, 0);
      checked(await payments().delete().eq("id", id).select("id").single(), "reopen balance");
      await totals(1000.14, 3999.86, 600.17);
      await check(1, 1);
    });
  } finally {
    release.resolve();
    await page.unroute(pattern);
  }
  await open.click();
  await history.waitFor();
  const dialog = history.locator("xpath=ancestor::div[.//button[@aria-label='סגור']][1]");
  const edit = button(dialog, "עריכת פרטי מקדמה ויתרה");
  await edit.click();
  await dialog.getByLabel("תאריך יתרה").fill(fixture.future);
  await button(dialog, "שמור פרטי מקדמה").click();
  await edit.waitFor();
  await button(dialog, "סגור").click();
  await check(1, 0);
  assert.equal(await notices.getByText("תשלום קרוב", { exact: true }).count(), 0);
  await stream.duringOutage(async () => {
    await open.click();
    await edit.click();
    await dialog.getByLabel("תאריך יתרה").fill("2025-02-02");
    await button(dialog, "שמור פרטי מקדמה").click();
    await edit.waitFor();
    await check(1, 1);
    await button(dialog, "תשלום חדש").click();
    await dialog.getByLabel("סכום", { exact: true }).fill("3999.86");
    await button(dialog, "שמור תשלום").click();
    await totals(5000, 0, 600.17);
    await check(0, 0);
    await button(dialog, "סגור").click();
    await button(page, "איפוס הכל").click();
    await button(page, "כן, אפס הכל").click();
    await page
      .getByText(/^אין הוצאות עדיין/)
      .filter({ visible: true })
      .waitFor({ timeout: 6000 });
    await health
      .getByText("אין הוצאות שמורות לבדיקת תשלומים", { exact: true })
      .waitFor({ timeout: 5000 });
  });
}

async function checkPaymentStream(page, fixture, stream, totals, open, history) {
  page.setDefaultTimeout(7000);
  await stream.waitForJoin(1);
  await withEditor(fixture, async (editor) => {
    const table = () => editor.from("expense_payments");
    const { id } = checked(
      await table()
        .insert({ expense_id: fixture.expenseId, amount: 300.05, payment_date: fixture.today })
        .select("id")
        .single(),
      "editor insert",
    );
    await totals(1300.19, 3699.81, 600.17);
    assert.ok(stream.changes() > 0);
    const update = async (amount) =>
      checked(await table().update({ amount }).eq("id", id).select("id").single(), "editor update");
    await update(220.07);
    await totals(1220.21, 3779.79, 600.17);
    const before = stream.changes();
    await stream.duringOutage(async () => {
      await update(100.01);
      await totals(1220.21, 3779.79, 600.17);
    });
    await stream.waitForJoin(2);
    assert.equal(stream.changes(), before);
    console.log("Realtime insert, update and rejoin confirmed. Checking the missed write.");
    await totals(1100.15, 3899.85, 600.17);
    checked(await table().delete().eq("id", id).select("id").single(), "editor delete");
    await totals(1000.14, 3999.86, 600.17);
  });

  await open.click();
  await history.waitFor();
  const dialog = history.locator("xpath=ancestor::div[.//button[@aria-label='סגור']][1]");
  await button(dialog, "תשלום חדש").click();
  const amount = dialog.getByLabel("סכום", { exact: true });
  await amount.fill("20.05");
  const release = Promise.withResolvers();
  const before = stream.changes();
  const pattern = API_URL + "/rest/v1/expense_payments*";
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch({ maxRedirects: 0 });
    await release.promise;
    return route.fulfill({ response });
  });
  try {
    await button(dialog, "שמור תשלום").click();
    await totals(1020.19, 3979.81, 600.17);
    assert.ok(stream.changes() > before);
  } finally {
    release.resolve();
  }
  await amount.waitFor({ state: "hidden" });
  await page.unroute(pattern);
  await totals(1020.19, 3979.81, 600.17);

  // An editor deletes the next payment after it commits, before the adding
  // browser receives its POST response. The deletion has already streamed in.
  await withEditor(fixture, async (editor) => {
    await button(dialog, "תשלום חדש").click();
    await amount.fill("40.06");
    const deliver = Promise.withResolvers();
    let insertedId;
    let posts = 0;
    await page.route(pattern, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts++;
      insertedId = route.request().postDataJSON().id;
      const response = await route.fetch({ maxRedirects: 0 });
      await deliver.promise;
      return route.fulfill({ response });
    });
    const entry = dialog.getByRole("listitem").filter({ hasText: money(40.06) });
    try {
      await button(dialog, "שמור תשלום").click();
      await totals(1060.25, 3939.75, 600.17);
      await entry.waitFor();
      assert.ok(insertedId);
      checked(
        await editor
          .from("expense_payments")
          .delete()
          .eq("id", insertedId)
          .eq("expense_id", fixture.expenseId)
          .select("id")
          .single(),
        "concurrent editor delete before POST response",
      );
      await totals(1020.19, 3979.81, 600.17);
      await entry.waitFor({ state: "hidden" });
    } finally {
      deliver.resolve();
    }
    await amount.waitFor({ state: "hidden" });
    await page.unroute(pattern);
    assert.equal(posts, 1);
    assert.equal(await entry.count(), 0, "The late POST resurrected a deleted payment");
    await totals(1020.19, 3979.81, 600.17);
  });
  await button(dialog, "סגור").click();
  await history.waitFor({ state: "hidden" });
  await totals(1020.19, 3979.81, 600.17);
}

async function exercise(page, updatePaid) {
  const region = page.getByRole("region", { name: "תוצאה כספית בפועל", exact: true });
  const initial = updatePaid ? { paid: 1000.14, label: netLabels[0], amount: 500.01 } : null;
  const refresh = async (name) => {
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().split("?")[0] === endpoint && r.request().method() === "POST",
      ),
      button(region, name).click(),
    ]);
    assert.ok(response.ok(), "Balance reload failed");
    const data = await response.json();
    const summary = Array.isArray(data) ? data[0] : data;
    if (!updatePaid) {
      assert.ok(
        summary?.paid_agorot === null && summary?.future_payments_agorot === null,
        "Trial response exposed payment amounts",
      );
    }
  };

  if (!updatePaid) {
    // A newer group projection must not be paired with stale gifts, even if the RPC succeeded.
    const pattern = API_URL + "/rest/v1/rpc/list_guest_gifts*";
    await page.route(pattern, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      const gifts = await response.json();
      assert.equal(gifts.length, 9);
      gifts[0].amount += 1;
      return route.fulfill({ response, json: gifts });
    });
    await page.goto(app + "/guests");
    const summary = page.getByRole("region", { name: "סיכום מתנות", exact: true });
    const reconcile = button(summary, "רעננו את המתנות");
    await reconcile.waitFor();
    assert.equal(await summary.getByText("Bit · קבוצה אחת", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("region", { name: "פירוט מתנות שנרשמו" }).count(), 0);
    await page.unroute(pattern);
    await reconcile.click();
  } else {
    await page.goto(app + "/guests");
  }
  await verifySummary(region, initial);
  await verifyGuestMethods(page);
  // Reload with an actual failed balance RPC and no old React Query cache.
  const pattern = endpoint + "*";
  let denied = 0;
  await page.route(pattern, (route) => {
    if (route.request().method() !== "POST") return route.continue();
    denied++;
    return route.fulfill({
      status: 403,
      headers: { "Access-Control-Allow-Origin": app },
      json: { message: "Synthetic QA denial", code: "42501" },
    });
  });
  await page.reload();
  await button(region, "נסו שוב").waitFor();
  assert.ok(denied > 0);
  for (const label of netLabels)
    assert.equal(await region.getByText(label, { exact: true }).count(), 0);
  await page.unroute(pattern);
  await refresh("נסו שוב");
  await verifySummary(region, initial);

  if (updatePaid) {
    await updatePaid(1500.15);
    await refresh("רענון הסיכום");
    await verifySummary(region, { paid: 1500.15, label: netLabels[1], amount: 0 });
    await updatePaid(1555.2);
    await refresh("רענון הסיכום");
    await verifySummary(region, { paid: 1555.2, label: netLabels[2], amount: 55.05 });
  } else {
    await refresh("רענון הסיכום");
    await verifySummary(region);
  }
}

async function checkHistoricalAccess(page, mobile, eventId) {
  const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString();
  const timeline = page.getByRole("region", { name: "ציר זמן תשלומים", exact: true });
  const history = page.getByRole("heading", { name: "היסטוריית תשלומים", exact: true });
  for (const status of ["premium_expired", "trial_expired", "trial_active"]) {
    const premium = status === "premium_expired";
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: premium ? "premium" : "trial",
          trial_started_at: day(-30),
          trial_expires_at: status === "trial_active" ? day(1) : day(-9),
          premium_started_at: premium ? day(-7) : null,
          premium_expires_at: premium ? day(-1) : null,
        })
        .eq("event_id", eventId)
        .select("event_id")
        .single(),
      "change local history access",
    );
    let requests = 0;
    const count = (request) => {
      if (isPaymentRequest(request)) requests++;
    };
    page.on("request", count);
    try {
      await page.goto(app + "/dashboard");
      if (status === "trial_active") {
        await checkDashboardPayments(page, mobile, null);
        assert.equal(requests, 0, "Reset Trial fetched historical payments");
        continue;
      }
      await timeline.getByText(money(1555.2), { exact: true }).first().waitFor();
      const open = mobile
        ? button(page, "ניהול תשלומים")
        : page.getByTitle("ניהול תשלומים", { exact: true });
      await open.click();
      await history.waitFor();
      const dialog = history.locator("xpath=ancestor::div[.//button[@aria-label='סגור']][1]");
      await dialog.getByText("תשלום עתידי", { exact: true }).waitFor();
      assert.equal(await dialog.getByRole("listitem").count(), 2);
      for (const action of ["תשלום חדש", "מחק תשלום", "ערוך תשלום", "שמור פרטי מקדמה"])
        assert.equal(await button(dialog, action).count(), 0);
      await button(dialog, "סגור").click();
    } finally {
      page.off("request", count);
    }
  }
}

async function run(browser, mobile, premium) {
  const credentials = {
    email: "qa-gift-balance-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "create owner",
  );
  let context;
  try {
    const fixture = await seed(user.id, credentials, premium);
    context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => {
      const origin = new URL(route.request().url()).origin;
      return origin === app || origin === API_URL ? route.continue() : route.abort();
    });
    await context.routeWebSocket(
      new RegExp("^wss?://(?!127\\.0\\.0\\.1:(8097|" + port + ")/)"),
      (ws) => ws.close(),
    );
    const stream = realtime ? await watchPaymentStream(context, fixture.eventId) : null;
    const page = await context.newPage();
    let paymentRequests = 0;
    const countPaymentRequests = (request) => {
      if (isPaymentRequest(request)) paymentRequests++;
    };
    page.on("request", countPaymentRequests);
    const verifyDashboard = await watchDashboardLedger(page, mobile && !premium);
    try {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(credentials.email);
      await page.locator('input[type="password"]').fill(credentials.password);
      await button(page, "התחבר").click();
      await page.waitForURL(app + "/dashboard");
    } catch {
      throw Error("Local browser login failed");
    }
    await verifyDashboard();
    await checkDashboardPayments(page, mobile, fixture, stream);
    if (stream) return;
    page.off("request", countPaymentRequests);
    if (!premium) assert.equal(paymentRequests, 0, "Trial requested private payment records");
    await exercise(page, fixture?.updatePaid);
    if (fixture) await checkHistoricalAccess(page, mobile, fixture.eventId);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id), "remove local owner");
    }
  }
}
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
try {
  if (realtime) {
    for (const mobile of [false, true]) await run(browser, mobile, true);
  } else {
    for (const premium of [false, true]) {
      for (const mobile of [true, false]) await run(browser, mobile, premium);
    }
  }
} finally {
  await browser.close();
}
if (paymentNotices)
  console.log(
    "PASS payment balance, notices and score after peer payment, delayed read, deletion, rescheduling, owner payment and reset with the stream paused",
  );
else if (realtime)
  console.log(
    "PASS real payment streaming, missed write, late POST after deletion, desktop and mobile",
  );
else
  console.log(
    "PASS Trial and Premium gift methods and balance on mobile and desktop, dashboard projection, check dates, future payment edits, expired read-only history, Trial reset, RPC recovery, profit, break-even and loss",
  );
