// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-notice-navigation.mjs <wedding-os-qa directory> [Playwright package root]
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
function checked({ error, data }, action) {
  if (error)
    throw Error(
      "Local notice fixture failed at " + action + " (" + (error.code ?? "unknown") + ")",
    );
  return data;
}

async function setup(userId, credentials) {
  const owner = createClient(API_URL, ANON_KEY, options);
  checked(await owner.auth.signInWithPassword(credentials), "sign in");
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" }).format(new Date());
  const day = (offset) => {
    const date = new Date(today + "T00:00:00Z");
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  };
  const { id: eventId } = checked(
    await owner
      .from("events")
      .update({ wedding_date: day(5) })
      .eq("owner_id", userId)
      .select("id")
      .single(),
    "set wedding date",
  );
  const { plan } = checked(
    await owner.from("subscriptions").select("plan").eq("event_id", eventId).single(),
    "read plan",
  );
  assert.equal(plan, "trial");

  const tasks = [];
  // Give every task a different overdue date. The dashboard may order notices
  // differently from the date-sorted list, so derive its target from its link.
  for (const color of ["כחולה", "סגולה", "כתומה", "ירוקה", "צהובה"]) {
    const title = "משימת בדיקה " + color;
    const [saved] = checked(
      await owner.rpc("save_workspace_task", {
        _event_id: eventId,
        _task_id: randomUUID(),
        _expected_version: null,
        _title: title,
        _due_date: day(-7 + tasks.length),
        _priority: "medium",
        _status: "todo",
        _category: "בדיקות",
        _template_key: null,
        _assignee_user_id: null,
        _vendor_id: null,
        _payment_id: null,
      }),
      "save task",
    );
    tasks.push({ title, id: saved.id, version: saved.version });
  }
  const unanswered = ["קבוצת בדיקה אלף", "קבוצת בדיקה בית", "קבוצת בדיקה גימל"];
  const answered = ["קבוצת בדיקה דלת", "קבוצת בדיקה הא", "קבוצת בדיקה וו"];
  for (const [name, status] of [
    [unanswered[0], "not_sent"],
    [unanswered[1], "sent"],
    [unanswered[2], "awaiting_response"],
    [answered[0], "confirmed"],
    [answered[1], "declined"],
    [answered[2], "partially_confirmed"],
  ]) {
    const [guest] = checked(
      await owner.rpc("create_workspace_guest", {
        _event_id: eventId,
        _full_name: name,
        _group_size: 2,
      }),
      "create synthetic group",
    );
    if (status !== "not_sent") {
      const [rsvp] = checked(
        await owner.rpc("set_guest_rsvp_state", {
          _guest_id: guest.id,
          _status: status,
          _confirmed_count: status === "partially_confirmed" ? 1 : null,
        }),
        "record reply",
      );
      assert.equal(rsvp.status, status);
    }
  }
  const remove = async (task) => {
    const result = checked(
      await owner.rpc("delete_workspace_task", {
        _event_id: eventId,
        _task_id: task.id,
        _expected_version: task.version,
      }),
      "remove task in separate session",
    );
    assert.equal(result, true);
  };
  return { tasks, unanswered, answered, remove };
}

async function checkScreen(page, path) {
  assert.ok(
    page.url() === app + path,
    "Expected a clean route without identifiers or query parameters",
  );
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
    "Horizontal overflow on " + path,
  );
}
async function follow(link, path) {
  assert.ok((await link.getAttribute("href")) === path, "Notice destination included extra data");
  await link.click();
  await link.page().waitForURL(app + path);
}
const current = (page) => page.locator('article[aria-current="true"]');
const noticeLink = (page, title) =>
  page
    .getByRole("listitem")
    .filter({ has: page.getByText(title, { exact: true }) })
    .getByRole("link", { name: "למשימה", exact: true });

async function checkTask(page, title) {
  const marked = current(page);
  await marked.getByRole("heading", { level: 3, name: title }).waitFor();
  await marked.getByText("מההתראה", { exact: true }).waitFor();
  await page.locator('article[aria-current="true"]:focus').waitFor();
  assert.equal(await marked.count(), 1);
  assert.equal(await page.getByText("מההתראה", { exact: true }).count(), 1);
  assert.equal(await page.getByRole("heading", { name: /^(עריכת משימה|משימה חדשה)$/ }).count(), 0);
  await checkScreen(page, "/tasks");
}

async function checkTaskLinks(page, { tasks, remove }) {
  const dashboard = page.getByRole("region", { name: "התראות באירוע", exact: true });
  const first = dashboard.getByRole("link").filter({ hasText: "משימת בדיקה" }).first();
  const detail = await first.innerText();
  const overviewTarget = tasks.find((task) => detail.includes(task.title));
  assert.ok(overviewTarget, "Dashboard link did not identify its task");
  await checkScreen(page, "/dashboard");
  await follow(first, "/tasks");
  await checkTask(page, overviewTarget.title);

  // Use a different task near the end of the list, independent of UUID order.
  const target = tasks.filter((task) => task !== overviewTarget).at(-1);
  await page.goto(app + "/notifications");
  const link = noticeLink(page, target.title);
  await link.waitFor();
  await checkScreen(page, "/notifications");
  await follow(link, "/tasks");
  await checkTask(page, target.title);
  assert.ok(
    await current(page).evaluate((el) => [...document.querySelectorAll("article")].indexOf(el) > 0),
    "Target should be lower in the list",
  );
  await page.reload();
  await checkTask(page, target.title);

  // Enter via an ordinary document navigation so no notification state is supplied.
  await page.goto(app + "/notifications");
  await page.goto(app + "/tasks");
  await page.getByRole("heading", { level: 3, name: target.title, exact: true }).waitFor();
  assert.equal(await current(page).count(), 0);
  assert.equal(await page.getByText("מההתראה", { exact: true }).count(), 0);
  await checkScreen(page, "/tasks");

  const stale = tasks.find((task) => task !== overviewTarget && task !== target);
  await page.goto(app + "/notifications");
  const oldLink = noticeLink(page, stale.title);
  await oldLink.waitFor();
  await remove(stale);
  await follow(oldLink, "/tasks");
  await page.getByText("המשימה מההתראה אינה זמינה באירוע הזה.", { exact: true }).waitFor();
  await page.getByRole("heading", { level: 3, name: target.title, exact: true }).waitFor();
  assert.equal(await current(page).count(), 0);
  assert.equal(
    await page.getByRole("heading", { level: 3, name: stale.title, exact: true }).count(),
    0,
  );
  await checkScreen(page, "/tasks");
}

async function checkRsvpLink(page, { unanswered, answered }) {
  await page.goto(app + "/notifications");
  const link = page.getByRole("link", { name: "לקבוצות שטרם השיבו", exact: true });
  await follow(link, "/rsvp");
  const filter = page.getByRole("combobox", { name: "סינון לפי סטטוס", exact: true });
  const results = filter.locator("xpath=ancestor::section[1]");
  const visible = (name) => results.getByText(name, { exact: true }).filter({ visible: true });
  for (const name of unanswered) await visible(name).waitFor();
  assert.equal(await filter.inputValue(), "unanswered");
  for (const name of answered) assert.equal(await visible(name).count(), 0);
  await button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
  const audience = page.getByRole("combobox", { name: "בחרו נמענים", exact: true });
  await audience.waitFor();
  assert.equal(await audience.inputValue(), "awaiting_only");
  await audience.selectOption("all");
  const matchFilter = button(page, "בחרו רק קבוצות שטרם השיבו");
  await matchFilter.click();
  assert.equal(await audience.inputValue(), "awaiting_only");
  await checkScreen(page, "/rsvp");
  await filter.selectOption("all");
  for (const name of [...unanswered, ...answered]) await visible(name).waitFor();
  await checkScreen(page, "/rsvp");
}

async function run(browser, mobile) {
  const credentials = {
    email: "qa-notice-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "create test owner",
  );
  let context;
  try {
    const fixture = await setup(user.id, credentials);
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
    await checkTaskLinks(page, fixture);
    await checkRsvpLink(page, fixture);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id), "delete local owner");
    }
  }
}
const browser = await chromium.launch();
try {
  await run(browser, true);
  await run(browser, false);
} finally {
  await browser.close();
}
console.log(
  "PASS Trial mobile and desktop notice links, task focus on reload, normal and stale tasks, and unanswered RSVP filter",
);
