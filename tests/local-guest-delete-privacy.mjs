// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-guest-delete-privacy.mjs <wedding-os-qa directory> [Playwright package root]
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
const group = "משפחת אביבי";
const member = "עדי אביבי";
const plain = "משפחת ברוש";
const note = "הקדשה פרטית של אביבי";
const amount = 637.42;
const method = "PayBox";
const created = [];
const button = (root, name) => root.getByRole("button", { name, exact: true });
const ledger = (page) => page.getByRole("region", { name: "מתנות מפורטות" });

function checked({ error, data }, action) {
  if (error)
    throw Error("Local fixture failed at " + action + " (" + (error.code ?? "unknown") + ")");
  return data;
}
async function account() {
  const email = "qa-delete-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  const { user } = checked(
    await service.auth.admin.createUser({ email, password, email_confirm: true }),
    "create user",
  );
  created.push(user.id);
  const client = createClient(API_URL, ANON_KEY, options);
  checked(await client.auth.signInWithPassword({ email, password }), "sign in");
  return {
    id: user.id,
    email,
    password,
    client,
    async rpc(name, args) {
      return checked(await client.rpc(name, args), name);
    },
  };
}

async function seed(owner, manager) {
  const { id } = checked(
    await owner.client.from("events").select("id").eq("owner_id", owner.id).single(),
    "owner event",
  );
  const subscription = checked(
    await owner.client.from("subscriptions").select("plan").eq("event_id", id).single(),
    "trial",
  );
  assert.equal(subscription.plan, "trial");
  const scope = { _event_id: id };
  const [invitation] = await owner.rpc("create_event_invitation", {
    ...scope,
    _email: manager.email,
    _role: "guest_manager",
  });
  const [accepted] = await manager.rpc("accept_event_invitation", { _token: invitation.token });
  assert.equal(accepted.event_id, id);
  assert.equal(accepted.role, "guest_manager");
  const [guest] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: group,
    _group_size: 1,
  });
  await owner.rpc("create_workspace_guest", { ...scope, _full_name: plain, _group_size: 1 });
  const person = checked(
    await owner.client
      .from("guest_members")
      .insert({ guest_id: guest.id, full_name: member })
      .select("id")
      .single(),
    "guest member",
  );
  const giftId = randomUUID();
  await owner.rpc("save_guest_gift", {
    ...scope,
    _guest_id: guest.id,
    _gift_id: giftId,
    _member_id: person.id,
    _expected_version: null,
    _amount: amount,
    _payment_method: method,
    _received_on: null,
    _check_due_on: null,
    _deposit_status: "not_applicable",
    _deposited_on: null,
    _notes: note,
  });
  const masked = (await manager.rpc("list_workspace_guests", scope)).find(
    (row) => row.id === guest.id,
  );
  assert.equal(masked.can_view_gifts, false);
  assert.equal(masked.gift_amount, null);
  assert.equal(masked.payment_method, null);

  async function verify(expectedGroups) {
    const guests = await owner.rpc("list_workspace_guests", scope);
    assert.deepEqual(guests.map((row) => row.full_name).sort(), [...expectedGroups].sort());
    const people = await owner.rpc("list_workspace_guest_members", scope);
    const gifts = await owner.rpc("list_guest_gifts", scope);
    if (!expectedGroups.includes(group)) {
      assert.equal(people.length, 0);
      assert.equal(gifts.length, 0);
      return;
    }
    assert.equal(people.length, 1);
    assert.equal(people[0].id, person.id);
    assert.equal(gifts.length, 1);
    const [gift] = gifts;
    assert.equal(gift.id, giftId);
    assert.equal(gift.guest_id, guest.id);
    assert.equal(gift.member_id, person.id);
    assert.equal(gift.amount, amount);
    assert.equal(gift.payment_method, method);
    assert.equal(gift.notes, note);
  }
  await verify([group, plain]);
  return { id, verify };
}

async function guestsPage(browser, account, sharedId) {
  const mobile = !!sharedId;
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
  if (sharedId) await page.getByLabel("בחירת Workspace").selectOption(sharedId);
  await page.goto(app + "/guests");
  return page;
}

async function confirmDelete(page, trigger, accept, canSeeGifts) {
  const prompt = page.waitForEvent("dialog", { timeout: 6000 }).then(async (dialog) => {
    const text = dialog.message();
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    assert.equal(dialog.type(), "confirm");
    if (canSeeGifts) assert.match(text, /מתנות/);
    else assert.doesNotMatch(text, /מתנה|מתנות|כספ|תשלום|₪|637|PayBox|gift/i);
  });
  await Promise.all([prompt, trigger.click()]);
}

async function checkPrivacy(page) {
  const text = await page.locator("body").innerText();
  assert.doesNotMatch(text, /₪|סכום מתנה|אמצעי תשלום|מתנות מפורטות|סך מתנות/);
  for (const value of [String(amount), method, note]) assert.ok(!text.includes(value));
}

const isDelete = (request) =>
  request.url().startsWith(API_URL + "/rest/v1/rpc/delete_workspace_guest") &&
  request.method() === "POST";

async function checkManager(page, verify) {
  const filter = page.getByPlaceholder("חיפוש לפי שם, טלפון או פרטי קבוצה...");
  const remove = button(page, "מחק אורח");
  const denial = page.getByText("אין הרשאה למחיקה הזו", { exact: false });
  await filter.fill(group);
  await remove.waitFor();
  await checkPrivacy(page);
  assert.equal(await ledger(page).count(), 0);
  assert.equal(await page.getByLabel(/סכום מתנה עבור|אמצעי תשלום עבור/).count(), 0);
  await confirmDelete(page, remove, true, false);
  await denial.waitFor();
  await remove.waitFor();
  await checkPrivacy(page);
  await verify([group, plain]);

  await filter.fill(plain);
  await page.getByText(plain, { exact: true }).filter({ visible: true }).waitFor();
  const [saved] = await Promise.all([
    page.waitForResponse((response) => isDelete(response.request())),
    confirmDelete(page, remove, true, false),
  ]);
  assert.ok(saved.ok());
  await remove.waitFor({ state: "hidden" });
  await verify([group]);

  // A fresh page ensures the earlier denial cannot satisfy this assertion.
  await page.reload();
  await button(page, "פרטים").click();
  const dialog = page.getByRole("dialog", { name: "פרטי קבוצה" });
  await dialog.getByText("1 מתוך 1 משתתפים פורטו").waitFor();
  const name = dialog.getByLabel("שם משתתף").first();
  assert.equal(await name.inputValue(), member);
  await confirmDelete(page, button(dialog, "מחק"), true, false);
  await denial.waitFor();
  await dialog.getByText("1 מתוך 1 משתתפים פורטו").waitFor();
  assert.equal(await name.inputValue(), member);
  await checkPrivacy(page);
  await verify([group]);
}

async function checkOwner(page, verify) {
  const row = page.getByRole("row").filter({ hasText: group });
  const remove = button(row, "מחק");
  const entry = ledger(page).getByRole("listitem").filter({ hasText: member });
  await entry.waitFor();
  assert.ok((await entry.innerText()).includes(String(amount)));
  assert.ok((await entry.innerText()).includes(method));
  let requests = 0;
  page.on("request", (request) => {
    if (isDelete(request)) requests++;
  });
  await confirmDelete(page, remove, false, true);
  await row.waitFor();
  await entry.waitFor();
  await verify([group]);
  assert.equal(requests, 0, "Cancelled delete must not reach the server");
  await confirmDelete(page, remove, true, true);
  await row.waitFor({ state: "hidden" });
  await ledger(page).getByText("עדיין אין מתנות מפורטות.").waitFor();
  assert.equal(await entry.count(), 0);
  assert.ok(!(await page.locator("body").innerText()).includes(String(amount)));
  await verify([]);
  assert.equal(requests, 1);
}

const browser = await chromium.launch();
try {
  const owner = await account();
  const manager = await account();
  const { id, verify } = await seed(owner, manager);
  const mobile = await guestsPage(browser, manager, id);
  await checkManager(mobile, verify);
  await mobile.context().close();
  await checkOwner(await guestsPage(browser, owner), verify);
} finally {
  try {
    await browser.close();
  } finally {
    // The owner cannot be removed while the workspace still has collaborators.
    let failed = false;
    for (const id of created.reverse()) {
      try {
        checked(await service.auth.admin.deleteUser(id), "remove local user");
      } catch {
        failed = true;
      }
    }
    if (failed) throw Error("Local account cleanup failed");
  }
}
console.log(
  "PASS Trial manager privacy, linked guest and member denial, plain delete and owner cascade",
);
