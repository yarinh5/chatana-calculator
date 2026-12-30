// node tests/local-contact-draft-duplicates.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
const shared = "איילה גלעד";
const unique = "ניצן הררי";
const csv = {
  name: "shared.csv",
  mimeType: "text/csv",
  buffer: Buffer.from(
    [
      "שם,טלפון,טלפון 2",
      shared + ",050\u2011001\u20115123,",
      "גלעד משפחה,0500015125,+972500015123",
      unique + ",\u2066+972500015124\u2069,",
      "איש קשר קיים,0500015126,+972500015127",
    ].join("\r\n"),
  ),
};
let stage = "isolated local account";

async function exercise(browser, mobile) {
  const user = await account();
  const [{ event_id }] = await user.rpc("list_my_workspace_access");
  await user.rpc("create_workspace_guest", {
    _event_id: event_id,
    _full_name: "משפחת שקד",
    _phone: "050\u05be001\u05be5127",
    _group_category: "חברים מהצבא",
  });
  stage = "direct batch duplicate against a previously entered formatted number";
  const [duplicate] = await user.rpc("import_workspace_contacts", {
    _event_id: event_id,
    _contacts: [
      {
        _event_id: event_id,
        _request_id: randomUUID(),
        _full_name: "כפילות לבדיקה",
        _phone: "+972500015127",
        _group_size: 1,
        _first_name: "בדיקה",
        _group_category: null,
      },
    ],
  });
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.imported_guest_id, null);
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    let blockedWrites = 0;
    await context.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin !== app && origin !== API_URL) return route.abort();
      if (origin === API_URL && request.method() !== "OPTIONS") {
        const rest = pathname.startsWith("/rest/v1/");
        const rpc = pathname.startsWith("/rest/v1/rpc/");
        const readOnly = rpc
          ? /^(get|list|has|can|is)_/.test(pathname.split("/").at(-1))
          : ["GET", "HEAD"].includes(request.method());
        if (
          (rest && (!readOnly || pathname.includes("campaign"))) ||
          pathname.startsWith("/functions/v1/")
        ) {
          blockedWrites++;
          return route.abort();
        }
      }
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|45321)\/)/, (ws) =>
      ws.close(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const button = (root, name) => root.getByRole("button", { name, exact: true });
    stage = "local sign-in";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(user.email);
    await page.locator('input[type="password"]').fill(user.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/guests");
    const open = button(page, "ייבוא אנשי קשר מהטלפון");
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    const tab = (name) => dialog.getByRole("tab", { name, exact: true });
    const decision = (name) => dialog.getByLabel("החלטה עבור " + name, { exact: true });
    const checkBatch = async (restored) => {
      await dialog.getByText(/המספר הזה הופיע אצל כמה אנשי קשר/).waitFor();
      await tab("סקירה ושמירה").click();
      await dialog.getByRole("button", { name: /^סימון להזמנה / }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const match = dialog.getByText("המספר משויך לקבוצה משפחת שקד · חברים מהצבא");
      if (!restored) {
        await match.waitFor();
        await dialog.getByText("+972500015127", { exact: true }).waitFor();
        assert.equal(await dialog.getByText("+972500015123", { exact: true }).count(), 2);
        assert.doesNotMatch(await dialog.innerText(), /50001512[56]/);
        assert.equal(await decision("איש קשר קיים").count(), 0);
      } else {
        assert.equal(await match.count(), 0);
        assert.doesNotMatch(await dialog.innerText(), /גלעד משפחה|איש קשר קיים/);
      }
      await dialog.getByText("מספר משותף · נדרשת בחירה ידנית").waitFor();
      const batch = button(dialog, "סימון להזמנה (1)");
      assert.equal(await batch.count(), 1);
      await batch.click();
      assert.equal(await decision(unique).inputValue(), "invite");
      assert.equal(await decision(shared).inputValue(), "");
      await button(dialog, "ביטול סימון מרוכז").click();
      assert.equal(await decision(unique).inputValue(), "");
    };
    stage = "initial batch selection";
    await open.click();
    await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles(csv);
    await checkBatch(false);

    stage = "save and reload device draft";
    await tab("ייבוא").click();
    await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
    await dialog.getByText("הטיוטה שמורה במכשיר", { exact: true }).waitFor();
    await button(dialog, "סגור ושמור טיוטה במכשיר").click();
    await dialog.waitFor({ state: "hidden" });
    await page.reload();
    await open.click();
    await button(dialog, "המשך טיוטה שמורה במכשיר").click();

    stage = "restored batch selection";
    await checkBatch(true);
    stage = "individual choice for the shared phone";
    await decision(shared).selectOption("invite");
    assert.equal(await decision(shared).inputValue(), "invite");
    assert.equal(await decision(unique).inputValue(), "");
    await button(dialog, "סגור ושמור טיוטה במכשיר").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(blockedWrites, 0);
    assert.equal((await user.rpc("list_workspace_guests", { _event_id: event_id })).length, 1);
    console.log(
      "PASS shared contact excluded before and after draft restore, manual selection only",
      mobile ? "mobile" : "desktop",
    );
  } finally {
    await context.close();
  }
}

const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
try {
  for (const mobile of [false, true]) {
    try {
      stage = "isolated local account";
      await exercise(browser, mobile);
    } catch (error) {
      throw Error("Contact draft QA failed at " + stage + (mobile ? " (mobile)" : " (desktop)"), {
        cause: error,
      });
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
