// node tests/local-contact-touch.mjs <isolated QA directory> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const useWebkit = process.argv.includes("--webkit");
const browser = await (useWebkit ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage = "create local owner";

try {
  const owner = await account();
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "no-preference",
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket("**/*", (ws) => ws.close());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  stage = "login";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button(page, "התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/guests");

  let importRequests = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().startsWith(API_URL + "/rest/v1/rpc/import_workspace_contacts")
    )
      importRequests++;
  });
  stage = "select phone export with motion enabled";
  const open = async () => {
    await button(page, "ייבוא אנשי קשר מהטלפון").tap();
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles({
      name: "selected.vcf",
      mimeType: "text/vcard",
      buffer: Buffer.from(
        ["נועה", "אור", "עדי"]
          .map((n, i) =>
            ["BEGIN:VCARD", "VERSION:3.0", "FN:" + n, "TEL:050120003" + i, "END:VCARD", ""].join(
              "\r\n",
            ),
          )
          .join(""),
      ),
    });
    await dialog.locator('[data-card-index="0"]').waitFor();
    return dialog;
  };
  const dialog = await open();
  const card = dialog.locator("[data-card-index]").first();
  const progress = dialog.getByRole("progressbar");
  const decisionCount = async () => Number(await progress.getAttribute("aria-valuenow"));

  const tab = (name) => dialog.getByRole("tab", { name, exact: true });
  const decision = (name) => dialog.getByLabel("החלטה עבור " + name);
  const undo = button(dialog, "בטל בחירה אחרונה");
  const center = async (element) => {
    const box = await element.boundingBox();
    assert.ok(box);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const ready = async (index) => {
    const title = dialog.locator('[data-card-index="' + index + '"] h3');
    await title.waitFor();
    // Wait until the spring has settled before sending physical input coordinates.
    await title.click({ trial: true });
    return center(title);
  };
  if (!useWebkit) {
    const cd = await context.newCDPSession(page);
    const touch = async (type, ...points) => {
      await cd.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: points.map(({ x, y }, i) => ({ id: i + 1, x, y })),
      });
      await page.evaluate(() => new Promise(requestAnimationFrame));
    };
    const point = (start, x, y = 0) => ({ x: start.x + x, y: start.y + y });
    const swipe = async (start, dx, dy = 0, cancel = false) => {
      await touch("touchStart", start);
      await touch("touchMove", point(start, dx / 2, dy / 2));
      await touch("touchMove", point(start, dx, dy));
      await touch(cancel ? "touchCancel" : "touchEnd");
    };
    const origin = async (index) => ({ x: 195, y: (await ready(index)).y });
    stage = "two fingers must not invite or decline";
    const first = await origin(0);
    await touch("touchStart", point(first, -25), point(first, 25));
    await touch("touchMove", point(first, -110), point(first, 110));
    await touch("touchEnd");
    assert.equal(await decisionCount(), 0);
    assert.ok(await undo.isDisabled());
    stage = "second touch on a field cancels the first drag";
    const side = await center(card.getByRole("combobox", { name: "צד באירוע", exact: true }));
    await touch("touchStart", first, side);
    await touch("touchMove", point(first, -100), side);
    await touch("touchEnd");
    assert.equal(await decisionCount(), 0);
    stage = "losing pointer capture cancels the drag";
    await card.evaluate((el) => {
      el.addEventListener(
        "gotpointercapture",
        (event) => el.releasePointerCapture(event.pointerId),
        { once: true },
      );
    });
    await swipe(first, 105);
    assert.equal(await decisionCount(), 0);
    stage = "canceled swipe and vertical scroll";
    await swipe(first, 105, 0, true);
    assert.equal(await decisionCount(), 0);
    await swipe(first, 0, -95);
    assert.equal(await decisionCount(), 0);
    assert.ok(await undo.isDisabled());
    stage = "single-finger swipe, right then left";
    await swipe(await origin(0), 105);
    await swipe(await origin(1), -105);
    await ready(2);
    assert.equal(await decisionCount(), 2);
    await tab("סקירה ושמירה").tap();
    assert.equal(await decision("נועה").inputValue(), "invite");
    assert.equal(await decision("אור").inputValue(), "decline");
    assert.equal(await decision("עדי").inputValue(), "");
    await undo.tap();
    await undo.tap();
    assert.ok(await undo.isDisabled());
    await tab("בוחרים את המוזמנים").tap();
    console.log(
      "PASS Chromium touch input, two fingers, field, capture loss, cancellation, vertical gesture, horizontal swipes and undo",
    );
  }
  stage = "quick opposite tap while the first card exits";
  await ready(0);
  const yes = await center(button(card, "להזמין"));
  const no = await center(button(card, "לא להזמין"));
  await page.touchscreen.tap(yes.x, yes.y);
  await page.touchscreen.tap(no.x, no.y);
  await ready(1);
  assert.equal(await decisionCount(), 1);
  await tab("סקירה ושמירה").tap();
  assert.equal(await decision("נועה").inputValue(), "invite");
  assert.equal(await decision("אור").inputValue(), "");
  await undo.tap();
  assert.equal(await decision("נועה").inputValue(), "");
  assert.ok(await undo.isDisabled());
  stage = "explicit changes in review remain available";
  await decision("נועה").selectOption("decline");
  assert.equal(await decision("נועה").inputValue(), "decline");
  stage = "reset the decision from the review list, then undo the reset";
  await decision("נועה").selectOption("");
  assert.equal(await decision("נועה").inputValue(), "");
  await undo.tap();
  assert.equal(await decision("נועה").inputValue(), "decline");
  await undo.tap();
  assert.ok(await undo.isDisabled());
  assert.equal(importRequests, 0);
  stage = "resume a saved draft with two pending decisions and one invitation";
  await decision("נועה").selectOption("invite");
  await decision("אור").selectOption("maybe");
  await decision("עדי").selectOption("skip");
  await tab("ייבוא").tap();
  await button(dialog, "שמור את הטיוטה במכשיר הזה").tap();
  await dialog.getByText("הטיוטה שמורה במכשיר", { exact: true }).waitFor();
  await button(dialog, "סגור ושמור טיוטה במכשיר").tap();
  await dialog.waitFor({ state: "hidden" });
  await button(page, "ייבוא אנשי קשר מהטלפון").tap();
  await button(dialog, "המשך טיוטה שמורה במכשיר").tap();
  const revisit = dialog.getByRole("button", { name: /חזרה לכרטיסים הממתינים/ });
  await revisit.tap();
  await ready(1);
  assert.equal(await decisionCount(), 0);
  assert.equal(await progress.getAttribute("aria-valuemax"), "2");
  stage = "leaving another pass cannot turn maybe or skipped into a bulk invitation";
  await tab("סקירה ושמירה").tap();
  assert.equal(await decision("אור").inputValue(), "maybe");
  assert.equal(await decision("עדי").inputValue(), "skip");
  assert.ok(await button(dialog, "שמור את המוזמן שנבחר").isEnabled());
  assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
  await tab("בוחרים את המוזמנים").tap();
  await revisit.tap();
  await ready(1);
  stage = "repeat maybe, undo, invite, then undo and restore the original decision";
  await button(card, "אולי").tap();
  await ready(2);
  assert.equal(await decisionCount(), 1);
  await undo.tap();
  await ready(1);
  assert.equal(await decisionCount(), 0);
  await button(card, "להזמין").tap();
  await ready(2);
  await undo.tap();
  await ready(1);
  await tab("סקירה ושמירה").tap();
  assert.equal(await decision("אור").inputValue(), "maybe");
  assert.equal(await decision("עדי").inputValue(), "skip");
  await revisit.tap();
  await ready(1);
  stage = "final decisions, undo the last deferred card via keyboard";
  const deck = (name) => dialog.getByRole("group", { name: new RegExp("^" + name + ",") });
  await deck("אור").press("ArrowRight");
  await ready(2);
  await deck("עדי").press("ArrowLeft");
  await card.waitFor({ state: "hidden" });
  await undo.tap();
  await ready(2);
  await deck("עדי").press("ArrowLeft");
  await card.waitFor({ state: "hidden" });
  assert.equal(await revisit.count(), 0);
  await tab("סקירה ושמירה").tap();
  assert.equal(await decision("נועה").inputValue(), "invite");
  assert.equal(await decision("אור").inputValue(), "invite");
  assert.equal(await decision("עדי").inputValue(), "decline");
  assert.equal(importRequests, 0);
  stage = "confirm the two selected names before personalizing the message";
  await button(dialog, "בדיקת שמות לפנייה").tap();
  const names = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  for (const name of ["נועה", "אור"]) {
    assert.equal(await names.getByLabel("שם לפנייה עבור " + name).inputValue(), name);
  }
  assert.equal(await names.getByLabel("שם לפנייה עבור עדי").count(), 0);
  await button(names, "החילו על הטיוטה").tap();
  await names.waitFor({ state: "hidden" });
  assert.equal(importRequests, 0);
  stage = "only explicitly saved invitees enter the campaign preview";
  await button(dialog, "שמור 2 מוזמנים שנבחרו").tap();
  await button(dialog, "הכנת הודעה לקבוצות שנשמרו").tap();
  const preview = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  await preview.waitFor();
  assert.equal(importRequests, 1);
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const groups = await owner.rpc("list_workspace_guests", { _event_id: event_id });
  assert.deepEqual(groups.map((g) => g.full_name).sort(), ["אור", "נועה"]);
  const recipients = await preview
    .locator("option")
    .evaluateAll((options) => options.map((o) => o.value));
  assert.deepEqual(recipients.sort(), groups.map((g) => g.id).sort());
  for (const group of groups) {
    await preview.selectOption(group.id);
    await dialog
      .locator("pre")
      .filter({ hasText: "היי " + group.full_name + "," })
      .waitFor();
  }
  assert.deepEqual(
    await owner.rpc("get_workspace_rsvp_campaign_draft", { _event_id: event_id }),
    [],
  );
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await context.close();
  console.log(
    "PASS",
    useWebkit ? "WebKit" : "Chromium",
    "rapid taps, reset and undo, resumed deferred choices, two saved invitations, no implicit import",
  );
} catch (error) {
  throw Error(
    "Contact touch test failed at " +
      stage +
      " (" +
      error.name +
      " " +
      (error.stack?.match(/local-contact-touch\.mjs:\d+/)?.[0] ?? "") +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
