// Run tests/local-browser-qa.mjs against the isolated QA stack first.
// node tests/local-guest-print.mjs <qa-directory> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, service, checked, chromium, webkit, cleanupAccounts } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
const button = (page, name) => page.getByRole("button", { name, exact: true });
let stage = "local fixture";

async function login(user, sharedId) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket("**/*", (ws) => ws.close());
  const page = await context.newPage();
  page.setDefaultTimeout(22000);
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(user.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  if (sharedId) {
    await page.getByLabel("בחירת Workspace").selectOption(sharedId);
    await page.waitForFunction(
      ([key, id]) => localStorage.getItem(key) === id,
      ["wb-active-workspace:" + user.id, sharedId],
    );
  }
  return page;
}

async function checkRate(page, count, label) {
  stage = "dashboard and RSVP response rate " + count;
  await page.goto(app + "/dashboard");
  await page.getByText(count + " מתוך 1003 קבוצות השיבו", { exact: true }).waitFor();
  await page.getByText(label, { exact: true }).first().waitFor();
  await page
    .getByLabel("התפלגות אישורי הגעה")
    .getByText(label + " מקבוצות ההזמנה השיבו", { exact: true })
    .waitFor();
  await page.goto(app + "/rsvp");
  const summary = page.getByLabel("סיכום אישורי הגעה");
  await summary.getByText(count + "/1003 קבוצות", { exact: true }).waitFor();
  await summary.getByText(label, { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log("PASS response", count, "of 1003", label);
}

async function checkPrint(page, owner) {
  stage = owner ? "owner print" : "guest manager print";
  await page.goto(app + "/guests");
  const print = button(page, "PDF / הדפסה");
  const visible = page.getByText(/מוצגות 50 מתוך 1003/);
  await visible.waitFor();
  await print.waitFor();
  await page.getByText("פחות מ־1% מהמוזמנים", { exact: true }).waitFor();
  // Use the browser print lifecycle without opening a system dialog.
  await page.evaluate(() => {
    window.print = () => window.dispatchEvent(new Event("beforeprint"));
  });
  await print.click();
  await page.emulateMedia({ media: "print" });
  const report = await page.locator("body").innerText();
  const printed = report.match(/QA\d{4}/g) ?? [];
  console.log("printed group count", printed.length, "distinct", new Set(printed).size);
  assert.equal(printed.length, 1003);
  assert.equal(new Set(printed).size, 1003);
  assert.ok(printed.includes("QA1003"));
  assert.doesNotMatch(report, /private-note|פרטי קבוצה|הצגת קבוצות נוספות|ייבוא רשימה/);
  assert.match(report, /0501234567/);
  assert.match(report, /מוזמנים 2006/);
  const arrival = page.locator(".guest-print-sheet tbody tr").filter({ hasText: "QA0001" });
  assert.equal(await arrival.locator("td").nth(4).innerText(), "1");
  if (owner) assert.match(report, /345\.67/);
  else assert.doesNotMatch(report, /מתנה|345\.67/);
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  // Forcing screen media also overrides Chromium's real PDF renderer.
  await page.emulateMedia({ media: null });
  await visible.waitFor();
  if (owner && !mobile) {
    stage = "native PDF via Chromium";
    await page.evaluate(() => {
      window.printedRows = 0;
      matchMedia("print").addEventListener("change", (event) => {
        if (event.matches)
          window.printedRows = document.querySelectorAll(".guest-print-sheet tbody tr").length;
      });
    });
    const pdf = await page.pdf({
      path: resolve(process.argv[2], "guest-list.pdf"),
      format: "A4",
      preferCSSPageSize: true,
    });
    assert.ok(pdf.byteLength > 10000);
    assert.equal(await page.evaluate(() => window.printedRows), 1003);
    await page.locator(".guest-print-sheet").waitFor({ state: "detached" });
  }
  stage = "filtered print";
  const search = page.getByPlaceholder("חיפוש לפי שם, טלפון או פרטי קבוצה...");
  await search.fill("QA1003");
  await page
    .getByText(/QA1003/)
    .filter({ visible: true })
    .first()
    .waitFor();
  await print.click();
  await page.emulateMedia({ media: "print" });
  const filtered = await page.locator("body").innerText();
  assert.deepEqual(filtered.match(/QA\d{4}/g), ["QA1003"]);
  assert.match(filtered, /מוזמנים 2\b/);
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  await page.emulateMedia({ media: null });
  assert.equal(await search.inputValue(), "QA1003");
  await search.fill("nobody-in-this-list");
  await page.getByText("אין אורחים להצגה").waitFor();
  assert.ok(await print.isDisabled());
  await page.context().close();
}

try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const groups = Array.from({ length: 1003 }, (_, i) => ({
    id: randomUUID(),
    event_id,
    group_size: 2,
    full_name: "משפחת קדם QA" + String(i + 1).padStart(4, "0"),
    notes: "private-note",
    phone: i === 0 ? "0501234567" : null,
  }));
  checked(await owner.client.from("guests").insert(groups), "create groups");
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", event_id)
      .select("event_id")
      .single(),
    "local Premium",
  );
  await owner.rpc("update_workspace_guest_attendance", {
    _guest_id: groups[0].id,
    _arrived: true,
    _arrived_count: 1,
  });
  await owner.rpc("update_workspace_guest_gift", {
    _guest_id: groups[0].id,
    _gift_amount: 345.67,
    _payment_method: "מזומן",
  });
  await owner.rpc("set_guest_rsvp_state", {
    _guest_id: groups[0].id,
    _status: "partially_confirmed",
    _confirmed_count: 1,
  });
  const page = await login(owner);
  await checkRate(page, 1, "פחות מ־1%");
  checked(
    await service.from("guest_rsvps").insert(
      groups.slice(1, -1).map(({ id }) => ({
        guest_id: id,
        status: "confirmed",
        confirmed_count: 2,
        responded_at: new Date().toISOString(),
      })),
    ),
    "add replies",
  );
  await checkRate(page, 1002, "מעל 99%");
  await checkPrint(page, true);
  const partner = await account();
  const [{ token }] = await owner.rpc("create_event_invitation", {
    _event_id: event_id,
    _email: partner.email,
    _role: "guest_manager",
  });
  await partner.rpc("accept_event_invitation", { _token: token });
  await checkPrint(await login(partner, event_id), false);
  console.log(
    "PASS",
    mobile ? "WebKit mobile" : "Chromium desktop",
    "guest print, filtered selection, gift masking",
  );
} catch (error) {
  throw new Error("Guest report QA failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
