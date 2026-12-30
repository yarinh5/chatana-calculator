// Use local-browser-qa.mjs with an isolated wedding-os-qa-sync stack, admin-actions and _shared.
// node tests/local-admin-accounts.mjs <QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the isolated sync stack");
const {
  app,
  API_URL,
  ANON_KEY,
  account,
  checked,
  cleanupAccounts,
  created,
  service,
  chromium,
  webkit,
} = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const email = "qa-admin-create-" + randomUUID() + "@example.test";
const password = randomUUID();
const replacement = randomUUID();
const endpoint = API_URL + "/functions/v1/admin-actions";
let stage = "seed";
let admin;
let release;
let hold;
const writes = [];

async function login(secret) {
  const client = createClient(API_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
  });
  const result = await client.auth.signInWithPassword({ email, password: secret });
  return { client, ...result };
}

try {
  admin = await account();
  checked(
    await service.from("user_roles").insert({ user_id: admin.id, role: "admin" }),
    "local admin",
  );
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(12000);
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (![app, API_URL].includes(url.origin)) return route.abort();
    if (url.href === endpoint && request.method() === "POST") {
      const { action } = request.postDataJSON();
      if (action === "create_user" || action === "update_user") {
        writes.push(action);
        await hold;
      }
    }
    return route.continue();
  });
  const button = (name) =>
    page.getByRole("button", { name, exact: true }).filter({ visible: true });
  const field = page.locator("form input").last();
  async function checkPassword(label, required) {
    stage = label + " password masking";
    assert.equal(await field.getAttribute("type"), "password");
    assert.equal(await field.getAttribute("autocomplete"), "new-password");
    assert.equal(await field.evaluate((el) => el.required), required);
    await field.fill("short");
    assert.ok(await field.evaluate((el) => el.validity.tooShort));
    await field.fill("");
    assert.equal(await field.evaluate((el) => el.validity.valid), !required);
  }
  async function save(name, action) {
    stage = action + " pending";
    const count = writes.length;
    hold = new Promise((resolve) => {
      release = resolve;
    });
    const outgoing = page.waitForRequest(
      (r) => r.url() === endpoint && r.method() === "POST" && r.postDataJSON().action === action,
    );
    await button(name).click();
    await outgoing;
    try {
      assert.ok(await button("ביטול").isDisabled());
      assert.ok(await field.isDisabled());
      await page.mouse.click(4, 4);
      assert.ok(await field.isVisible());
      await page.locator("form").evaluate((form) => form.requestSubmit());
    } finally {
      release();
    }
    stage = action + " completion";
    await field.waitFor({ state: "detached" });
    assert.deepEqual(writes.slice(count), [action]);
  }
  stage = "admin login";
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(admin.email);
  await page.locator("input[type=password]").fill(admin.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/admin");
  await page.getByText(admin.email, { exact: true }).filter({ visible: true }).waitFor();
  await button("הוסף משתמש").click();
  await checkPassword("create", true);
  await page.getByPlaceholder("שם מלא").fill("נועה בדיקה");
  const address = page.locator("form input[type=email]");
  await address.fill(admin.email);
  await field.fill(password);
  stage = "duplicate rejected with draft intact";
  const rejected = page.waitForResponse(
    (r) =>
      r.url() === endpoint &&
      r.request().method() === "POST" &&
      r.request().postDataJSON().action === "create_user",
  );
  await button("צור חשבון").click();
  assert.ok(!(await rejected).ok());
  await address.fill(email);
  assert.ok((await field.inputValue()) === password);
  await save("צור חשבון", "create_user");
  stage = "real trial owner and role";
  const first = await login(password);
  const { user } = checked(first, "new account login");
  assert.ok(user.email_confirmed_at);
  const roles = checked(
    await service.from("user_roles").select("role").eq("user_id", user.id),
    "roles",
  );
  assert.deepEqual(roles, [{ role: "user" }]);
  const event = checked(
    await first.client.from("events").select("id").eq("owner_id", user.id).single(),
    "event",
  );
  const plan = checked(
    await first.client.from("subscriptions").select("plan").eq("event_id", event.id).single(),
    "trial",
  );
  assert.equal(plan.plan, "trial");
  const denied = await first.client.functions.invoke("admin-actions", {
    body: { action: "list_users" },
  });
  assert.equal(denied.error?.context?.status, 403);
  stage = "edit target";
  const row = page
    .locator(mobile ? "div.rounded-2xl" : "tr")
    .filter({ hasText: email, visible: true })
    .filter({ has: button("ערוך") })
    .last();
  const edit = row.getByRole("button", { name: "ערוך", exact: true });
  await edit.click();
  await checkPassword("edit", false);
  stage = "edit name only";
  await page.locator("form input").first().fill("נועה מעודכנת");
  await save("שמור", "update_user");
  stage = "unchanged login after editing name";
  await row.getByText("נועה מעודכנת", { exact: true }).waitFor();
  assert.ok(checked(await login(password), "unchanged login").user.id === user.id);
  await edit.click();
  assert.ok((await field.inputValue()) === "");
  await field.fill(replacement);
  await save("שמור", "update_user");
  stage = "verify changed password";
  assert.equal((await login(password)).error?.code, "invalid_credentials");
  assert.ok(checked(await login(replacement), "changed login").user.id === user.id);
  console.log(
    mobile ? "WebKit 390x844" : "Chromium desktop",
    "Admin create and edit, duplicate, pending, trial, role and logins passed",
  );
} catch (error) {
  throw Error("Local admin account QA failed at " + stage + " (" + error.name + ")");
} finally {
  release?.();
  try {
    await browser.close();
    if (admin)
      checked(
        await service.from("user_roles").delete().eq("user_id", admin.id).eq("role", "admin"),
        "drop local role",
      );
    const { users } = checked(await service.auth.admin.listUsers(), "cleanup lookup");
    const synthetic = users.find((u) => u.email === email);
    if (synthetic) created.push(synthetic.id);
  } finally {
    await cleanupAccounts();
  }
}
