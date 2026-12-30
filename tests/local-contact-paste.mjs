// Start tests/local-browser-qa.mjs on wedding-os-qa-auth first.
// node tests/local-contact-paste.mjs <QA directory> [Playwright package root] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(true);
const engine = process.argv.includes("--webkit") ? webkit : chromium;
const selected = "רוני שהם";
const declined = "שירה לביא";
const duplicate = "משפחת שהם";
const privateText = "פרטים חסויים ללא מספר";
const firstLine = selected + " 0500015841";
const invalid = firstLine + "\n" + privateText;
const corrected = [firstLine, declined + ",0520015842", duplicate + "\t+972500015841"].join("\n");
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage;

async function exercise(browser, mobile) {
  stage = "local setup";
  const user = await account();
  const [{ event_id }] = await user.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const guests = () => user.rpc("list_workspace_guests", scope);
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    const imports = [];
    // Loopback is normally trusted, unlike the phone's HTTP Wi-Fi link.
    if (mobile)
      await context.addInitScript(() => {
        Object.defineProperty(window, "isSecureContext", { value: false });
      });
    let blocked = 0;
    let saving = false;
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
    await context.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      const read = ["GET", "HEAD"].includes(request.method());
      if (origin === app && read) return route.continue();
      if (origin === API_URL) {
        if (request.method() === "OPTIONS" || pathname.startsWith("/auth/"))
          return route.continue();
        if (pathname.startsWith("/rest/v1/rpc/")) {
          if (/^(get|list|has|can|is)_/.test(pathname.split("/").at(-1))) return route.continue();
          if (
            saving &&
            !imports.length &&
            request.method() === "POST" &&
            pathname === "/rest/v1/rpc/import_workspace_contacts"
          ) {
            imports.push(request.postDataJSON());
            return route.continue();
          }
        } else if (read && pathname.startsWith("/rest/v1/")) return route.continue();
      }
      // No other writes, AI calls, messaging or remote connections.
      if (!read || !["stylesheet", "font"].includes(request.resourceType())) blocked++;
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const activate = (locator) => (mobile ? locator.tap() : locator.click());
    stage = "guest list login";
    await page.goto(app + "/guests");
    await page.locator('input[type="email"]').fill(user.email);
    await page.locator('input[type="password"]').fill(user.password);
    await activate(button(page, "התחבר"));
    await page.waitForURL(app + "/guests");
    await activate(button(page, "ייבוא אנשי קשר מהטלפון"));
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    const tab = (name) => dialog.getByRole("tab", { name, exact: true });
    const checkLayout = async () => {
      assert.ok(
        await dialog.evaluate(
          (el) =>
            getComputedStyle(el).direction === "rtl" &&
            document.documentElement.scrollWidth <= innerWidth &&
            el.scrollWidth <= el.clientWidth,
        ),
      );
    };
    if (mobile) {
      stage = "folded Hebrew name through the phone file fallback";
      await dialog.getByText(/הקישור הזה נפתח ב־HTTP/).waitFor();
      assert.equal(await button(dialog, "בחרו אנשי קשר מהמכשיר").count(), 0);
      const given = Buffer.from("איילת");
      await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles({
        name: "phone.vcf",
        mimeType: "text/vcard",
        buffer: Buffer.concat([
          Buffer.from("BEGIN:VCARD\r\nVERSION:4.0\r\nFN:משפחת לוי\r\nN:לוי;"),
          given.subarray(0, 1),
          Buffer.from("\r\n "),
          given.subarray(1),
          Buffer.from(";;;\r\nTEL:0500015866\r\nEND:VCARD"),
        ]),
      });
      await dialog.getByRole("heading", { name: "משפחת לוי", exact: true }).waitFor();
      await activate(button(dialog, "להזמין"));
      await activate(tab("סקירה ושמירה"));
      await activate(button(dialog, "בדיקת שמות לפנייה"));
      const names = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
      assert.equal(await names.getByLabel("שם לפנייה עבור משפחת לוי").inputValue(), "איילת");
      await activate(button(names, "ביטול"));
      await names.waitFor({ state: "hidden" });
      page.once("dialog", (prompt) => prompt.accept());
      await activate(button(dialog, "סגור וזרוק בחירות שלא נשמרו"));
      await dialog.waitFor({ state: "hidden" });
      assert.equal((await guests()).length, 0);
      await activate(button(page, "ייבוא אנשי קשר מהטלפון"));
    }
    stage = "multiline correction";
    await activate(dialog.locator("summary").filter({ hasText: "הדבקת רשימת אנשי קשר" }));
    const field = dialog.getByLabel("רשימת שמות וטלפונים", { exact: true });
    const append = button(dialog, "הוספת הרשימה לבדיקה");
    await field.fill(invalid);
    await activate(append);
    const error = dialog.getByRole("alert").filter({ hasText: /שורה 2/ });
    await error.waitFor();
    assert.ok(!(await error.innerText()).includes(privateText));
    assert.equal(await field.inputValue(), invalid);
    assert.ok(
      await field.evaluate(
        (input) =>
          input.value.slice(input.selectionStart, input.selectionEnd) ===
          input.value.split("\n")[1],
      ),
    );
    assert.ok(await tab("בוחרים את המוזמנים").isDisabled());
    await checkLayout();

    stage = "cancel closing an unapplied list";
    const cancel = page.waitForEvent("dialog").then(async (prompt) => {
      await prompt.dismiss();
      assert.equal(prompt.type(), "confirm");
      assert.ok(!prompt.message().includes(privateText));
    });
    await Promise.all([cancel, activate(button(dialog, "סגור וזרוק בחירות שלא נשמרו"))]);
    assert.equal(await field.inputValue(), invalid);

    stage = "a second number in the name cannot select another recipient";
    await field.fill(firstLine + ", 0520015842");
    await activate(append);
    await dialog
      .getByRole("alert")
      .filter({ hasText: /שורה 1/ })
      .waitFor();
    assert.ok(await tab("בוחרים את המוזמנים").isDisabled());
    await field.fill("");
    assert.ok(await field.isVisible());

    stage = "three rows and two eligible cards";
    await field.fill(corrected);
    await activate(append);
    await dialog.getByRole("tab", { name: "בוחרים את המוזמנים", selected: true }).waitFor();
    await dialog.getByRole("heading", { name: selected, exact: true }).waitFor();
    const progress = dialog.getByRole("progressbar", { name: "התקדמות בבחירת אנשי קשר" });
    assert.equal(await progress.getAttribute("aria-valuemax"), "2");
    await checkLayout();
    await activate(button(dialog, "להזמין"));
    await dialog.getByRole("heading", { name: declined, exact: true }).waitFor();
    await activate(button(dialog, "לא להזמין"));
    await activate(tab("סקירה ושמירה"));
    stage = "duplicate excluded before save";
    await dialog.getByText("3 בייבוא", { exact: true }).waitFor();
    await dialog.getByText("מספר כפול בייבוא", { exact: true }).waitFor();
    const decision = (name) => dialog.getByLabel("החלטה עבור " + name, { exact: true });
    assert.equal(await decision(selected).inputValue(), "invite");
    assert.equal(await decision(declined).inputValue(), "decline");
    assert.equal(await decision(duplicate).count(), 0);
    await checkLayout();
    assert.equal(blocked, 0);
    assert.equal(imports.length, 0);
    assert.equal((await guests()).length, 0);

    stage = "one explicit save and no side effects";
    saving = true;
    await activate(button(dialog, "שמור את המוזמן שנבחר"));
    await dialog.getByText("מוזמן נשמר", { exact: true }).waitFor();
    saving = false;
    assert.equal(imports.length, 1);
    assert.equal(imports[0]._event_id, event_id);
    const batch = imports[0]._contacts;
    assert.equal(batch.length, 1);
    assert.equal(batch[0]._full_name, selected);
    assert.equal(batch[0]._phone, "+972500015841");
    assert.equal(batch[0]._first_name, null);
    for (const marker of [privateText, declined, duplicate, "520015842"])
      assert.ok(!JSON.stringify(imports).includes(marker));
    const rows = await guests();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].full_name, selected);
    assert.equal(rows[0].phone, "+972500015841");
    const rsvps = await user.rpc("list_workspace_rsvps", scope);
    assert.equal(rsvps.length, 1);
    assert.ok(!rsvps[0].link_active && !rsvps[0].last_reminder_at);
    assert.equal(blocked, 0);
  } finally {
    await context.close();
  }
}

const browser = await engine.launch();
try {
  for (const mobile of [false, true]) {
    const viewport = mobile ? "mobile" : "desktop";
    try {
      await exercise(browser, mobile);
      console.log(
        "PASS manual contact list, correction, duplicate and one explicit save",
        engine.name(),
        viewport,
      );
    } catch (error) {
      // Assertion and browser messages can contain account or contact data.
      throw Error(engine.name() + " " + viewport + " failed at " + stage + " (" + error.name + ")");
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
