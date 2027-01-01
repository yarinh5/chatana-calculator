// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-dashboard-roles.mjs <wedding-os-qa directory> [Playwright root] [--realtime] [--webkit]
// --realtime selects the isolated sync stack. Both stacks use the same local Auth fixture.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, service, checked, account, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const overdue = "משימת בדיקה סגולה";
const expenseName = "הוצאה נסתרת מהמנהלים";
const giftNote = "הקדשה נסתרת מהמנהלים";
const weddingName = "החתונה של נועה ועומר בגן האירועים ליד הים עם המשפחה והחברים הקרובים";

async function seed(owner) {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jerusalem" }).format(new Date());
  const day = (offset) =>
    new Date(Date.parse(today) + offset * 86400000).toISOString().slice(0, 10);
  const { id } = checked(
    await owner.client
      .from("events")
      .update({ wedding_date: day(5), event_name: weddingName })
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
  assert.ok((await picker(page).getAttribute("title"))?.startsWith(weddingName));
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

async function checkPlanChanges(page, admin, eventId, seen) {
  const label = (name) => page.getByRole("link", { name });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const trial = label(/^ניסיון חינם ·/);
  const premium = label(/^Premium · פעיל עד/);
  const enter = button("מצב יום החתונה");
  const back = button("חזרה לניהול");
  const add = button("הוסף אורח");
  const change = async (action, expected) => {
    const updated = await admin.rpc("admin_set_subscription", {
      _event_id: eventId,
      _action: action,
      ...(action === "grant_premium" ? { _months: 1 } : {}),
    });
    assert.equal(updated.plan, action === "reset_trial" ? "trial" : "premium");
    assert.equal(updated.event_id, eventId);
    // No reload, focus change or navigation between the external write and the new label.
    seen.clear();
    await page.clock.fastForward(61_000);
    await expected.waitFor({ timeout: 6000 });
    assert.ok(
      seen.has("subscriptions"),
      "Open manager tab missed the subscription refresh after " + action,
    );
    assert.equal(await picker(page).inputValue(), eventId);
    assert.ok(
      !seen.has("expenses") && !seen.has("expense_payments"),
      "No financial reads for a guest manager",
    );
  };

  await trial.waitFor();
  await change("grant_premium", premium);
  checkSources(seen, false);
  await overview(page).locator('a[href="/guests"]').click();
  await premium.waitFor();
  await enter.click();
  await back.waitFor();
  await change("revoke_premium", label(/^פג תוקף$/));
  await back.waitFor({ state: "detached" });
  await page.getByText("תקופת ה-Premium הסתיימה", { exact: true }).waitFor();
  await add.click();
  await page.getByRole("dialog", { name: "תקופת ה-Premium הסתיימה" }).waitFor();
  await page.keyboard.press("Escape");
  await change("reset_trial", trial);
  await enter.click();
  await page.getByRole("dialog", { name: 'מצב "מי הגיע" זמין ב-Premium' }).waitFor();
  await page.keyboard.press("Escape");
  await add.click();
  await page.getByRole("heading", { name: "הוסף אורח", exact: true }).waitFor();
  console.log("PASS external grant, revoke in reception and Trial reset on same open tab");
}

async function run(browser, owner, shared, manager, mobile, admin) {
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
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|45321)\/)/, (ws) =>
      ws.close(),
    );
    await context.clock.install();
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
    const downgrade = withManagement && !mobile;
    if (downgrade) {
      await checkDowngrade(page, owner, manager, shared.id, seen);
      await checkNavigation(page, mobile, "guest_manager");
    }
    // Start as guest manager on mobile and use the downgraded account on desktop.
    if (downgrade || (mobile && !withManagement)) {
      await checkPlanChanges(page, admin, shared.id, seen);
    }
  } finally {
    await context.close();
  }
}

const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let admin;
try {
  const owner = await account();
  const shared = await seed(owner);
  admin = await account();
  checked(
    await service.from("user_roles").insert({ user_id: admin.id, role: "admin" }),
    "local admin",
  );
  for (const role of ["guest_manager", "event_manager"]) {
    const manager = await invite(owner, shared.id, role);
    await run(browser, owner, shared, manager, true, admin);
    await run(browser, owner, shared, manager, false, admin);
  }
} finally {
  try {
    await browser.close();
  } finally {
    if (admin)
      checked(
        await service.from("user_roles").delete().eq("user_id", admin.id).eq("role", "admin"),
        "admin cleanup",
      );
    await cleanupAccounts();
  }
}
console.log(
  "PASS dashboard role isolation, guest totals, RSVP, seating, notices, workspace switch and role downgrade",
);
