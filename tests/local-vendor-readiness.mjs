// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-vendor-readiness.mjs <wedding-os-qa directory> [Playwright package root]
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
const button = (root, name) => root.getByRole("button", { name, exact: true });
const required = (dialog) => dialog.getByRole("checkbox", { name: "ספק נדרש לחתונה", exact: true });
const status = (dialog) => dialog.getByRole("combobox", { name: "סטטוס", exact: true });
const primary = "צילום גבעות";
const alternate = "צילום שדות";

function checked({ error, data }, action) {
  if (error)
    throw Error(
      "Local readiness fixture failed at " + action + " (" + (error.code ?? "unknown") + ")",
    );
  return data;
}

async function setup(userId, credentials) {
  const owner = createClient(API_URL, ANON_KEY, options);
  checked(await owner.auth.signInWithPassword(credentials), "sign in");
  // Add calendar days to today's date in Israel, including across clock changes.
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" }).format(new Date());
  const wedding = new Date(today + "T00:00:00Z");
  wedding.setUTCDate(wedding.getUTCDate() + 5);
  const { id } = checked(
    await owner
      .from("events")
      .update({
        wedding_date: wedding.toISOString().slice(0, 10),
      })
      .eq("owner_id", userId)
      .select("id")
      .single(),
    "set wedding date",
  );
  const { plan } = checked(
    await owner.from("subscriptions").select("plan").eq("event_id", id).single(),
    "read plan",
  );
  assert.equal(plan, "trial");
  async function cancelFromOtherSession() {
    checked(
      await owner
        .from("vendors")
        .update({ status: "cancelled" })
        .eq("event_id", id)
        .eq("business_name", primary)
        .select("id")
        .single(),
      "cancel vendor in other session",
    );
  }
  async function persisted(isRequired, expectedStatus) {
    const rows = checked(
      await owner.from("vendors").select("business_name,status,is_required").eq("event_id", id),
      "verify saved vendors",
    );
    assert.equal(rows.length, 2);
    const current = rows.find((row) => row.business_name === primary);
    const other = rows.find((row) => row.business_name === alternate);
    assert.ok(current?.is_required === isRequired && current.status === expectedStatus);
    assert.ok(other?.is_required === false && other.status === "booked");
  }
  return { persisted, cancelFromOtherSession };
}

async function checkLayout(locator) {
  assert.ok(
    await locator.evaluate(
      (el) =>
        getComputedStyle(el).direction === "rtl" &&
        el.scrollWidth <= el.clientWidth &&
        document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
    "RTL or horizontal overflow in vendor readiness",
  );
}

async function save(dialog) {
  await checkLayout(dialog);
  await button(dialog, "שמירה").click();
  await dialog.waitFor({ state: "hidden" });
}

async function createVendor(page, name, isRequired) {
  await button(page, "ספק חדש").click();
  const dialog = page.getByRole("dialog", { name: "ספק חדש" });
  await dialog.getByRole("textbox", { name: /שם העסק/ }).fill(name);
  await dialog.getByRole("textbox", { name: /קטגוריה/ }).fill("צילום");
  assert.equal(await required(dialog).isChecked(), false);
  if (isRequired) await required(dialog).check();
  else await status(dialog).selectOption("booked");
  await save(dialog);
  await button(page, name).waitFor();
}

async function editPrimary(page, cancelFromOtherSession) {
  await page.goto(app + "/vendors");
  await page.getByPlaceholder("חיפוש לפי עסק, איש קשר או קטגוריה").fill(primary);
  await button(page, primary).waitFor();
  await button(page, alternate).waitFor({ state: "hidden" });
  await button(page, "עריכה").click();
  const dialog = page.getByRole("dialog", { name: "עריכת ספק · " + primary });
  await dialog.getByRole("checkbox", { name: "ספק נדרש לחתונה", checked: true }).waitFor();
  if (cancelFromOtherSession) {
    assert.equal(await status(dialog).inputValue(), "booked");
    await cancelFromOtherSession();
    await required(dialog).uncheck();
  } else await status(dialog).selectOption("booked");
  await save(dialog);
}

async function checkDashboard(page, booked) {
  await page.goto(app + "/dashboard");
  const panel = page.getByRole("region", { name: "מדד מצב החתונה", exact: true });
  const heading = panel.getByRole("heading", { name: "ספקים", level: 3, exact: true });
  await heading.waitFor();
  const header = heading.locator("..");
  const card = header.locator("..");
  if (booked === null) {
    await header.getByText("טרם משוקלל", { exact: true }).waitFor();
    assert.equal(await card.getByText(/ספקים נדרשים שנסגרו|\d+\/100/).count(), 0);
  } else {
    await card.getByText("ספקים נדרשים שנסגרו · " + booked + " מתוך 1", { exact: true }).waitFor();
    await header.getByText(booked ? "100/100" : "0/100", { exact: true }).waitFor();
  }
  await checkLayout(panel);
  await checkLayout(card);
}

async function exercise(browser, mobile) {
  const credentials = {
    email: "qa-ready-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "create owner",
  );
  let context;
  try {
    const { persisted, cancelFromOtherSession } = await setup(user.id, credentials);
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
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    try {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(credentials.email);
      await page.locator('input[type="password"]').fill(credentials.password);
      await button(page, "התחבר").click();
      await page.waitForURL(app + "/dashboard");
    } catch {
      throw Error("Local browser login failed");
    }
    await page.goto(app + "/vendors");
    await createVendor(page, primary, true);
    // A booked alternative in the same category must not improve the score.
    await createVendor(page, alternate, false);
    await persisted(true, "interested");
    await checkDashboard(page, 0);
    await editPrimary(page);
    await persisted(true, "booked");
    await checkDashboard(page, 1);
    await editPrimary(page, cancelFromOtherSession);
    await persisted(false, "cancelled");
    await checkDashboard(page, null);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id), "remove local owner");
    }
  }
}
const browser = await chromium.launch();
try {
  await exercise(browser, true);
  await exercise(browser, false);
} finally {
  await browser.close();
}
console.log(
  "PASS Trial vendor selection, booked alternative exclusion, booking and clearing readiness on mobile and desktop",
);
