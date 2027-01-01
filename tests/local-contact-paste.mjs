// Start tests/local-browser-qa.mjs on wedding-os-qa-auth or wedding-os-qa-sync first.
// node tests/local-contact-paste.mjs <QA directory> [Playwright package root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, account, cleanupAccounts, chromium, webkit } = localAuthFixture(
  !process.argv.includes("--realtime"),
);
const engine = process.argv.includes("--webkit") ? webkit : chromium;
const selected = "רוני שהם";
const declined = "שירה לביא";
const duplicate = "משפחת שהם";
const privateText = "פרטים חסויים ללא מספר";
const firstLine = selected + " 0500015841";
const invalid = firstLine + "\n" + privateText;
const corrected = [firstLine, declined + ",0520015842", duplicate + "\t+972500015841"].join("\n");
const button = (root, name) => root.getByRole("button", { name, exact: true });
const structuredGuests = [
  { name: "דנה כהן", phone: "+972500015861", greeting: "דנה" },
  { name: "משפחת זיו", phone: "+972520015863", greeting: "גל" },
];
let stage;

async function prepareStructured(dialog, activate, checkLayout, useSecond) {
  const field = dialog.getByLabel("רשימת שמות וטלפונים", { exact: true });
  const append = button(dialog, "הוספת הרשימה לבדיקה");
  const tab = (name) => dialog.getByRole("tab", { name, exact: true });
  const openPaste = async () => {
    if (!(await field.isVisible()))
      await activate(dialog.locator("summary").filter({ hasText: "הדבקת רשימת אנשי קשר" }));
  };
  const table = [
    useSecond
      ? "שם פרטי\tשם משפחה\tטלפון 1 - סוג\tטלפון 1 - ערך\tטלפון\tטלפון נייד\tהערות\tטלפון 1 - תווית"
      : "שם פרטי\tשם משפחה\tPhone 1 - Label\tPhone 1 - Value\tנייד\tטלפון 2\tהערות",
    "דנה\tכהן\tWork Fax\t030015863\t0500015861\t0540015862\tTSV_LOCAL_ONLY" +
      (useSecond ? "\tעבודה" : ""),
  ].join("\n");
  stage = "malformed spreadsheet must not stage even the first row";
  await openPaste();
  const malformed = table + "\nשורה חסרה";
  await field.fill(malformed);
  await activate(append);
  const alert = dialog.getByRole("alert");
  await alert.waitFor();
  assert.match(await alert.innerText(), /שורה 3/);
  assert.ok(!(await alert.innerText()).includes("TSV_LOCAL_ONLY"));
  assert.equal(await field.inputValue(), malformed);
  assert.ok(await tab("בוחרים את המוזמנים").isDisabled());
  await checkLayout();

  stage = "structured spreadsheet names and phone options";
  await field.fill(table);
  await activate(append);
  await dialog.getByRole("heading", { name: "דנה כהן", exact: true }).waitFor();
  const number = dialog.getByLabel("מספר להזמנה");
  assert.deepEqual(await number.locator("option").allTextContents(), [
    "+972500015861",
    "+972540015862",
  ]);
  assert.equal(await number.inputValue(), structuredGuests[0].phone);
  await checkLayout();
  if (useSecond) {
    stage = "search for the second number before choosing an invitation";
    await activate(tab("סקירה ושמירה"));
    const search = dialog.getByLabel("חיפוש אנשי קשר לפי שם או טלפון");
    const decision = dialog.getByLabel("החלטה עבור דנה כהן");
    const filter = dialog.getByLabel("סינון לפי החלטה");
    await filter.selectOption("undecided");
    await search.fill("דנה");
    assert.equal(await search.getAttribute("dir"), "rtl");
    await search.fill("054-001 5862");
    assert.equal(await search.getAttribute("dir"), "ltr");
    await decision.waitFor();
    assert.equal(await number.count(), 1);
    assert.equal(await number.inputValue(), structuredGuests[0].phone);
    const mismatch = dialog.getByText(/החיפוש תואם למספר אחר בכרטיס/);
    await mismatch.waitFor();
    assert.equal(
      await number.locator("option").filter({ hasText: "תואם לחיפוש" }).getAttribute("value"),
      "+972540015862",
    );
    assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
    await checkLayout();
    await number.selectOption("+972540015862");
    await mismatch.waitFor({ state: "hidden" });
    assert.equal(await number.locator("option").filter({ hasText: "תואם לחיפוש" }).count(), 0);
    assert.equal(await decision.inputValue(), "");
    await search.fill("+972 50 001 5861");
    await mismatch.waitFor();
    assert.equal(await number.inputValue(), "+972540015862");
    await search.fill("00158");
    await mismatch.waitFor({ state: "hidden" });
    await decision.selectOption("invite");
    await decision.waitFor({ state: "hidden" });
    await activate(button(dialog, "ניקוי חיפוש וסינון"));
    assert.equal(await number.inputValue(), "+972540015862");
    stage = "choose the greeting for the selected number only";
    await activate(button(dialog, "בדיקת שמות לפנייה"));
    const review = dialog.page().getByRole("dialog", { name: "שמות לפנייה אישית" });
    const name = review.getByLabel("שם לפנייה עבור דנה כהן");
    assert.equal(await name.inputValue(), "");
    await name.fill("דני");
    await activate(button(review, "החילו על הטיוטה"));
    await review.waitFor({ state: "hidden" });
  } else await activate(button(dialog, "להזמין"));

  stage = "additional pasted cards, one duplicate";
  await activate(tab("ייבוא"));
  await openPaste();
  assert.equal(await field.inputValue(), "");
  const brokenCard = "BEGIN:VCARD\nFN:לא לשמור\nTEL:0520015899\nNOTE:VCARD_LOCAL_ONLY";
  await field.fill(brokenCard);
  await activate(append);
  await alert.filter({ hasText: "כרטיסים שלמים" }).waitFor();
  assert.ok(!(await alert.innerText()).includes("VCARD_LOCAL_ONLY"));
  assert.equal(await field.inputValue(), brokenCard);
  await field.fill(
    [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "N:זיו;גל;;;",
      "FN:משפחת זיו",
      "TEL;TYPE=WORK,FAX:030015863",
      "item1.TEL;TYPE=WORK:030015863",
      "TEL;TYPE=CELL:052-001-5863",
      "item1.X-ABLabel:פקס בעבודה",
      "NOTE:VCARD_LOCAL_ONLY",
      "END:VCARD",
      "BEGIN:VCARD",
      "VERSION:3.0",
      "FN:רשומה כפולה",
      "TEL:+972520015863",
      "END:VCARD",
    ].join("\n"),
  );
  await activate(append);
  await dialog.getByRole("heading", { name: "משפחת זיו", exact: true }).waitFor();
  stage = "only the mobile number is offered when the fax label follows it";
  assert.equal(await number.count(), 0);
  assert.doesNotMatch(await dialog.innerText(), /30015863/);
  await activate(button(dialog, "להזמין"));
  await activate(tab("סקירה ושמירה"));
  await dialog.getByText("3 בייבוא", { exact: true }).waitFor();
  await dialog.getByText("מספר כפול בייבוא", { exact: true }).waitFor();
  for (const { name } of structuredGuests)
    assert.equal(await dialog.getByLabel("החלטה עבור " + name).inputValue(), "invite");
  assert.equal(await dialog.getByLabel("החלטה עבור רשומה כפולה").count(), 0);
  assert.doesNotMatch(await dialog.innerText(), /TSV_LOCAL_ONLY|VCARD_LOCAL_ONLY/);
  await checkLayout();
}

async function exercise(browser, mobile, structured = false) {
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
    // Give the browser a non-secure origin like the phone's Wi-Fi link.
    // Route every asset to loopback. No DNS, new listener or public test host.
    const site = mobile ? "http://phone.test:8097" : app;
    let blocked = 0;
    let saving = false;
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
    await context.route("**/*", async (route) => {
      const request = route.request();
      if (
        /TSV_LOCAL_ONLY|VCARD_LOCAL_ONLY|30015863/.test(request.url() + (request.postData() ?? ""))
      ) {
        blocked++;
        return route.abort();
      }
      const { origin, pathname } = new URL(request.url());
      const read = ["GET", "HEAD"].includes(request.method());
      if (origin === site && read) {
        if (!mobile) return route.continue();
        const url = app + request.url().slice(site.length);
        // Chromium needs a real local document response for requests to the
        // local QA API. WebKit instead resolves rewritten module URLs as
        // cross-origin, so serve its assets at the original test origin.
        if (engine.name() === "chromium") return route.continue({ url });
        const response = await route.fetch({ url, maxRedirects: 0 });
        return route.fulfill({ response });
      }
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
    await page.goto(site + "/guests");
    stage = "browser security context";
    assert.equal(await page.evaluate(() => window.isSecureContext), !mobile);
    assert.equal(await page.evaluate(() => location.origin), site);
    stage = "render login";
    await page.locator('input[type="email"]').fill(user.email);
    await page.locator('input[type="password"]').fill(user.password);
    await activate(button(page, "התחבר"));
    stage = "return to guests route";
    await page.waitForURL(site + "/guests");
    stage = "open contact import";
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
      await dialog.getByText(/הקישור הזה נפתח ב־HTTP/).waitFor();
      assert.equal(await button(dialog, "בחרו אנשי קשר מהמכשיר").count(), 0);
    }
    if (structured) {
      await prepareStructured(dialog, activate, checkLayout, mobile);
      const expected = mobile
        ? [{ ...structuredGuests[0], phone: "+972540015862", greeting: "דני" }, structuredGuests[1]]
        : structuredGuests;
      stage = "one explicit structured save, names match selected destinations";
      assert.equal(blocked, 0);
      assert.equal(imports.length, 0);
      assert.equal((await guests()).length, 0);
      saving = true;
      await activate(button(dialog, "שמור 2 מוזמנים שנבחרו"));
      await dialog.getByText("2 מוזמנים כבר נשמרו במערכת").waitFor();
      saving = false;
      assert.equal(imports.length, 1);
      assert.equal(imports[0]._event_id, event_id);
      assert.doesNotMatch(JSON.stringify(imports), /רשומה כפולה|LOCAL_ONLY/);
      assert.ok(!JSON.stringify(imports).includes(mobile ? "500015861" : "540015862"));
      const batch = imports[0]._contacts;
      const groups = await guests();
      const names = await user.rpc("list_workspace_guest_recipient_names", scope);
      for (const list of [batch, groups, names]) assert.equal(list.length, 2);
      for (const { name, phone, greeting } of expected) {
        const payload = batch.find((row) => row._full_name === name);
        assert.equal(payload?._phone, phone);
        assert.equal(payload._first_name, greeting);
        const guest = groups.find((row) => row.full_name === name);
        assert.equal(guest?.phone, phone);
        const recipient = names.find((row) => row.guest_id === guest.id);
        assert.equal(recipient?.phone_snapshot, phone);
        assert.equal(recipient.first_name, greeting);
      }
      stage = "both sender previews include just the two selected contacts";
      await activate(button(dialog, "הכנת הודעה לקבוצות שנשמרו"));
      const people = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
      await people.waitFor();
      assert.equal(await people.locator("option").count(), 2);
      const message = dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
      await message.fill("היי $שם פרטי, נשמח לראותך! $קישור");
      for (const sender of [/מספר WhatsApp Business מרכזי/, /מספר WhatsApp Business של הזוג/]) {
        await dialog.getByRole("radio", { name: sender }).check();
        for (const { name, greeting } of expected) {
          await people.selectOption(groups.find((row) => row.full_name === name).id);
          await dialog
            .locator("pre")
            .filter({ hasText: "היי " + greeting + ", נשמח לראותך! [קישור אישי ייווצר בעת שליחה]" })
            .waitFor();
        }
      }
      await checkLayout();
      assert.equal(imports.length, 1);
      const replies = await user.rpc("list_workspace_rsvps", scope);
      assert.equal(replies.length, 2);
      assert.ok(replies.every((row) => !row.link_active && !row.last_reminder_at));
      assert.equal(blocked, 0);
      return;
    }
    if (mobile) {
      stage = "one contact still open after a bulk choice, fax and labeled pager excluded";
      const contacts = Array.from({ length: 201 }, (_, i) =>
        [
          "BEGIN:VCARD",
          "FN:" + (i === 200 ? "אחרונה" : "משפחה " + i),
          "TEL:050" + (2000000 + i),
          "END:VCARD",
        ].join("\r\n"),
      );
      contacts.unshift("BEGIN:VCARD\r\nFN:משרד\r\nTEL;TYPE=FAX:030015863\r\nEND:VCARD");
      contacts.unshift(
        "BEGIN:VCARD\r\nFN:מוקד\r\nitem1.X-ABLabel:Pager\r\nitem1.TEL:0500015864\r\nEND:VCARD",
      );
      await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles({
        name: "many.vcf",
        mimeType: "text/vcard",
        buffer: Buffer.from(contacts.join("\r\n")),
      });
      const bar = dialog.getByRole("progressbar", { name: "התקדמות בבחירת אנשי קשר" });
      await bar.waitFor();
      assert.equal(await bar.getAttribute("aria-valuemax"), "201");
      await activate(tab("סקירה ושמירה"));
      assert.equal(await dialog.getByText("חסר מספר טלפון", { exact: true }).count(), 2);
      await dialog.getByLabel("חיפוש אנשי קשר לפי שם או טלפון").fill("משפחה");
      await activate(button(dialog, "סימון להזמנה (200)"));
      await activate(tab("בוחרים את המוזמנים"));
      await dialog.getByText("200 מתוך 201 · מעל 99%", { exact: true }).waitFor();
      assert.equal(await bar.getAttribute("aria-valuenow"), "200");
      await checkLayout();
      await activate(button(dialog, "להזמין"));
      await dialog.getByText("201 מתוך 201 · 100%", { exact: true }).waitFor();
      await activate(button(dialog, "בטל בחירה אחרונה"));
      await dialog.getByText("200 מתוך 201 · מעל 99%", { exact: true }).waitFor();
      page.once("dialog", (prompt) => prompt.accept());
      await activate(button(dialog, "סגור וזרוק בחירות שלא נשמרו"));
      await dialog.waitFor({ state: "hidden" });
      assert.equal((await guests()).length, 0);
      await activate(button(page, "ייבוא אנשי קשר מהטלפון"));
      stage = "folded Hebrew name through the phone file fallback";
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
    stage = "CSV with a second Hebrew mobile column must match the group just saved";
    await page.reload();
    await activate(button(page, "ייבוא אנשי קשר מהטלפון"));
    await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles({
      name: "hebrew.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        "שם מלא,טלפון,טלפון נייד,טלפון לחירום\nשם אחר,030015840,0500015841,0500015899",
      ),
    });
    await activate(tab("סקירה ושמירה"));
    await dialog.getByText("כבר ברשימת המוזמנים", { exact: true }).waitFor();
    assert.equal(await dialog.getByLabel("החלטה עבור שם אחר").count(), 0);
    assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
    assert.doesNotMatch(await dialog.innerText(), /500015899/);
    assert.equal(imports.length, 1);
    assert.equal((await guests()).length, 1);
    await checkLayout();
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
      await exercise(browser, mobile, true);
      console.log("PASS structured contact paste, greeting and privacy", engine.name(), viewport);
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
