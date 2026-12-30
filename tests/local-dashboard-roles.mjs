// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-dashboard-roles.mjs <wedding-os-qa directory> [Playwright package root]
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

const created = [];
const overdue = "משימת בדיקה סגולה";
const expenseName = "הוצאה נסתרת מהמנהלים";
const giftNote = "הקדשה נסתרת מהמנהלים";
function checked({ error, data }, action) {
  if (error)
    throw Error("Local fixture failed at " + action + " (" + (error.code ?? "unknown") + ")");
  return data;
}
async function account() {
  const email = "qa-dashboard-" + randomUUID() + "@example.test";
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

async function seed(owner) {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" }).format(new Date());
  const day = (offset) =>
    new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);
  const { id } = checked(
    await owner.client
      .from("events")
      .update({ wedding_date: day(5) })
      .eq("owner_id", owner.id)
      .select("id")
      .single(),
    "date",
  );
  const scope = { _event_id: id };
  const [pair] = await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "קבוצת אורנים",
    _group_size: 2,
  });
  await owner.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "קבוצת ברושים",
    _group_size: 3,
  });
  await owner.rpc("set_guest_rsvp_state", {
    _guest_id: pair.id,
    _status: "confirmed",
    _confirmed_count: null,
  });
  const tableId = randomUUID();
  await owner.rpc("save_seating_layout", {
    ...scope,
    _layout_id: randomUUID(),
    _expected_version: null,
    _name: "בדיקת סקירה",
    _activate: true,
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
      objects: [],
      tables: [
        {
          id: tableId,
          number: 1,
          name: "שולחן אורנים",
          x: 500,
          y: 300,
          shape: "round",
          capacity: 8,
          rotation: 0,
          locked: false,
          notes: "",
        },
      ],
      assignments: [
        { id: randomUUID(), tableId, guestId: pair.id, memberId: null, count: 2, seatNumber: null },
      ],
    },
  });
  await owner.rpc("save_workspace_task", {
    ...scope,
    _task_id: randomUUID(),
    _expected_version: null,
    _title: overdue,
    _due_date: day(-2),
    _priority: "medium",
    _status: "todo",
    _category: "בדיקות",
    _template_key: null,
    _assignee_user_id: null,
    _vendor_id: null,
    _payment_id: null,
  });
  checked(
    await owner.client.from("vendors").insert({
      event_id: id,
      business_name: "צילום בדיקה",
      category: "photo",
      status: "booked",
    }),
    "booked vendor",
  );
  const expense = checked(
    await owner.client
      .from("expenses")
      .insert({
        event_id: id,
        name: expenseName,
        category: "photo",
        price: 9017,
      })
      .select("id")
      .single(),
    "private expense",
  );
  await owner.rpc("save_guest_gift", {
    ...scope,
    _gift_id: randomUUID(),
    _guest_id: pair.id,
    _member_id: null,
    _expected_version: null,
    _amount: 637.42,
    _payment_method: "PayBox",
    _received_on: null,
    _check_due_on: null,
    _deposit_status: "not_applicable",
    _deposited_on: null,
    _notes: giftNote,
  });
  return { id, expenseId: expense.id };
}

async function invite(owner, eventId, role) {
  const manager = await account();
  const [invite] = await owner.rpc("create_event_invitation", {
    _event_id: eventId,
    _email: manager.email,
    _role: role,
  });
  const [member] = await manager.rpc("accept_event_invitation", { _token: invite.token });
  assert.ok(member.event_id === eventId && member.role === role);
  const own = (await manager.rpc("list_my_workspace_access")).find((row) => row.is_owner);
  assert.ok(own && own.event_id !== eventId);
  return { ...manager, memberId: member.member_id, personalId: own.event_id, role };
}

const sharedSources = [
  "subscriptions",
  "list_workspace_guests",
  "list_workspace_rsvps",
  "list_seating_layouts",
  "notification_preferences",
  "notification_read_state",
];
const eventSources = ["vendors", "list_workspace_tasks", "list_event_documents"];

// Include GET, HEAD counts and POST RPCs. Ignore the manager's own event and never retain bodies.
function watchSharedRequests(page, { id, expenseId }) {
  const seen = new Set();
  page.on("request", (request) => {
    if (request.method() === "OPTIONS" || !request.url().startsWith(API_URL + "/rest/v1/")) return;
    const url = new URL(request.url());
    const scope = url.search + (request.postData() ?? "");
    if (!scope.includes(id) && !scope.includes(expenseId)) return;
    const endpoint = url.pathname.split("/").at(-1);
    seen.add(endpoint);
  });
  return seen;
}

function checkSources(seen, withManagement) {
  const allowed = withManagement ? [...sharedSources, ...eventSources] : sharedSources;
  for (const endpoint of allowed)
    assert.ok(seen.has(endpoint), "Missing shared source: " + endpoint);
  for (const endpoint of seen)
    assert.ok(allowed.includes(endpoint), "Unexpected shared source: " + endpoint);
}

const region = (root, name) => root.getByRole("region", { name, exact: true });
const overview = (page) => region(page, "סקירת האירוע");
const picker = (page) => page.getByRole("combobox", { name: "בחירת Workspace" });
async function checkBar(root, name, now, max) {
  const bar = root.getByRole("progressbar", { name, exact: true });
  await bar.waitFor();
  assert.equal(await bar.getAttribute("aria-valuenow"), String(now));
  assert.equal(await bar.getAttribute("aria-valuemax"), String(max));
}

async function checkOverview(page, withManagement) {
  const panel = overview(page);
  await panel.getByRole("heading", { name: "האירוע במבט אחד" }).waitFor();
  assert.equal(
    await panel.getByRole("button", { name: "עריכת שם האירוע", exact: true }).count(),
    0,
  );
  assert.equal(
    await panel.getByRole("button", { name: /^(הגדרת|עריכת) תאריך החתונה$/ }).count(),
    0,
  );
  const card = panel.locator('a[href="/guests"]').filter({ hasText: "מוזמנים" });
  await card.getByText("2 קבוצות הזמנה").waitFor();
  await card.getByText("5", { exact: true }).waitFor();
  await panel.getByText("1 מתוך 2 קבוצות השיבו").waitFor();
  const chart = region(panel, "התפלגות אישורי הגעה");
  await checkBar(chart, "אישרו", 2, 5);
  await checkBar(chart, "ממתינים", 3, 5);
  await checkBar(chart, "לא מגיעים", 0, 5);
  await region(panel, "סיכום הושבה").getByText("2 מתוך 5", { exact: true }).waitFor();
  const notices = region(panel, "התראות באירוע");
  await notices.getByRole("link", { name: /ממתינים לאישורי הגעה.*קבוצה אחת/ }).waitFor();
  const vendors = region(panel, "מצב ספקים");
  const tasks = region(panel, "התקדמות המשימות");
  const score = region(panel, "מדד מצב החתונה");
  for (const name of ["אישורי הגעה", "הושבה"])
    await score.getByRole("heading", { name, exact: true }).waitFor();
  for (const name of ["תקציב", "תשלומים"])
    assert.equal(await score.getByRole("heading", { name, exact: true }).count(), 0);
  for (const name of ["מסמכים", "ספקים", "משימות"])
    assert.equal(
      await score.getByRole("heading", { name, exact: true }).count(),
      Number(withManagement),
    );
  if (withManagement) {
    await checkBar(vendors, "סגורים", 1, 1);
    await checkBar(tasks, "הושלמו", 0, 1);
    await notices.getByRole("link", { name: new RegExp(overdue) }).waitFor();
    await notices.getByRole("link", { name: /חוזי ספקים חסרים/ }).waitFor();
  } else {
    assert.equal(await vendors.count(), 0);
    assert.equal(await tasks.count(), 0);
    assert.equal(await panel.getByText("ספקים", { exact: true }).count(), 0);
    assert.equal(await panel.getByText("חוזי ספקים חסרים").count(), 0);
    assert.equal(await panel.getByText(overdue).count(), 0);
  }
  assert.equal(await notices.getByRole("alert").count(), 0);
  const visible = await page.locator("body").innerText();
  for (const text of [
    "₪",
    "פירוט ההוצאות",
    "מחשבון תקציב חתונה",
    "פריטי הוצאה",
    "637.42",
    "9,017",
    expenseName,
    giftNote,
  ])
    assert.ok(!visible.includes(text), "Unexpected financial data in shared dashboard");
  for (const name of ["מתנות שנשמרו", "יועץ AI"]) assert.equal(await region(page, name).count(), 0);
  assert.ok(
    await panel.evaluate(
      (el) =>
        getComputedStyle(el).direction === "rtl" &&
        el.scrollWidth <= el.clientWidth &&
        document.documentElement.scrollWidth <= window.innerWidth,
    ),
    "RTL and dashboard width",
  );
}

async function checkNavigation(page, mobile, access, navigate = false) {
  const header = page.getByRole("navigation", { name: "ניווט באירוע", exact: true });
  const menu = page.getByRole("menu", { name: "תפריט", exact: true });
  const toggle = header.getByRole("button", { name: "תפריט", exact: true });
  const items = mobile ? menu : header;
  const entry = (label) =>
    items.getByRole(mobile ? "menuitem" : "link", { name: label, exact: true });
  const open = async () => {
    if (mobile) {
      await toggle.click();
      await menu.waitFor();
      assert.equal(await menu.evaluate((el) => getComputedStyle(el).direction), "rtl");
      assert.equal(
        await menu.evaluate((el) => getComputedStyle(el).animationName),
        "none",
        "Reduced motion",
      );
    }
  };
  await header.waitFor();
  if (mobile) {
    const bounds = await header.boundingBox();
    assert.ok(bounds && bounds.height <= 120, "The compact navigation occupies more than two rows");
  }
  await open();
  for (const label of ["מוזמנים", "הושבה", "הסעות", "התראות", "אישורי הגעה"])
    await entry(label).waitFor();
  for (const label of ["ספקים", "מסמכים", "משימות"])
    assert.equal(await entry(label).count(), Number(access !== "guest_manager"));
  for (const label of ["שיתוף", "סימולציות", "מחירון"])
    assert.equal(await entry(label).count(), Number(access === "owner"));
  if (mobile) {
    await entry("התנתק").scrollIntoViewIfNeeded();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("aria-haspopup") === "menu",
    );
  }
  if (!navigate) return;
  await open();
  await entry("התראות").click();
  await page.waitForURL(app + "/notifications");
  await header.waitFor();
  await open();
  await entry("סקירת האירוע").click();
  await page.waitForURL(app + "/dashboard");
  await overview(page).waitFor();
}

async function checkPersonal(page, personalId) {
  await picker(page).selectOption(personalId);
  await region(page, "מתנות שנשמרו").waitFor();
  await page.getByRole("heading", { name: "פירוט ההוצאות" }).waitFor();
  assert.equal(await overview(page).getByText("2 קבוצות הזמנה").count(), 0);
}

async function checkDowngrade(page, owner, manager, eventId, seen) {
  assert.equal(
    await owner.rpc("update_event_member_role", {
      _member_id: manager.memberId,
      _role: "guest_manager",
    }),
    true,
  );
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  // The first focus also refetches queries enabled by the old role while access refreshes.
  await refresh();
  await region(page, "התקדמות המשימות").waitFor({ state: "detached" });
  assert.ok((await picker(page).inputValue()) === eventId);
  await checkOverview(page, false);

  // Once the new role is known, subsequent refreshes must use only guest-manager sources.
  seen.clear();
  const fresh = page.waitForResponse(
    (response) =>
      response.url().startsWith(API_URL + "/rest/v1/rpc/list_workspace_guests") && response.ok(),
  );
  await refresh();
  await fresh;
  await checkOverview(page, false);
  checkSources(seen, false);
}

async function run(browser, owner, shared, manager, mobile, downgrade) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    await context.route("**/*", (route) => {
      const origin = new URL(route.request().url()).origin;
      return origin === app || origin === API_URL ? route.continue() : route.abort();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    const seen = watchSharedRequests(page, shared);
    try {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(manager.email);
      await page.locator('input[type="password"]').fill(manager.password);
      await page.getByRole("button", { name: "התחבר", exact: true }).click();
      await page.waitForURL(app + "/dashboard");
    } catch {
      throw Error("Local browser login failed");
    }

    const withManagement = manager.role === "event_manager";
    await picker(page).selectOption(shared.id);
    await checkOverview(page, withManagement);
    checkSources(seen, withManagement);
    await checkNavigation(page, mobile, manager.role, true);
    await checkOverview(page, withManagement);
    await checkPersonal(page, manager.personalId);
    await checkNavigation(page, mobile, "owner");
    await picker(page).selectOption(shared.id);
    await checkOverview(page, withManagement);
    checkSources(seen, withManagement);
    if (downgrade) {
      await checkDowngrade(page, owner, manager, shared.id, seen);
      await checkNavigation(page, mobile, "guest_manager");
    }
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch();
try {
  const owner = await account();
  const shared = await seed(owner);
  for (const role of ["guest_manager", "event_manager"]) {
    const manager = await invite(owner, shared.id, role);
    await run(browser, owner, shared, manager, true, false);
    await run(browser, owner, shared, manager, false, role === "event_manager");
  }
} finally {
  try {
    await browser.close();
  } finally {
    // Removing collaborators first allows the event owner's cascade.
    let failed = false;
    for (const id of created.reverse()) {
      try {
        checked(await service.auth.admin.deleteUser(id), "cleanup");
      } catch {
        failed = true;
      }
    }
    if (failed) throw Error("Local dashboard cleanup failed");
  }
}
console.log(
  "PASS dashboard role isolation, guest totals, RSVP, seating, notices, workspace switch and role downgrade",
);
