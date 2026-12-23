// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-reception-concurrency.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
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
  async function checkManagerAccess() {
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

async function station(browser, account, sharedEventId) {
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
  await page.goto(app + "/guests");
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
      await refresh.click();
      await page.getByText(/הרשימה עודכנה/).waitFor();
      await conflict.waitFor({ state: "hidden" });
      await open.click();
    },
  };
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
  await a.refresh();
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
  const first = await station(browser, owner);
  const second = await station(browser, editor, eventId);
  await checkStaleEdits(first, second, verify);
  // The last gift was saved by the editor. Both tables must start at that revision.
  await first.refresh();
  assert.equal(await first.amount.inputValue(), "580");
  await checkTable(second, first, verify);
  await checkManagerAccess();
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
console.log("PASS owner/editor stale arrival and gift edits, conflict alerts and explicit refresh");
