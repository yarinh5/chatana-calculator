// node tests/wedding-owner-smoke.mjs <isolated wedding-os-qa directory> [Playwright package root] [--webkit]
// --realtime selects the isolated wedding-os-qa-sync stack. WebSockets stay blocked.
// --wedding in place of the directory requires a dedicated, empty QA owner account.
// Both targets serve the release build over loopback. Only Auth login/logout may mutate state.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { build, loadEnv, preview } from "vite";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const [, , target, packageRoot] = process.argv.filter(
  (arg) => arg !== "--webkit" && arg !== "--realtime",
);
const live = target === "--wedding";
const app = "http://127.0.0.1:8099";
const wedding = "https://ehafotldengktjwzjkch.supabase.co";
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium, webkit } = require("playwright");
let stage = "configuration";
class CheckFailed extends Error {}
function check(ok, reason) {
  if (!ok) throw new CheckFailed(reason);
}

function weddingAccount() {
  const email = process.env.WEDDING_QA_EMAIL;
  const password = process.env.WEDDING_QA_PASSWORD;
  delete process.env.WEDDING_QA_EMAIL;
  delete process.env.WEDDING_QA_PASSWORD;
  check(
    /^qa-[^@\s]+@[^@\s]+$/i.test(email) && password,
    "Dedicated Wedding QA credentials required",
  );
  check(!process.env.DEBUG && !process.env.PWDEBUG, "Disable browser debug logging");
  return { email, password };
}

const screens = [
  [
    "dashboard",
    "סקירה ותקציב",
    null,
    /^אין הוצאות עדיין/,
    [
      "guest_settings",
      "expenses",
      "expense count",
      "event_budget_plans",
      "expense_budget_targets",
      "list_workspace_guests",
      "list_workspace_rsvps",
      "active seating",
    ],
  ],
  [
    "guests",
    "מוזמנים",
    "רשימת המוזמנים",
    "אין אורחים להצגה",
    [
      "list_workspace_guests",
      "list_workspace_guest_members",
      "list_guest_gifts",
      "guest_categories",
    ],
  ],
  [
    "rsvp",
    "אישורי הגעה",
    "אישורי הגעה",
    "אין קבוצות להזמנה שתואמות לחיפוש.",
    ["list_workspace_rsvps_with_link_id", "get_workspace_rsvp_settings"],
  ],
  ["vendors", "ספקים", "ספקים", "אין ספקים עדיין. אפשר להתחיל מספק ראשון.", ["vendors"]],
  ["seating", "הושבה", "סקיצת האולם", "0 אישרו הגעה וטרם שובצו", ["list_seating_layouts"]],
  [
    "tasks",
    "משימות",
    "משימות וציר זמן",
    "עדיין אין משימות. אפשר להוסיף משימה או להתחיל מתבנית.",
    ["list_workspace_tasks"],
  ],
  ["documents", "מסמכים", "מסמכים וחוזים", "אין מסמכים להצגה.", ["list_event_documents"]],
  [
    "transport",
    "הסעות",
    "ניהול הסעות",
    "עדיין אין רכבים בטיוטה.",
    ["get_workspace_transport_plan"],
  ],
  [
    "notifications",
    "התראות",
    "מרכז התראות",
    /^(התראה אחת שלא נקראה|\d+ התראות שלא נקראו)$/,
    ["notification_read_state", "notification_preferences"],
  ],
  [
    "scenarios",
    "סימולציות",
    "סימולציות תקציב",
    "מקור: שיעור הגעה צפוי בהגדרות האירוע",
    ["guest_settings", "expenses", "event_budget_plans"],
  ],
  [
    "market-prices",
    "מחירון",
    "מחירון לתכנון",
    /^(טרם פורסם מחירון במערכת\.|גרסה .*תאריך תוקף)/,
    ["get_market_catalog"],
  ],
  [
    "workspace",
    "שיתוף",
    "ניהול שיתוף",
    "אין הזמנות פתוחות.",
    ["get_workspace_owner", "list_workspace_members", "list_pending_event_invitations"],
  ],
];

const tables = new Set([
  "profiles",
  "user_roles",
  "subscriptions",
  "events",
  "expenses",
  "expense_payments",
  "vendors",
  "event_budget_plans",
  "expense_budget_targets",
  "guest_settings",
  "guest_categories",
  "notification_read_state",
  "notification_preferences",
]);
const reads = new Set([
  "list_my_workspace_access",
  "get_workspace_owner",
  "list_pending_event_invitations",
  "list_workspace_members",
  "list_workspace_guests",
  "list_workspace_guest_members",
  "list_guest_gifts",
  "get_event_gift_balance",
  "list_workspace_rsvps",
  "list_workspace_rsvps_with_link_id",
  "get_workspace_rsvp_settings",
  "get_workspace_transport_plan",
  "list_seating_layouts",
  "list_workspace_tasks",
  "list_event_documents",
  "get_market_catalog",
]);

// Restrict the browser even on a regression. Never print a URL, Playwright trace, response or user value.
async function monitor(context, api, account) {
  let seen = new Set();
  let failure;
  let userId;
  let eventId;
  let status;
  const fail = (reason) => {
    failure ??= reason;
  };
  context.on("weberror", () => fail("Application threw"));
  await context.routeWebSocket("**/*", (socket) => socket.close());
  await context.route("**/*", async (route) => {
    const started = stage;
    const documentReads = seen;
    const request = route.request();
    const { origin, pathname, searchParams } = new URL(request.url());
    const method = request.method();
    if (origin === app && method === "GET") return route.continue();
    if (origin === "https://fonts.googleapis.com" || origin === "https://fonts.gstatic.com")
      return route.abort();
    const name = pathname.split("/").at(-1);
    const login =
      pathname === "/auth/v1/token" &&
      method === "POST" &&
      searchParams.get("grant_type") === "password";
    const logout = pathname === "/auth/v1/logout" && method === "POST";
    const table =
      pathname === "/rest/v1/" + name && tables.has(name) && ["HEAD", "GET"].includes(method);
    const rpc = pathname === "/rest/v1/rpc/" + name && reads.has(name) && method === "POST";
    if (origin !== api || !(login || logout || table || rpc)) {
      fail("Unexpected request blocked");
      return route.abort();
    }
    try {
      const expenseCount = name === "expenses" && searchParams.get("select") === "id";
      if (expenseCount) {
        check(
          method === "GET" &&
            searchParams.get("limit") === "0" &&
            searchParams.get("event_id") === "eq." + eventId &&
            request.headers().prefer?.includes("count=exact"),
          "Expected an exact, event-scoped expense count using GET with zero rows",
        );
      }
      if (login) {
        const body = request.postDataJSON();
        check(
          !userId && body.email === account.email && body.password === account.password,
          "Unexpected login",
        );
      }
      const response = await route.fetch({ maxRedirects: 0 });
      check(response.ok(), name + " returned HTTP " + response.status());
      if (expenseCount) {
        const rows = await response.json();
        check(
          response.headers()["content-range"] === "*/0" && Array.isArray(rows) && rows.length === 0,
          "Expected an empty account count with no expense rows",
        );
      }
      if (login) {
        const { user } = await response.json();
        check(
          user?.id && user.email === account.email && user.email_confirmed_at,
          "Expected a confirmed QA user",
        );
        userId = user.id;
      }
      if (name === "user_roles") {
        const roles = await response.json();
        check(roles.length === 1 && roles[0].role === "user", "Expected non-admin QA owner");
      }
      if (name === "list_my_workspace_access") {
        const access = await response.json();
        check(
          access.length === 1 &&
            access[0].is_owner &&
            access[0].owner_id === userId &&
            access[0].event_id,
          "Expected one owned workspace",
        );
        eventId = access[0].event_id;
      }
      if (name === "subscriptions") {
        const rows = await response.json();
        check(
          rows.length === 1 && rows[0].event_id === eventId,
          "Missing subscription for selected workspace",
        );
        const sub = rows[0];
        const expires = Date.parse(
          sub.plan === "premium" ? sub.premium_expires_at : sub.trial_expires_at,
        );
        check(Number.isFinite(expires), "Invalid expiry");
        check(["trial", "premium"].includes(sub.plan), "Unexpected subscription plan");
        status = expires <= Date.now() ? sub.plan + "_expired" : sub.plan;
      }
      if (expenseCount) documentReads.add("expense count");
      else if (name === "list_seating_layouts" && searchParams.has("is_active")) {
        check(searchParams.get("is_active") === "eq.true", "Unexpected layout filter");
        documentReads.add("active seating");
      } else documentReads.add(name);
      await route.fulfill({ response });
    } catch (error) {
      fail(
        started +
          " · " +
          (error instanceof CheckFailed ? error.message : "Failed to verify " + name),
      );
      await route.abort().catch(() => {});
    }
  });
  return {
    get seen() {
      return seen;
    },
    newDocument() {
      // A response from the previous page cannot satisfy this page's checks.
      seen = new Set();
    },
    verify() {
      check(!failure, failure);
    },
    plan() {
      return status;
    },
  };
}

// Empty accounts still exercise all gates without persisting a guest or a check-in.
async function checkGuestAccess(page, plan) {
  const expired = plan.endsWith("_expired");
  const button = (root, name) => root.getByRole("button", { name, exact: true });
  const title = plan === "premium_expired" ? "תקופת ה-Premium הסתיימה" : "תקופת הניסיון הסתיימה";
  if (expired) await page.getByText(title, { exact: true }).waitFor();
  const expectOffer = async () => {
    const name = !expired
      ? 'מצב "מי הגיע" זמין ב-Premium'
      : plan === "premium_expired"
        ? title
        : title + " 💍";
    const offer = page.getByRole("dialog", { name, exact: true });
    await offer.waitFor();
    await offer.getByText(plan === "premium_expired" ? "₪39.90" : "₪99", { exact: true }).waitFor();
    check(
      (await offer.getByRole("link").getAttribute("href")) === "/pricing",
      "Unexpected pricing link",
    );
    await button(offer, "לא עכשיו").click();
    await offer.waitFor({ state: "hidden" });
  };
  stage = "guest form access";
  await button(page, "הוסף אורח").click();
  if (expired) await expectOffer();
  else {
    const heading = page.getByRole("heading", { name: "הוסף אורח", exact: true });
    await heading.waitFor();
    await button(page, "ביטול").click();
    await heading.waitFor({ state: "hidden" });
  }
  stage = "reception access";
  await button(page, "מצב יום החתונה").click();
  if (plan === "premium") {
    await button(page, "חזרה לניהול").click();
    await button(page, "מצב יום החתונה").waitFor();
  } else await expectOffer();
}

async function exercise(browser, api, account, mobile, expectedPlan) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const network = await monitor(context, api, account);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const nav = page.getByRole("navigation", { name: "ניווט באירוע" });
  const menu = async (name, logout = false) => {
    if (mobile) {
      await nav.getByRole("button", { name: "תפריט", exact: true }).tap();
      await page.getByRole("menuitem", { name, exact: true }).tap();
    } else await nav.getByRole(logout ? "button" : "link", { name, exact: true }).click();
  };
  const login = page.getByRole("button", { name: "התחבר", exact: true });
  const readyText = async (text) =>
    page.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor();
  const seatingReady = () =>
    page
      .getByRole("region", { name: "סיכום הושבה", exact: true })
      .getByText("עדיין אין סקיצת אולם פעילה שמורה.", { exact: true })
      .waitFor();
  const requireReads = async (sources) => {
    // The visible empty state can precede independent reads such as budget targets.
    // Observe the current document only. Never retry a failed HTTP request.
    const deadline = Date.now() + 10000;
    for (const source of sources) {
      while (!network.seen.has(source)) {
        network.verify();
        check(Date.now() < deadline, "Missing successful read for " + source);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    network.verify();
  };
  try {
    stage = "login";
    await page.goto(app + "/login");
    await page.locator("input[type=email]").fill(account.email);
    await page.locator("input[type=password]").fill(account.password);
    await login.click();
    for (const [path, label, heading, ready, sources] of screens) {
      stage = path + " navigation";
      if (path !== "dashboard") await menu(label);
      await page.waitForURL(app + "/" + path);
      stage = path + " heading";
      if (heading)
        await page.getByRole("heading", { name: heading, level: 1, exact: true }).waitFor();
      else await page.getByRole("region", { name: "סקירת האירוע", exact: true }).waitFor();
      stage = path + " content";
      await readyText(ready);
      if (path === "dashboard") await seatingReady();
      if (path === "seating") {
        await readyText(/^עדיין אין סקיצה שמורה לאירוע/);
        check(
          (await page.getByText(/יש שינויים שטרם נשמרו/).count()) === 0,
          "Unexpected dirty layout",
        );
        check(
          (await page.getByRole("button", { name: "שמור סקיצה", exact: true }).isDisabled()) ===
            network.plan()?.endsWith("_expired"),
          "Seating access mismatch",
        );
      }
      if (path === "workspace") await readyText("אין חברים משותפים עדיין.");
      if (path === "transport") await readyText("עדיין אין תוכנית שמורה");
      stage = path + " subscription";
      const badge = nav.locator('a[href="/pricing"]');
      await badge.waitFor();
      const plan = network.plan();
      if (expectedPlan) check(plan === expectedPlan, "Wrong fixture plan");
      const expected =
        plan === "premium"
          ? /^Premium · פעיל עד /
          : plan === "trial"
            ? /^ניסיון חינם · \d+ ימים$/
            : /^פג תוקף$/;
      check(plan && expected.test((await badge.innerText()).trim()), "Wrong plan label");
      if (path === "guests") await checkGuestAccess(page, plan);
      if (path === "workspace")
        check(
          (await page.getByRole("button", { name: "צור קישור הזמנה" }).isDisabled()) ===
            plan.endsWith("_expired"),
          "Invitation access mismatch",
        );
      stage = path + " reads";
      await requireReads([
        "token",
        "profiles",
        "user_roles",
        "list_my_workspace_access",
        "subscriptions",
        ...sources,
      ]);
      check(
        await page.evaluate(
          () =>
            document.documentElement.dir === "rtl" &&
            document.documentElement.scrollWidth <= innerWidth,
        ),
        "RTL or width failure",
      );
    }
    stage = "subscription extension";
    await nav.locator('a[href="/pricing"]').click();
    await page.waitForURL(app + "/pricing");
    await page.getByRole("heading", { name: "מסלולי גישה" }).waitFor();
    await nav.locator('a[href="/pricing"]').waitFor();
    const extension = page.getByRole("heading", { name: "הארכת Premium", exact: true });
    if (network.plan().startsWith("premium")) {
      await extension.waitFor();
      await readyText(/^6 חודשים נוספים ב-₪39\.90/);
    } else check((await extension.count()) === 0, "Trial was offered an extension");
    for (const path of ["/admin", "/admin/market-prices"]) {
      stage = "non-admin redirect " + path;
      network.newDocument();
      await page.goto(app + path);
      await page.waitForURL(app + "/dashboard");
      await page.getByRole("region", { name: "סקירת האירוע", exact: true }).waitFor();
      await readyText(screens[0][3]);
      await seatingReady();
      await requireReads(screens[0][4]);
    }
    stage = "logout";
    await menu("התנתק", true);
    await login.waitFor();
    check(network.seen.has("logout"), "Missing Auth logout");
    await page.goto(app + "/guests");
    await login.waitFor();
    check(page.url() === app + "/login", "Protected screen after logout");
    network.verify();
    console.log(
      "PASS",
      live ? "Wedding" : "local",
      network.plan(),
      mobile ? "mobile" : "desktop",
      screens.length,
      "screens, admin redirects, logout",
    );
  } catch (error) {
    network.verify();
    throw error;
  } finally {
    await context.close();
  }
}

async function main() {
  const qaOwner = live ? weddingAccount() : null;
  const local = live ? null : localAuthFixture(false);
  const env = live ? loadEnv("production", process.cwd(), "VITE_SUPABASE_") : null;
  const api = local?.API_URL ?? env.VITE_SUPABASE_URL;
  const key = local?.PUBLISHABLE_KEY ?? env.VITE_SUPABASE_PUBLISHABLE_KEY;
  check(
    api ===
      (live
        ? wedding
        : process.argv.includes("--realtime")
          ? "http://127.0.0.1:45321"
          : "http://127.0.0.1:54321") && key?.startsWith("sb_publishable_"),
    "Unexpected Supabase configuration",
  );
  const outDir = mkdtempSync(join(tmpdir(), "wedding-owner-qa-"));
  let server, browser;
  try {
    stage = "release build";
    await build({
      envFile: false,
      logLevel: "error",
      define: {
        "import.meta.env.VITE_SUPABASE_URL": JSON.stringify(api),
        "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify(key),
      },
      build: { outDir, emptyOutDir: false },
    });
    server = await preview({
      configFile: false,
      envFile: false,
      build: { outDir },
      preview: { host: "127.0.0.1", port: 8099, strictPort: true, open: false },
    });
    browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
    console.log("Owner smoke", browser.browserType().name(), browser.version());
    const account = qaOwner ?? (await local.account());
    const event_id = local ? (await account.rpc("list_my_workspace_access"))[0].event_id : null;
    for (const mobile of [true, false])
      await exercise(browser, api, account, mobile, live ? null : "trial");
    if (local) {
      for (const plan of ["trial_expired", "premium", "premium_expired"]) {
        const premium = plan.startsWith("premium");
        const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString();
        local.checked(
          await local.service
            .from("subscriptions")
            .update({
              plan: premium ? "premium" : "trial",
              trial_started_at: day(-22),
              trial_expires_at: day(-1),
              premium_started_at: premium ? day(-2) : null,
              premium_expires_at: premium ? day(plan === "premium" ? 1 : -1) : null,
            })
            .eq("event_id", event_id)
            .select("event_id")
            .single(),
          "local plan",
        );
        for (const mobile of [true, false]) await exercise(browser, api, account, mobile, plan);
      }
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        await local?.cleanupAccounts();
      } finally {
        await server?.close();
        if (
          dirname(outDir) === resolve(tmpdir()) &&
          basename(outDir).startsWith("wedding-owner-qa-")
        )
          rmSync(outDir, { recursive: true, force: true });
      }
    }
  }
}
main().catch((error) => {
  console.error(
    "FAIL",
    stage,
    error instanceof CheckFailed
      ? error.message
      : "Check failed. Browser and account details suppressed.",
  );
  process.exitCode = 1;
});
