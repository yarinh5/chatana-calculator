// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-reception-concurrency.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
import { interruptSubscriptionRefresh } from "./subscription-refresh-timeout.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

const [, , directory, packageRoot] = process.argv;
if (
  !directory ||
  !/^project_id\s*=\s*"wedding-os-qa"\s*$/m.test(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )
)
  throw Error("Select the isolated wedding-os-qa workspace");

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
if (API_URL !== "http://127.0.0.1:54321" || !ANON_KEY || !SERVICE_ROLE_KEY)
  throw Error("Local keys required");

const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");
const group = "משפחת עינב";
const created = [];
const button = (root, name) => root.getByRole("button", { name, exact: true });

function checked({ error, data }, action) {
  if (error)
    throw Error("Local fixture failed at " + action + " (" + (error.code ?? "unknown") + ")");
  return data;
}
async function account() {
  const email = "qa-reception-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  const { user } = checked(
    await service.auth.admin.createUser({ email, password, email_confirm: true }),
    "create user",
  );
  created.push(user.id);
  const client = createClient(API_URL, ANON_KEY, options);
  checked(await client.auth.signInWithPassword({ email, password }), "sign in");
  return { client, id: user.id, email, password };
}
async function seed(owner, editor) {
  const { id: eventId } = checked(
    await owner.client.from("events").select("id").eq("owner_id", owner.id).single(),
    "owner event",
  );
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
    "local Premium fixture",
  );
  // The editor role permits both attendance and gifts. Event managers cannot edit gifts.
  const [invitation] = checked(
    await owner.client.rpc("create_event_invitation", {
      _event_id: eventId,
      _email: editor.email,
      _role: "editor",
    }),
    "invite editor",
  );
  const [accepted] = checked(
    await editor.client.rpc("accept_event_invitation", { _token: invitation.token }),
    "accept invitation",
  );
  assert.equal(accepted.event_id, eventId);
  assert.equal(accepted.role, "editor");
  const [guest] = checked(
    await owner.client.rpc("create_workspace_guest", {
      _event_id: eventId,
      _full_name: group,
      _group_size: 4,
    }),
    "create guest",
  );
  async function verify(count, amount = 0, method = null) {
    const [saved] = checked(
      await owner.client.rpc("list_workspace_guests", { _event_id: eventId }),
      "read back guest",
    );
    assert.equal(saved.id, guest.id);
    assert.equal(saved.arrived_count, count);
    assert.equal(saved.arrived, count > 0);
    assert.equal(saved.gift_amount, amount);
    assert.equal(saved.payment_method, method);
  }
  async function checkManagerAccess({ page, count, amount, method, showCount }) {
    // Prime the UI as an editor. Between the role change and the next workspace
    // refresh the write response can be the first signal of gift masking.
    await page.goto(app + "/guests");
    await button(page, "מצב יום החתונה").click();
    await page.getByRole("textbox", { name: /חיפוש מהיר/ }).fill(group);
    await button(page, "הגעה חלקית / מתנה").click();
    assert.equal(await amount.inputValue(), "580");
    await amount.fill("715");
    assert.equal(await method.inputValue(), "העברה");
    const member = checked(
      await owner.client.rpc("list_workspace_members", { _event_id: eventId }),
      "members",
    ).find((row) => row.user_id === editor.id);
    for (const role of ["event_manager", "guest_manager"]) {
      checked(
        await owner.client.rpc("update_event_member_role", {
          _member_id: member.member_id,
          _role: role,
        }),
        "change member role",
      );
      if (role === "event_manager") {
        const update = page.waitForResponse(
          (r) =>
            r.url().includes("/rpc/set_workspace_guest_reception") &&
            r.request().method() === "POST",
          { timeout: 6000 },
        );
        await button(page, "סמן את קבוצת " + group + " כלא הגיעה").tap();
        const reply = await (await update).json();
        assert.equal(reply.can_view_gifts, false);
        await showCount(0);
        assert.equal(await count.inputValue(), "0");
        assert.equal(await amount.count(), 0, "Masked response must remove the open gift editor");
        assert.equal(await method.count(), 0);
        assert.equal(await page.getByText("מתנות", { exact: true }).count(), 0);
        assert.equal(await button(page, "שמור מתנה").count(), 0);
        await verify(0, 580, "העברה");
        await button(page, "סגור פרטים").click();
        assert.equal(await button(page, "הגעה חלקית / מתנה").count(), 0);
      }
      const [before] = checked(
        await editor.client.rpc("list_workspace_guests", { _event_id: eventId }),
        "manager reads guest",
      );
      const args = {
        _event_id: eventId,
        _guest_id: guest.id,
        _expected_updated_at: before.updated_at,
      };
      const [masked] = checked(
        await editor.client.rpc("set_workspace_guest_reception", { ...args, _arrived_count: 1 }),
        "manager attendance",
      );
      assert.equal(masked.arrived_count, 1);
      assert.equal(masked.can_view_gifts, false);
      assert.equal(masked.gift_amount, null);
      assert.equal(masked.payment_method, null);
      const blocked = await editor.client.rpc("set_workspace_guest_reception", {
        ...args,
        _expected_updated_at: masked.updated_at,
        _gift_amount: 7,
      });
      assert.equal(blocked.error?.code, "42501");
      await verify(1, 580, "העברה");
    }
  }
  return { eventId, verify, checkManagerAccess };
}

async function expectDiscardPrompt(page, action, accept = false) {
  const prompts = [];
  const handler = async (dialog) => {
    prompts.push(dialog.message());
    if (accept) await dialog.accept();
    else await dialog.dismiss();
  };
  page.on("dialog", handler);
  try {
    await action();
  } finally {
    page.off("dialog", handler);
  }
  assert.equal(prompts.length, 1, "Leaving an unsaved reception edit requires confirmation");
  assert.match(prompts[0], /לא נשמר/);
  assert.ok(prompts[0].includes(group), "The prompt should identify the group");
  assert.doesNotMatch(prompts[0], /75|מזומן|580|העברה/);
}

async function browserExit(page, action, expected, accept = false) {
  const prompt = page.waitForEvent("dialog", { timeout: 4000 });
  const attempted = action();
  const dialog = await prompt.catch(() => null);
  assert.ok(dialog, "Missing " + expected + " at " + new URL(page.url()).pathname);
  if (accept) await dialog.accept();
  else await dialog.dismiss();
  await attempted;
  assert.equal(dialog.type(), expected);
  if (expected === "confirm") {
    assert.ok(dialog.message().includes(group));
    assert.doesNotMatch(dialog.message(), /75|מזומן/);
  }
}

async function quickArrival(page, card, verify, mobile) {
  const all = button(card, "סמן את כל קבוצת " + group + " כהגיעה");
  const none = button(card, "סמן את קבוצת " + group + " כלא הגיעה");
  const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
  const count = card.getByLabel("מספר אנשים שהגיעו");
  const amount = card.getByLabel("סכום מתנה");
  const method = card.getByLabel("אמצעי תשלום");
  const gift = button(card, "שמור מתנה");
  const close = button(card, "סגור פרטים");
  const act = async (target) => (mobile ? target.tap() : target.click());
  const rpc = "/rpc/set_workspace_guest_reception";
  const writes = [];
  const track = (r) => {
    if (r.url().includes(rpc) && r.method() === "POST") writes.push(r.postDataJSON());
  };
  page.on("request", track);
  const submit = async (target) => {
    const result = page.waitForResponse(
      (r) => r.url().includes(rpc) && r.request().method() === "POST",
      { timeout: 7000 },
    );
    await act(target);
    assert.equal((await result).status(), 200);
    await card.getByRole("status").filter({ hasText: "שומרים..." }).waitFor({ state: "hidden" });
  };
  await all.waitFor();
  assert.equal(await search.inputValue(), "");
  await submit(all);
  await page.getByText(/4 מתוך 4 מוזמנים סומנו כהגיעו/).waitFor({ timeout: 5000 });
  await verify(4);
  assert.equal(
    await card.count(),
    1,
    "A full check-in must keep its group available for the gift and table",
  );
  assert.equal(await count.inputValue(), "4");
  assert.equal(await amount.inputValue(), "0");
  assert.ok(await all.isDisabled(), "A completed group cannot be checked in twice");
  assert.ok(await gift.isDisabled(), "The untouched amount is not a pending gift edit");
  await amount.fill("75");
  await method.selectOption("מזומן");
  await page.route(
    API_URL + "/rest/v1/rpc/set_workspace_guest_reception*",
    (route) => route.abort("failed"),
    { times: 1 },
  );
  await act(gift);
  await card.getByRole("alert").filter({ hasText: "הפעולה לא נשמרה" }).waitFor({ timeout: 5000 });
  assert.equal(await amount.inputValue(), "75");
  assert.equal(await method.inputValue(), "מזומן");
  await verify(4);
  for (const target of [
    close,
    button(page, "רענון רשימת המוזמנים"),
    button(page, "חזרה לניהול"),
    page.getByRole("link", { name: "Wedding Budget IL" }),
  ]) {
    await expectDiscardPrompt(page, () => act(target));
    assert.equal(await amount.inputValue(), "75");
    assert.equal(await method.inputValue(), "מזומן");
  }
  if (mobile) {
    const switcher = page.getByLabel("בחירת Workspace");
    const current = await switcher.inputValue();
    const other = await switcher
      .locator("option")
      .evaluateAll((options) => options.find((o) => !o.selected).value);
    await expectDiscardPrompt(page, () => switcher.selectOption(other));
    assert.equal(await switcher.inputValue(), current);
    assert.equal(await amount.inputValue(), "75");
  }
  await browserExit(page, () => page.close({ runBeforeUnload: true }), "beforeunload");
  assert.ok(!page.isClosed());
  assert.equal(await amount.inputValue(), "75");
  await browserExit(page, () => page.evaluate(() => history.back()), "confirm");
  await page.waitForURL(app + "/guests", { timeout: 4000 });
  assert.equal(await amount.inputValue(), "75");
  assert.equal(await method.inputValue(), "מזומן");
  await verify(4);
  assert.equal(writes.length, 2, "Cancel cannot retry a failed gift save");
  await submit(gift);
  await page.getByText("75 ₪", { exact: true }).waitFor({ timeout: 5000 });
  assert.ok(await gift.isDisabled());
  await verify(4, 75, "מזומן");
  assert.equal(await card.count(), 1);
  assert.ok(await card.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await act(close);
  await card.waitFor({ state: "hidden", timeout: 4000 });
  await search.fill(group);
  await submit(none);
  await card.getByText("0 מתוך 4 הגיעו").waitFor();
  assert.equal(await amount.inputValue(), "75");
  assert.equal(await method.inputValue(), "מזומן");
  await count.fill("2");
  await amount.fill("318");
  await method.selectOption("העברה");
  await interruptSubscriptionRefresh(page, API_URL, () =>
    page.getByText(/לא הצלחנו לטעון את מצב המנוי/).waitFor({ timeout: 16000 }),
  );
  assert.equal(await count.count(), 1, "Failed access recheck must retain the open reception card");
  const partial = button(card, "שמור הגעה חלקית");
  for (const field of [count, amount, method, partial, gift, all])
    assert.ok(await field.isDisabled());
  await expectDiscardPrompt(page, () => act(button(page, "חזרה לניהול")));
  await act(button(page, "נסה שוב"));
  await page.getByText(/לא הצלחנו לטעון את מצב המנוי/).waitFor({ state: "hidden", timeout: 6500 });
  for (const field of [count, amount, method, partial, gift, all])
    assert.ok(await field.isEnabled());
  assert.equal(await search.inputValue(), group);
  assert.equal(await count.inputValue(), "2");
  assert.equal(await amount.inputValue(), "318");
  assert.equal(await method.inputValue(), "העברה");
  assert.equal(
    writes.length,
    4,
    "A failed status check or retry must not write attendance or gifts",
  );
  await expectDiscardPrompt(page, () => act(all));
  assert.equal(await count.inputValue(), "2");
  await verify(0, 75, "מזומן");
  await count.fill("0");
  await amount.fill("0");
  await method.selectOption("");
  await submit(gift);
  await verify(0);
  await act(close);
  await search.fill("");
  assert.deepEqual(
    writes.map((v) => v._arrived_count ?? v._gift_amount),
    [4, 75, 75, 0, 0],
  );
  assert.deepEqual(writes[1], writes[2], "Only the explicit retry repeats the failed gift request");
  page.off("request", track);
}

async function station(browser, account, sharedEventId, verify) {
  const mobile = !!sharedEventId;
  const context = await browser.newContext({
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
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  const page = await context.newPage();
  try {
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(account.email);
    await page.locator('input[type="password"]').fill(account.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
  } catch {
    throw Error("Local browser login failed");
  }
  if (sharedEventId) await page.getByLabel("בחירת Workspace").selectOption(sharedEventId);
  // Keep the dashboard and reception in the same document, like the real navigation menu.
  if (mobile) {
    await button(page, "תפריט").tap();
    await page.getByRole("menuitem", { name: "מוזמנים", exact: true }).tap();
  } else {
    await page
      .getByRole("navigation", { name: "ניווט באירוע" })
      .getByRole("link", { name: "מוזמנים", exact: true })
      .click();
  }
  await page.waitForURL(app + "/guests");
  await button(page, "מצב יום החתונה").click();
  const card = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: group }) });
  const count = card.getByLabel("מספר אנשים שהגיעו");
  const amount = card.getByLabel("סכום מתנה");
  const method = card.getByLabel("אמצעי תשלום");
  const conflict = page.getByRole("alert").filter({ hasText: "עודכנו בעמדה אחרת" });
  const refresh = button(page, "רענון רשימת המוזמנים");
  const open = button(card, "הגעה חלקית / מתנה");
  await quickArrival(page, card, verify, mobile);
  await open.click();
  await count.fill("2");
  await browserExit(page, () => page.evaluate(() => history.back()), "confirm", true);
  await page.waitForURL(app + "/dashboard", { timeout: 4000 });
  await page.getByRole("region", { name: "סקירת האירוע", exact: true }).waitFor({ timeout: 6500 });
  await verify(0);
  await page.evaluate(() => history.forward());
  await page.waitForURL(app + "/guests", { timeout: 4000 });
  const enter = button(page, "מצב יום החתונה");
  const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
  await enter.or(search).first().waitFor({ timeout: 6500 });
  if (await enter.isVisible()) await enter.click();
  await open.click();
  assert.equal(await count.inputValue(), "0");
  // Check the confirmed value after the write completes.
  async function settled(value) {
    await value.waitFor();
    await card.getByRole("status").filter({ hasText: "שומרים..." }).waitFor({ state: "hidden" });
    await value.waitFor();
  }
  return {
    page,
    count,
    amount,
    method,
    saveCount: button(card, "שמור הגעה חלקית"),
    saveGift: button(card, "שמור מתנה"),
    showCount: (n) => settled(card.getByText(n + " מתוך 4 הגיעו")),
    showTotal: (n) => settled(page.getByText(n + " ₪", { exact: true })),
    async expectConflict() {
      await conflict.waitFor();
      await refresh.waitFor();
    },
    async refresh() {
      if (await conflict.isVisible()) {
        await expectDiscardPrompt(page, () => refresh.click());
        assert.ok(await conflict.isVisible());
        await expectDiscardPrompt(page, () => refresh.click(), true);
      } else {
        await refresh.click();
      }
      await page.getByText(/הרשימה עודכנה/).waitFor();
      await conflict.waitFor({ state: "hidden" });
      await open.click();
    },
  };
}

async function checkLateListDuringDraft(first, second, verify) {
  const { page, count, amount } = first;
  await button(page, "חזרה לניהול").click();
  await page.locator("summary").filter({ hasText: "קטגוריות מוזמנים" }).click();
  await page.getByLabel("שם קטגוריה חדשה").fill("חברים");
  await button(page, "צור קטגוריה").click();
  await page.getByLabel("שם קטגוריה חברים", { exact: true }).fill("לימודים");
  await second.count.fill("2");
  await second.saveCount.click();
  await second.showCount(2);
  await verify(2);

  // Hold the guest read triggered by the rename until a draft is open at reception.
  const url = "**/rpc/list_workspace_guests*";
  const { promise, resolve } = Promise.withResolvers();
  const hold = async (route) => {
    await promise;
    await route.continue();
  };
  await page.route(url, hold, { times: 1 });
  try {
    const requested = page.waitForRequest(url, { timeout: 7000 });
    await button(page, "שמור שם").click();
    await requested;
    await button(page, "מצב יום החתונה").click();
    await button(page, "הגעה חלקית / מתנה").click();
    assert.equal(await count.inputValue(), "0");
    await count.fill("1");
    await amount.fill("75");
  } finally {
    resolve();
  }
  await first.expectConflict();
  assert.equal(await count.inputValue(), "1");
  assert.equal(await amount.inputValue(), "75");
  assert.ok(await first.saveCount.isDisabled());
  assert.ok(await first.saveGift.isDisabled());
  assert.ok(await button(page, "סמן את כל קבוצת " + group + " כהגיעה").isDisabled());
  await verify(2);
  await first.refresh();
  assert.equal(await count.inputValue(), "2");
  assert.equal(await amount.inputValue(), "0");

  // Saving one field ourselves advances the other draft without losing it.
  await amount.fill("75");
  await count.fill("0");
  await first.saveCount.click();
  await first.showCount(0);
  assert.ok(await first.saveGift.isEnabled());
  assert.equal(await amount.inputValue(), "75");
  await first.saveGift.click();
  await first.showTotal(75);
  await verify(0, 75);
  await amount.fill("0");
  await first.saveGift.click();
  await first.showTotal(0);
  await verify(0);
  await second.refresh();
}

async function retryInterruptedRead(station, savedCount, savedAmount, verify) {
  const { page, count, amount, saveCount, saveGift } = station;
  await count.fill("1");
  await amount.fill("75");
  const reads = "**/rpc/list_workspace_guests*";
  let requests = 0;
  let writes = 0;
  const watch = (request) => {
    if (request.method() !== "POST") return;
    if (request.url().includes("/rpc/list_workspace_guests")) requests++;
    if (request.url().includes("/rpc/set_workspace_guest_reception")) writes++;
  };
  page.on("request", watch);
  const fail = (route) => route.fulfill({ status: 503, json: { message: "QA interrupted read" } });
  await page.route(reads, fail);
  try {
    await expectDiscardPrompt(page, () => button(page, "רענון רשימת המוזמנים").click(), true);
    await page.getByText(/רשימת המוזמנים לא התעדכנה/).waitFor({ timeout: 7000 });
  } finally {
    await page.unroute(reads, fail);
  }
  assert.ok(await saveCount.isDisabled());
  assert.ok(await saveGift.isDisabled());
  assert.equal(await amount.inputValue(), "75");
  const beforeRetry = requests;
  const retry = button(page, "נסה שוב");
  await expectDiscardPrompt(page, () => retry.click());
  assert.equal(requests, beforeRetry);
  assert.equal(await count.inputValue(), "1");
  assert.equal(await amount.inputValue(), "75");
  await expectDiscardPrompt(page, () => retry.click(), true);
  await page.getByText(/הרשימה עודכנה/).waitFor({ timeout: 7000 });
  assert.equal(await count.count(), 0, "A successful retry must discard the stale draft");
  assert.equal(requests, beforeRetry + 1);
  await button(page, "הגעה חלקית / מתנה").click();
  assert.equal(await count.inputValue(), String(savedCount));
  assert.equal(await amount.inputValue(), String(savedAmount));
  assert.ok(await saveGift.isDisabled());
  assert.equal(writes, 0);
  page.off("request", watch);
  await verify(savedCount, savedAmount, savedAmount ? "העברה" : null);
}

async function checkStaleEdits(a, b, verify) {
  // Draft both edits before the first save so they start at the same revision.
  await a.count.fill("2");
  await b.count.fill("1");
  await a.saveCount.click();
  await a.showCount(2);
  await verify(2);
  await b.saveCount.click();
  await b.expectConflict();
  await verify(2);
  await b.refresh();
  await b.showCount(2);
  assert.equal(await b.count.inputValue(), "2");
  await b.count.fill("3");
  await b.saveCount.click();
  await b.showCount(3);
  await verify(3);

  // Bring the first station up to date before testing a separate gift conflict.
  await retryInterruptedRead(a, 3, 0, verify);
  await a.showCount(3);
  await a.amount.fill("420");
  await a.method.selectOption("מזומן");
  await b.amount.fill("580");
  await b.method.selectOption("העברה");
  await a.saveGift.click();
  await a.showTotal(420);
  await verify(3, 420, "מזומן");
  await b.saveGift.click();
  await b.expectConflict();
  await verify(3, 420, "מזומן");
  await b.refresh();
  assert.equal(await b.amount.inputValue(), "420");
  assert.equal(await b.method.inputValue(), "מזומן");
  await b.amount.fill("580");
  await b.method.selectOption("העברה");
  await b.saveGift.click();
  await b.showTotal(580);
  await verify(3, 580, "העברה");
}

async function checkTable(first, second, verify) {
  const countField = (page) => page.getByRole("spinbutton", { name: "כמה הגיעו" });
  for (const { page } of [first, second]) {
    await button(page, "חזרה לניהול").click();
    await countField(page).waitFor();
    assert.equal(await countField(page).inputValue(), "3");
    await countField(page).fill("5");
    await button(page, "שמור כמות").click();
    await page.getByRole("alert").filter({ hasText: /בין 0/ }).waitFor();
    await countField(page).press("Escape");
    assert.equal(await countField(page).inputValue(), "3");
  }
  const page = second.page;
  const field = countField(page);
  await field.fill("2");
  await verify(3, 580, "העברה");
  const nextResponse = (p) =>
    p.waitForResponse(
      (r) =>
        r.url().includes("/rpc/set_workspace_guest_reception") && r.request().method() === "POST",
    );
  const waitWrite = nextResponse(page);
  await field.press("Enter");
  assert.equal((await waitWrite).status(), 200);
  await button(page, "שמור כמות").waitFor({ state: "hidden" });
  await verify(2, 580, "העברה");
  await countField(first.page).fill("1");
  await button(first.page, "שמור כמות").click();
  await first.expectConflict();
  assert.ok(await countField(first.page).isDisabled());
  await verify(2, 580, "העברה");
  // A ledger save refetches the guest list in the background. It cannot accept
  // the new guest revision on behalf of an operator with an older draft.
  const ledger = first.page.getByRole("region", { name: "מתנות מפורטות" });
  assert.equal(await ledger.count(), 1, "one gift ledger after switching modes");
  await button(ledger, "ערוך").click();
  await button(ledger, "שמור מתנה").click();
  await first.page.getByText(/ברשימה כרגע 2 מתוך 4 הגיעו/).waitFor({ timeout: 7500 });
  await first.expectConflict();
  assert.ok(await countField(first.page).isDisabled());
  await button(first.page, "רענון רשימת המוזמנים").click();
  const review = button(first.page, "בדקתי, המשך עריכה");
  await review.waitFor({ timeout: 7500 });
  assert.ok(await button(first.page, "שמור כמות").isDisabled());
  await review.click();
  assert.ok(await button(first.page, "שמור כמות").isEnabled());
  assert.equal(await countField(first.page).inputValue(), "1");
  await countField(first.page).press("Escape");
  assert.equal(await countField(first.page).inputValue(), "2");
  for (const [label, n] of [
    ["סמן לא הגיע", 0],
    ["סמן הגיע", 4],
  ]) {
    const write = nextResponse(page);
    await button(page, label).click();
    assert.equal((await write).status(), 200);
    await page.waitForFunction(
      (n) =>
        [...document.querySelectorAll('input[aria-label="כמה הגיעו"]')].some(
          (el) => el.offsetWidth && !el.disabled && Number(el.value) === n,
        ),
      n,
    );
    await verify(n, 580, "העברה");
  }
}

const browser = await chromium.launch();
try {
  const owner = await account();
  const editor = await account();
  const { eventId, verify, checkManagerAccess } = await seed(owner, editor);
  const first = await station(browser, owner, undefined, verify);
  const second = await station(browser, editor, eventId, verify);
  await first.refresh();
  await checkLateListDuringDraft(first, second, verify);
  await checkStaleEdits(first, second, verify);
  // The last gift was saved by the editor. Both tables must start at that revision.
  await retryInterruptedRead(first, 3, 580, verify);
  assert.equal(await first.amount.inputValue(), "580");
  await checkTable(second, first, verify);
  await checkManagerAccess(second);
  // A confirmed expiry must close the operator station, unlike a temporary read failure.
  await button(first.page, "מצב יום החתונה").click();
  await first.page.getByRole("textbox", { name: /חיפוש מהיר/ }).fill(group);
  await button(first.page, "הגעה חלקית / מתנה").click();
  await first.amount.fill("390");
  checked(
    await service
      .from("subscriptions")
      .update({
        premium_started_at: new Date(Date.now() - 30 * 86400000).toISOString(),
        premium_expires_at: new Date(Date.now() - 86400000).toISOString(),
      })
      .eq("event_id", eventId)
      .eq("plan", "premium")
      .select("id")
      .single(),
    "expire local Premium",
  );
  await first.page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await first.page
    .getByText(/תקופת ה-Premium הסתיימה/)
    .first()
    .waitFor({ timeout: 7500 });
  assert.equal(await first.page.getByRole("textbox", { name: /חיפוש מהיר/ }).count(), 0);
  assert.equal(await first.amount.count(), 0);
  await verify(1, 580, "העברה");
  console.log("PASS subscription timeout recovery and confirmed Premium expiry");
} finally {
  try {
    await browser.close();
  } finally {
    // Remove the collaborator before the workspace owner to respect the ownership guard.
    let failed = false;
    for (const id of created.reverse()) {
      try {
        checked(await service.auth.admin.deleteUser(id), "remove local user");
      } catch {
        failed = true;
      }
    }
    if (failed) throw Error("Local operator cleanup failed");
  }
}
console.log(
  "PASS full check-in, gift recovery, interrupted retry, late list, masked gifts, owner/editor conflicts and explicit refresh",
);
