// Run local-browser-qa.mjs against wedding-os-qa-auth with admin-actions,
// local Mailpit, confirmations enabled and auth.email.otp_expiry = 20.
// node tests/local-admin-recovery.mjs <QA directory> [Playwright package root]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, service, chromium, account, checked, readLink, cleanupAccounts } =
  localAuthFixture(true);
const config = readFileSync(resolve(process.argv[2], "supabase/config.toml"), "utf8");
assert.ok(
  /^otp_expiry\s*=\s*20\s*$/m.test(config),
  "Use the disposable 20-second email test project",
);
const resetPath = "/reset-password";
let stage = "initialization";
const browser = await chromium.launch();
let admin;
const endpoint = API_URL + "/functions/v1/admin-actions";

async function context(mobile) {
  const ctx = await browser.newContext({
    serviceWorkers: "block",
    timezoneId: "Asia/Jerusalem",
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  ctx.setDefaultTimeout(12000);
  await ctx.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  await ctx.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  return ctx;
}

async function checkDenied(user, recipient) {
  const result = await user.client.functions.invoke("admin-actions", {
    body: {
      action: "reset_password",
      payload: { email: recipient.email, redirectTo: app + resetPath },
    },
  });
  assert.equal(result.error?.context?.status, 403);
}

async function issue(page, target, mobile) {
  const email = page.getByText(target.email, { exact: true }).filter({ visible: true });
  await email.waitFor();
  const row = mobile ? email.locator("../../..") : email.locator("..");
  const button = row.getByRole("button", {
    name: "שלח מייל איפוס",
    exact: true,
  });
  await button.waitFor();
  const requests = [];
  const paused = Promise.withResolvers();
  const match = (req) =>
    req.method() === "POST" &&
    req.url() === endpoint &&
    req.postDataJSON().action === "reset_password";
  stage = "unsuccessful response and retry";
  const rejected = async (route) => {
    if (!match(route.request())) return route.fallback();
    return route.fulfill({
      status: 200,
      json: { ok: false },
      headers: { "access-control-allow-origin": "*" },
    });
  };
  await page.route(endpoint, rejected);
  try {
    await button.click();
    const notice = page.locator("[data-sonner-toast]").filter({ hasText: "איפוס" });
    await notice.waitFor();
    stage = "unconfirmed response displayed as " + (await notice.getAttribute("data-type"));
    assert.equal(await notice.getAttribute("data-type"), "error");
    assert.ok((await notice.textContent()).includes("לא התקבל אישור"));
    console.log("PASS reset request without acknowledgement shows an error");
    assert.ok(await button.isEnabled());
  } finally {
    await page.unroute(endpoint, rejected);
  }
  stage = "second attempt";
  const handler = async (route) => {
    if (!match(route.request())) return route.fallback();
    requests.push(route.request().postDataJSON().payload);
    if (requests.length > 1) return route.abort();
    await paused.promise;
    return route.fallback();
  };
  await page.route(endpoint, handler);
  try {
    const started = page.waitForRequest(match);
    await button.evaluate((node) => {
      node.click();
      node.click();
    });
    await started;
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
    const disabled = await button.isDisabled();
    const enabledOthers = await page
      .getByRole("button", { name: "שלח מייל איפוס", exact: true, disabled: false })
      .count();
    const completed = page.waitForResponse(
      (response) => match(response.request()) && response.ok(),
    );
    paused.resolve();
    await completed;
    const link = await readLink(target.email, resetPath);
    stage = "single reset request, observed " + requests.length + " pending disabled=" + disabled;
    assert.equal(requests.length, 1);
    assert.ok(disabled);
    assert.equal(enabledOthers, 2);
    assert.ok(requests[0].email === target.email && requests[0].redirectTo === app + resetPath);
    await page.getByText("בקשת האיפוס התקבלה", { exact: true }).waitFor();
    assert.ok(await button.isEnabled());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    return link;
  } finally {
    paused.resolve();
    await page.unroute(endpoint, handler);
  }
}
async function verifyLogin(user, password = user.password) {
  const { data, error } = await user.client.auth.signInWithPassword({
    email: user.email,
    password,
  });
  assert.ok(!error && data.user?.id === user.id);
}

async function subscriptions(panel, target) {
  stage = "subscription panel";
  const [workspace] = await target.rpc("list_my_workspace_access");
  const eventId = workspace.event_id;
  const row = panel.getByRole("row").filter({ hasText: target.email });
  const trial = "ניסיון פעיל";
  const premium = "Premium פעיל";
  const year = new Date().getUTCFullYear() + 2;
  const custom = year + "-02-15";
  const localTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jerusalem",
    dateStyle: "short",
    timeStyle: "medium",
  });
  const plan = async () =>
    checked(
      await target.client
        .from("subscriptions")
        .select("plan,premium_started_at,premium_expires_at,trial_started_at,trial_expires_at")
        .eq("event_id", eventId)
        .single(),
      "read subscription",
    );
  const history = async () =>
    checked(
      await service
        .from("subscription_events")
        .select("actor_id,action,details")
        .eq("event_id", eventId)
        .order("created_at", { ascending: false }),
      "audit",
    );
  const startCount = (await history()).length;
  let previous = await plan();
  let writes = 0;
  await row.getByText(trial, { exact: true }).waitFor();
  const actions = [
    ["Premium לחודש", "grant_premium", 1, premium],
    ["Premium ל-6 חודשים", "grant_premium", 6, premium],
    ["Premium ל-12 חודשים", "grant_premium", 12, premium],
    ["הארכה ב-6 חודשים", "extend_premium", 6, premium],
    ["עד תאריך", "grant_premium", null, premium],
    ["ביטול Premium", "revoke_premium", null, "Premium פג"],
    ["איפוס ניסיון", "reset_trial", 21, trial],
  ];
  for (const [name, action, months, label] of actions) {
    stage = "admin subscription " + action + " " + months;
    const details = row.locator("details");
    if (!(await details.evaluate((d) => d.open))) await details.locator("summary").click();
    if (name === "עד תאריך") await row.getByLabel("תאריך סיום Premium מותאם").fill(custom);
    if (["reset_trial", "revoke_premium"].includes(action))
      panel.once("dialog", (dialog) => dialog.accept());
    const rpc = panel.waitForResponse(
      (r) =>
        r.url() === API_URL + "/rest/v1/rpc/admin_set_subscription" &&
        r.request().method() === "POST",
    );
    const refresh = panel.waitForResponse(
      (r) =>
        r.url() === endpoint &&
        r.request().method() === "POST" &&
        r.request().postDataJSON().action === "list_users",
    );
    await row.getByRole("button", { name, exact: true }).click();
    assert.ok((await rpc).ok());
    assert.ok((await refresh).ok());
    await row.getByText(label, { exact: true }).waitFor();
    const current = await plan();
    const entries = await history();
    const entry = entries[0];
    assert.equal(entries.length, startCount + ++writes);
    assert.ok(entry.actor_id === admin.id && entry.action === action);
    assert.equal(entry.details.months_or_days, months);
    assert.equal(entry.details.previous.premium_expires_at, previous.premium_expires_at);
    assert.equal(entry.details.current.premium_expires_at, current.premium_expires_at);
    const expires = new Date(current.premium_expires_at);
    if (action === "reset_trial") {
      assert.equal(current.plan, "trial");
      assert.equal(current.premium_expires_at, null);
      assert.equal(current.premium_started_at, null);
      assert.equal(
        Date.parse(current.trial_expires_at) - Date.parse(current.trial_started_at),
        21 * 86400000,
      );
    } else {
      assert.equal(current.plan, "premium");
      if (action === "revoke_premium") assert.ok(expires.getTime() <= Date.now() + 1000);
      else if (!months) assert.equal(localTime.format(expires), "15/02/" + year + ", 23:59:59");
      else {
        const base = new Date(
          action === "extend_premium" ? previous.premium_expires_at : current.premium_started_at,
        );
        const originalDay = base.getUTCDate();
        base.setUTCMonth(base.getUTCMonth() + months + 1, 0);
        base.setUTCDate(Math.min(base.getUTCDate(), originalDay));
        assert.equal(expires.getTime(), base.getTime());
      }
    }
    previous = current;
  }
  console.log("PASS admin subscription actions, refreshed labels and audits", writes);
}

async function run(mobile, target) {
  const owner = await context(mobile);
  const recipient = await context(mobile);
  try {
    stage = "admin sign-in";
    const panel = await owner.newPage();
    await panel.goto(app + "/login");
    await panel.locator("input[type=email]").fill(admin.email);
    await panel.locator("input[type=password]").fill(admin.password);
    await panel.getByRole("button", { name: "התחבר", exact: true }).click();
    await panel.waitForURL(app + "/admin");
    stage = "admin action in " + (mobile ? "mobile card" : "desktop table");
    const link = await issue(panel, target, mobile);
    const page = await recipient.newPage();
    if (mobile) {
      stage = "expired link before first use";
      await delay(21000);
      const verified = page.waitForResponse((r) => new URL(r.url()).pathname === "/auth/v1/verify");
      await page.goto(link);
      const redirect = new URL((await verified).headers().location);
      assert.ok(
        redirect.pathname === resetPath &&
          new URLSearchParams(redirect.hash.slice(1)).get("error_code") === "otp_expired",
      );
      await page.getByRole("link", { name: "בקשת קישור חדש" }).waitFor();
      assert.equal(await page.locator("input[type=password]").count(), 0);
      await verifyLogin(target);
    } else {
      stage = "recipient reset";
      await page.goto(link);
      await page.getByText(target.email, { exact: true }).waitFor();
      const next = randomUUID() + randomUUID();
      await page.getByLabel("סיסמה חדשה", { exact: true }).fill(next);
      await page.getByLabel("אישור הסיסמה החדשה").fill(next);
      await page.getByRole("button", { name: "עדכון סיסמה" }).click();
      await page.waitForURL(app + "/dashboard");
      await verifyLogin(target, next);
    }
    stage = "admin unchanged";
    await verifyLogin(admin);
    await panel.reload();
    await panel.getByText(target.email, { exact: true }).filter({ visible: true }).waitFor();
    console.log(
      "PASS",
      mobile ? "mobile admin, expired unused link" : "desktop admin, successful recipient reset",
    );
    if (!mobile) await subscriptions(panel, target);
  } finally {
    await owner.close();
    await recipient.close();
  }
}

try {
  const first = await account();
  const second = await account();
  admin = await account();
  stage = "regular user denied";
  await checkDenied(first, second);
  stage = "temporary local admin";
  checked(
    await service
      .from("user_roles")
      .insert({ user_id: admin.id, role: "admin" })
      .select("id")
      .single(),
    stage,
  );
  stage = "suspended admin denied";
  checked(
    await service
      .from("profiles")
      .update({ is_active: false })
      .eq("id", admin.id)
      .select("id")
      .single(),
    stage,
  );
  await checkDenied(admin, second);
  checked(
    await service
      .from("profiles")
      .update({ is_active: true })
      .eq("id", admin.id)
      .select("id")
      .single(),
    stage,
  );
  console.log("PASS ordinary user and suspended admin denied");
  await run(false, first);
  await run(true, second);
} catch {
  throw Error("Admin recovery failed at " + stage);
} finally {
  try {
    await browser.close();
    if (admin)
      checked(
        await service.from("user_roles").delete().eq("user_id", admin.id).eq("role", "admin"),
        "admin role cleanup",
      );
  } finally {
    await cleanupAccounts();
  }
}
