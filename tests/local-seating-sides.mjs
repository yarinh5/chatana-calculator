// Run against the isolated --realtime stack with local-browser-qa.mjs on loopback.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { localAuthFixture } from "./local-auth-fixture.mjs";
const { app, API_URL, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
try {
  const owner = await account();
  const [event] = await owner.rpc("list_my_workspace_access");
  const args = { _event_id: event.event_id };
  const [guest] = await owner.rpc("create_workspace_guest", {
    ...args,
    _full_name: "דנה",
    _group_size: 1,
  });
  const table = {
    id: randomUUID(),
    number: 7,
    name: "",
    shape: "rectangle",
    capacity: 8,
    x: 500,
    y: 300,
    rotation: 90,
    locked: false,
  };
  const place = {
    id: randomUUID(),
    tableId: table.id,
    guestId: guest.id,
    memberId: null,
    seatNumber: 8,
    count: 1,
  };
  await owner.rpc("save_seating_layout", {
    ...args,
    _layout_id: randomUUID(),
    _name: "חלוקה",
    _activate: true,
    _expected_version: null,
    _plan: { tables: [table], objects: [], assignments: [place] },
  });
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 880 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  const button = (name, root = page) => root.getByRole("button", { name, exact: true });
  const edit = button("עריכת חלוקה וקיבולת");
  const add = button("חלוקת מושבים לפי צלע");
  const dialog = page.getByRole("dialog", { name: "חלוקת מושבים · שולחן 7" });
  const apply = button("החלת החלוקה בסקיצה", dialog);
  const field = (name) => dialog.getByLabel(name, { exact: true });
  const select = async () => {
    const tableButton = page.getByRole("button", { name: /^שולחן 7, 1 מתוך 8 מקומות/ });
    if (mobile) {
      await tableButton.tap();
      // The touch that opens the sheet must not also click a control inside it.
      await page.locator("aside[role=dialog]").waitFor();
      assert.ok(!(await dialog.isVisible()));
    } else await tableButton.click();
    await page.getByRole("img", { name: "מפת 8 מושבים סביב שולחן מלבני" }).waitFor();
  };
  const close = async () => {
    if (mobile) await button("סגור", page.locator("aside")).click();
  };
  const save = async (version, sides) => {
    const response = page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().endsWith("/rpc/save_seating_layout"),
    );
    await button("שמור סקיצה").click();
    assert.equal((await response).ok(), true);
    await page.getByRole("region", { name: "חלופות סקיצה" }).locator("input:enabled").waitFor();
    assert.ok(await button("שמור סקיצה").isDisabled());
    const [row] = await owner.rpc("list_seating_layouts", args);
    assert.equal(row.version, version);
    assert.deepEqual(row.plan.tables[0].seatsBySide, sides);
    assert.deepEqual(row.plan.assignments, [place]);
  };
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/seating");
  await select();
  await add.click();
  await field("למטה").fill("3");
  assert.ok(await apply.isDisabled());
  await field("משמאל").fill("-1");
  assert.ok(await apply.isDisabled());
  await field("משמאל").fill("1");
  await dialog.getByText("כל 8 המקומות חולקו").waitFor();
  assert.ok(
    await dialog.evaluate(
      (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth,
    ),
  );
  await page.screenshot({
    path: resolve(process.argv[2], mobile ? "sides-mobile.png" : "sides-desktop.png"),
  });
  await apply.click();
  await edit.waitFor();
  const map = page.getByRole("img", { name: "מפת 8 מושבים סביב שולחן מלבני" });
  const seat = map
    .locator("g")
    .filter({ has: page.locator("title", { hasText: "מושב 8: דנה" }) })
    .last();
  assert.match(await seat.getAttribute("transform"), /translate\(-105 0\)/);
  assert.equal(await map.locator("g").first().getAttribute("transform"), "rotate(90)");
  await close();
  await button("בטל פעולה").click();
  await select();
  await add.waitFor();
  await close();
  await button("בצע שוב").click();
  await select();
  await edit.waitFor();
  await close();
  await save(2, { top: 4, right: 0, bottom: 3, left: 1 });
  await page.reload();
  await select();
  await edit.waitFor();
  await button("נעל").click();
  assert.ok(await edit.isDisabled());
  await button("פתח").click();
  await edit.click();
  assert.equal(await field("משמאל").inputValue(), "1");
  await field("קיבולת השולחן").fill("7");
  await field("משמאל").fill("0");
  await dialog.getByText(/יש שיבוצים מחוץ לקיבולת/).waitFor();
  await page.keyboard.press("Escape");
  await edit.click();
  assert.equal(await field("משמאל").inputValue(), "1");
  await button("חזרה לחלוקה אוטומטית עם 8 מקומות", dialog).click();
  await add.waitFor();
  await close();
  await save(3, undefined);
  assert.deepEqual(errors, []);
  console.log(
    "PASS",
    mobile ? "WebKit 390x844" : "Chromium desktop",
    "custom sides, rotation, validation, undo/redo, lock, save, restore, cancel, reset, retained seat 8",
  );
} finally {
  await browser.close();
  await cleanupAccounts();
}
