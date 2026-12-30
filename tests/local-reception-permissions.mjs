// node tests/local-reception-permissions.mjs <wedding-os-qa directory> [Playwright package root]
// UI regression only. Mask successful local RPC responses to simulate permission refresh ordering.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, checked, service, chromium, cleanupAccounts } =
  localAuthFixture(false);
const family = "משפחת ברק";
const rpc = API_URL + "/rest/v1/rpc/";
let stage = "isolated local fixture";

async function exercise(browser) {
  const user = await account();
  const [{ event_id }] = await user.rpc("list_my_workspace_access");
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
    "activate local Premium",
  );
  const [{ id }] = await user.rpc("create_workspace_guest", {
    _event_id: event_id,
    _full_name: family,
    _group_size: 3,
  });
  await user.rpc("set_guest_rsvp_state", { _guest_id: id, _status: "confirmed" });
  await user.rpc("update_workspace_guest_attendance", {
    _guest_id: id,
    _arrived: true,
    _arrived_count: 1,
  });

  const context = await browser.newContext({ serviceWorkers: "block", reducedMotion: "reduce" });
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const rsvpLink = page.getByRole("link", { name: "אישורי הגעה", exact: true });
  const region = page.getByRole("region", { name: "מעקב לפי אישורי הגעה", exact: true });
  const confirmed = page.getByText("אישרו · 3 מתוך 3", { exact: true });
  const filter = button("אישרו וטרם הגיעו");
  const arrive = button("סמן את כל קבוצת " + family + " כהגיעה");
  const management = [
    button("מצב יום החתונה"),
    page.getByText("הגיעו בפועל", { exact: true }),
    button("הגיעו"),
    button("לא הגיעו"),
    button("טרם סומנו"),
    button("סמן הגיע"),
    button("סמן לא הגיע"),
    page.getByRole("columnheader", { name: "הגעה וכמות" }),
  ];
  stage = "sign-in and visible attendance controls";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(user.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/guests");
  for (const control of management) await control.waitFor();
  await button("מצב יום החתונה").click();
  await rsvpLink.waitFor();
  await confirmed.waitFor();
  await region.waitFor();
  await filter.click();
  await arrive.waitFor();

  stage = "RSVP visibility revoked with attendance still available";
  const access = rpc + "list_my_workspace_access*";
  const refocus = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.route(access, async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const rows = await response.json();
    const caps = rows[0].effective_capabilities;
    assert.ok(response.ok() && rows[0].event_id === event_id && caps.includes("rsvp_view"));
    rows[0].effective_capabilities = caps.filter((c) => c !== "rsvp_view" && c !== "rsvp_edit");
    await route.fulfill({ response, json: rows });
  });
  await refocus();
  await rsvpLink.waitFor({ state: "hidden" });
  await arrive.waitFor();
  await page.getByText(/1 מתוך 3 הגיעו/).waitFor();
  for (const control of [region, filter, confirmed]) assert.equal(await control.count(), 0);
  await page.unroute(access);
  await refocus();
  await rsvpLink.waitFor();
  await confirmed.waitFor();
  await region.waitFor();

  stage = "masked attendance on manual refresh with workspace permissions unchanged";
  let masked = false;
  await page.route(rpc + "list_workspace_guests*", async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    const rows = await response.json();
    const guest = rows.find((row) => row.id === id);
    assert.ok(response.ok() && guest?.can_view_attendance && guest.arrived_count === 1);
    Object.assign(guest, { can_view_attendance: false, arrived: null, arrived_count: null });
    masked = true;
    await route.fulfill({ response, json: rows });
  });
  await button("רענון רשימת המוזמנים").click();
  await page.getByRole("cell", { name: family, exact: true }).waitFor();
  assert.ok(masked && (await rsvpLink.isVisible()));
  for (const control of [...management, button("חזרה לניהול"), arrive, region, filter, confirmed]) {
    assert.equal(await control.count(), 0, String(control));
  }
  stage = "print shortcut after the attendance column is masked";
  await button("PDF / הדפסה").waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("beforeprint")));
  await page.emulateMedia({ media: "print" });
  const rows = page.locator(".guest-print-sheet");
  await rows.getByText(family, { exact: true }).waitFor();
  assert.equal(await rows.getByRole("columnheader", { name: "הגיעו" }).count(), 0);
  assert.equal(await rows.locator("tbody td").count(), 5);
  await page.evaluate(() => window.dispatchEvent(new Event("afterprint")));
  console.log("PASS local reception UI with masked RSVP and attendance, including print");
}

const browser = await chromium.launch();
try {
  await exercise(browser);
} catch {
  throw Error("Reception permission QA failed at " + stage);
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
