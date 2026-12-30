// node tests/local-contact-alias.mjs <isolated sync QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Use the isolated sync QA stack");
const { API_URL, app, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
const first = "דנה כהן";
const chosen = "משפחת כהן";
const separate = "יואב לביא";
const existing = "טל שמיר";
const sharedPhone = "+972500015231";
const secondary = "+972500015234";
const both = "בית משפחת כהן";
const released = "טלפון נוסף";
const sibling = "אמיר כהן";
const home = "+97235550100";
const family = [
  { name: [first], tel: ["03-555-0100", secondary] },
  { name: [sibling], tel: [home, "050-001-5231"] },
  { name: [existing], tel: ["0500015233", "0500015235"] },
];
const familyFile = {
  name: "family.vcf",
  mimeType: "text/vcard",
  buffer: Buffer.from(
    family
      .map(({ name, tel }) =>
        [
          "BEGIN:VCARD",
          "VERSION:3.0",
          "FN:" + name[0],
          "TEL;TYPE=HOME:" + tel[0],
          "TEL;TYPE=CELL:" + tel[1],
          "END:VCARD",
        ].join("\r\n"),
      )
      .join("\r\n"),
  ),
};
const file = {
  name: "contacts.vcf",
  mimeType: "text/vcard",
  buffer: Buffer.from(
    [
      [first, "כהן;דנה", "050-001-5231", secondary],
      [chosen, "כהן;עדי", sharedPhone],
      [separate, "לביא;יואב", "0500015232"],
      [existing, "שמיר;טל", "0500015233"],
      [both, "כהן;בית", secondary, sharedPhone],
      [released, "כהן;טל", secondary],
    ]
      .map(([fullName, name, ...phones]) =>
        [
          "BEGIN:VCARD",
          "VERSION:3.0",
          "FN:" + fullName,
          "N:" + name + ";;;",
          ...phones.map((phone) => "TEL:" + phone),
          "END:VCARD",
        ].join("\r\n"),
      )
      .join("\r\n"),
  ),
};
const expected = [
  { name: chosen, phone: sharedPhone, greeting: "עדי" },
  { name: separate, phone: "+972500015232", greeting: "יואב" },
];
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage;

async function separateFamily(page, dialog, decision, mobile) {
  stage = "shared landline with distinct mobile numbers";
  const search = dialog.getByLabel("חיפוש אנשי קשר לפי שם או טלפון");
  if (mobile) {
    await button(dialog, "השוואת אנשי הקשר עם המספר הזה").tap();
    assert.equal(await search.inputValue(), home);
  } else {
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
    await dialog.getByText(/המספר משויך לקבוצה משפחת שמיר/).waitFor();
  }
  const secondNumber = dialog.getByLabel("מספר נפרד עבור " + sibling, { exact: true });
  const split = button(dialog, "הפרדת אנשי הקשר · " + sibling);
  assert.equal(await split.count(), 0);
  await decision(first).selectOption("invite");
  const firstNumber = dialog.getByLabel(/^מספר להזמנה/);
  await button(dialog, "להחליף את איש הקשר שסומן · " + sibling).waitFor();
  await secondNumber.selectOption(sharedPhone);
  await firstNumber.selectOption(secondary);
  assert.equal(await secondNumber.inputValue(), "");
  assert.ok(await split.isDisabled());
  await secondNumber.selectOption(sharedPhone);
  await split.waitFor();
  assert.equal(await decision(existing).count(), 0);
  assert.equal(await button(dialog, "הפרדת אנשי הקשר · " + existing).count(), 0);
  const review = dialog.getByLabel("סקירת החלטות אנשי קשר", { exact: true });
  assert.ok(
    await review.evaluate(
      (el) => getComputedStyle(el).direction === "rtl" && el.scrollWidth <= el.clientWidth,
    ),
  );
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
  const confirm = async (accept) => {
    const prompt = page.waitForEvent("dialog").then(async (question) => {
      if (accept) await question.accept();
      else await question.dismiss();
      assert.equal(question.type(), "confirm");
      assert.ok(
        [first, sibling, secondary, sharedPhone].every((value) =>
          question.message().includes(value),
        ),
      );
    });
    await Promise.all([prompt, mobile ? split.tap() : split.click()]);
  };
  stage = "cancelling separation preserves the first decision";
  await confirm(false);
  assert.equal(await firstNumber.inputValue(), secondary);
  assert.equal(await decision(first).inputValue(), "invite");
  assert.equal(await decision(sibling).count(), 0);
  stage = "separating contacts still needs a second explicit invitation";
  await secondNumber.selectOption(sharedPhone);
  await confirm(true);
  await decision(sibling).waitFor();
  assert.equal(await search.inputValue(), "");
  assert.equal(await decision(first).inputValue(), "invite");
  assert.equal(await decision(sibling).inputValue(), "");
  await button(dialog, "שמור את המוזמן שנבחר").waitFor();
  assert.equal(await button(dialog, "שמור 2 מוזמנים שנבחרו").count(), 0);
  await decision(sibling).selectOption("invite");
  assert.equal(await firstNumber.count(), 0);
  assert.equal(await secondNumber.count(), 0);
  assert.ok(!(await review.innerText()).includes(home));
}

async function exercise(browser, mobile, splitFamily = false) {
  stage = "local setup";
  const user = await account();
  const [{ event_id }] = await user.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  await user.rpc("create_workspace_guest", {
    ...scope,
    _full_name: "משפחת שמיר",
    _phone: "+972500015233",
  });
  const guests = () => user.rpc("list_workspace_guests", scope);
  const [original] = await guests();
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    const imports = [];
    let blocked = 0;
    let saving = false;
    await context.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL) return route.abort();
      if (request.method() !== "OPTIONS") {
        const rpc = pathname.startsWith("/rest/v1/rpc/");
        const read = rpc
          ? /^(get|list|has|can|is)_/.test(pathname.split("/").at(-1))
          : ["GET", "HEAD"].includes(request.method());
        if (pathname.startsWith("/functions/") || (pathname.startsWith("/rest/") && !read)) {
          if (
            saving &&
            request.method() === "POST" &&
            pathname === "/rest/v1/rpc/import_workspace_contacts" &&
            !imports.length
          ) {
            imports.push(request.postDataJSON());
          } else {
            blocked++;
            return route.abort();
          }
        }
      }
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
    if (mobile) {
      // Simulate only the OS picker. All later reads and saves use the local app and database.
      await context.addInitScript(
        (selection) => {
          Object.defineProperty(navigator, "contacts", {
            value: {
              async getProperties() {
                return ["name", "tel"];
              },
              async select(fields, options) {
                if (!options.multiple || fields.join(",") !== "name,tel")
                  throw Error("Invalid contact fields");
                return selection;
              },
            },
          });
        },
        splitFamily
          ? family
          : [
              { name: [first], tel: ["050-001-5231"] },
              { name: [chosen], tel: [sharedPhone] },
              { name: [separate], tel: ["0500015232"] },
              { name: [existing], tel: ["0500015233"] },
            ],
      );
    }
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    stage = "sign in";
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
    const choose = (name) => button(dialog, "לבחור באיש הקשר הזה · " + name);
    const save = button(dialog, "שמור 2 מוזמנים שנבחרו");
    stage = "incoming shared phone and existing guest";
    await open.click();
    if (mobile) await button(dialog, "בחרו אנשי קשר מהמכשיר").tap();
    else
      await dialog
        .getByLabel("בחירת קובצי אנשי קשר")
        .setInputFiles(splitFamily ? familyFile : file);
    async function savePair() {
      assert.equal(blocked, 0);
      assert.equal(imports.length, 0);
      assert.equal((await guests()).length, 1);
      stage = "explicit save of two selected invitation groups";
      saving = true;
      await save.click();
      const prepare = button(dialog, "הכנת הודעה לקבוצות שנשמרו");
      await prepare.waitFor();
      saving = false;
      assert.equal(blocked, 0);
      assert.equal(imports.length, 1);
      assert.equal(imports[0]._event_id, event_id);
      const batch = imports[0]._contacts;
      assert.equal(batch.length, 2);
      const stored = await guests();
      assert.equal(stored.length, 3);
      const preserved = stored.find((row) => row.id === original.id);
      assert.equal(preserved?.phone, original.phone);
      assert.equal(preserved?.full_name, original.full_name);
      return { batch, stored, prepare };
    }
    if (splitFamily) {
      await separateFamily(page, dialog, decision, mobile);
      const { batch, stored } = await savePair();
      stage = "only the two distinct mobile numbers were saved";
      for (const [name, phone] of [
        [first, secondary],
        [sibling, sharedPhone],
      ]) {
        const item = batch.find((row) => row._full_name === name);
        assert.equal(item?._phone, phone);
        assert.ok(!item._first_name || item._first_name === name.split(" ")[0]);
        assert.equal(stored.find((row) => row.full_name === name)?.phone, phone);
      }
      const rsvps = await user.rpc("list_workspace_rsvps", scope);
      assert.equal(rsvps.length, 3);
      assert.ok(rsvps.every((r) => !r.link_active && !r.last_reminder_at));
      assert.equal(blocked, 0);
      return;
    }
    stage = "compare just the shared number from the swipe card";
    const compare = button(dialog, "השוואת אנשי הקשר עם המספר הזה");
    if (mobile) await compare.tap();
    else await compare.click();
    await choose(chosen).waitFor();
    assert.equal(await decision(first).inputValue(), "");
    assert.equal(await decision(separate).count(), 0);
    assert.equal(
      await dialog.getByLabel("חיפוש אנשי קשר לפי שם או טלפון").inputValue(),
      sharedPhone,
    );
    await button(dialog, "ניקוי חיפוש וסינון").click();
    await dialog.getByText(/המספר משויך לקבוצה משפחת שמיר/).waitFor();
    assert.equal(await choose(existing).count(), 0);
    assert.equal(await decision(existing).count(), 0);
    assert.equal(await decision(chosen).count(), 0);
    await decision(separate).selectOption("invite");
    await decision(first).selectOption("invite");
    await save.waitFor();
    if (!mobile) {
      stage = "an invitation on a different phone cannot be displaced";
      const number = dialog.getByLabel("מספר להזמנה");
      await number.selectOption(secondary);
      assert.equal(await choose(chosen).count(), 0);
      await choose(released).waitFor();
      await number.selectOption(sharedPhone);
      await choose(chosen).waitFor();
      assert.equal(await choose(released).count(), 0);
    }
    const resolve = async (accept) => {
      await choose(chosen).waitFor();
      const prompt = page.waitForEvent("dialog").then(async (question) => {
        if (accept) await question.accept();
        else await question.dismiss();
        assert.equal(question.type(), "confirm");
        assert.ok(
          [sharedPhone, first, chosen].every((value) => question.message().includes(value)),
        );
      });
      await Promise.all([prompt, choose(chosen).click()]);
    };
    stage = "cancel replacement";
    await resolve(false);
    assert.equal(await decision(first).inputValue(), "invite");
    assert.equal(await decision(chosen).count(), 0);
    assert.equal(await decision(separate).inputValue(), "invite");

    stage = "replacement needs its own decision";
    if (mobile) await dialog.getByLabel("סינון לפי החלטה").selectOption("blocked");
    await resolve(true);
    assert.equal(await decision(chosen).inputValue(), "");
    assert.equal(await decision(first).count(), 0);
    assert.equal(await decision(separate).inputValue(), "invite");
    assert.equal(await save.count(), 0);
    await button(dialog, "שמור את המוזמן שנבחר").waitFor();
    assert.ok(await button(dialog, "סימון להזמנה (0)").isDisabled());
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await decision(chosen).selectOption("invite");
    await save.waitFor();
    if (!mobile) {
      stage = "recompute aliases when a second number becomes free";
      const replaceBoth = button(dialog, "להחליף את איש הקשר שסומן · " + both);
      const separateBoth = button(dialog, "הפרדת אנשי הקשר · " + both);
      await replaceBoth.waitFor();
      await separateBoth.waitFor();
      const confirm = page.waitForEvent("dialog").then(async (question) => {
        await question.accept();
        assert.ok(question.message().includes(secondary));
        assert.ok(!question.message().includes(chosen));
      });
      await Promise.all([confirm, choose(released).click()]);
      assert.equal(await decision(released).inputValue(), "");
      assert.equal(await decision(chosen).inputValue(), "invite");
      assert.equal(await choose(both).count(), 0);
      assert.equal(await replaceBoth.count(), 0);
      assert.equal(await separateBoth.count(), 0);
      await save.waitFor();
    }
    if (mobile) {
      stage = "approve personal names from the selected entries only";
      await button(dialog, "בדיקת שמות לפנייה").tap();
      const review = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
      const greeting = (name) => review.getByLabel("שם לפנייה עבור " + name);
      assert.equal(await greeting(first).count(), 0);
      assert.equal(await greeting(chosen).inputValue(), "");
      assert.equal(await greeting(separate).inputValue(), "יואב");
      await greeting(chosen).fill("עדי");
      await button(review, "החילו על הטיוטה").tap();
      await review.waitFor({ state: "hidden" });
      stage = "restore elected contact and independent invitation";
      await tab("ייבוא").click();
      await button(dialog, "שמור את הטיוטה במכשיר הזה").click();
      await dialog.getByText("הטיוטה שמורה במכשיר", { exact: true }).waitFor();
      await button(dialog, "סגור ושמור טיוטה במכשיר").click();
      await dialog.waitFor({ state: "hidden" });
      await page.reload();
      await open.click();
      await button(dialog, "המשך טיוטה שמורה במכשיר").click();
      await save.waitFor();
      assert.equal(await decision(separate).inputValue(), "invite");
      assert.equal(await decision(chosen).inputValue(), "invite");
      assert.equal(await dialog.getByText(first, { exact: true }).count(), 0);
    }
    const { batch, stored, prepare } = await savePair();
    assert.equal(await choose(first).count(), 0);
    const names = await user.rpc("list_workspace_guest_recipient_names", scope);
    assert.equal(names.length, 2);
    const ids = new Map();
    for (const { name, phone, greeting } of expected) {
      const item = batch.find((row) => row._phone === phone);
      assert.equal(item?._full_name, name);
      assert.equal(item._first_name, greeting);
      const guest = stored.find((row) => row.phone === phone);
      assert.equal(guest?.full_name, name);
      const recipient = names.find((row) => row.guest_id === guest.id);
      assert.equal(recipient?.phone_snapshot, phone);
      assert.equal(recipient.first_name, greeting);
      ids.set(name, guest.id);
    }
    stage = "personal RSVP preview without issuing a link or sending";
    await prepare.click();
    const picker = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
    await picker.waitFor();
    const options = await picker.locator("option").evaluateAll((rows) => rows.map((r) => r.value));
    assert.deepEqual(options.sort(), [...ids.values()].sort());
    await dialog
      .getByRole("textbox", { name: "נוסח ההודעה", exact: true })
      .fill("היי $שם פרטי, נתראה! $קישור");
    for (const { name, greeting } of expected) {
      await picker.selectOption(ids.get(name));
      await dialog
        .locator("pre")
        .filter({ hasText: "היי " + greeting + ", נתראה! [קישור אישי ייווצר בעת שליחה]" })
        .waitFor();
    }
    const rows = await user.rpc("list_workspace_rsvps", scope);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => !r.link_active && !r.last_reminder_at));
    assert.equal(blocked, 0);
    assert.equal(imports.length, 1);
  } finally {
    await context.close();
  }
}

const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const browser = await (engine === "webkit" ? webkit : chromium).launch();
try {
  for (const mobile of [false, true]) {
    const viewport = mobile ? "mobile" : "desktop";
    try {
      await exercise(browser, mobile);
      console.log("PASS contact replacement, explicit save and personal preview", engine, viewport);
      await exercise(browser, mobile, true);
      console.log(
        "PASS confirmed landline separation and distinct mobile invitations",
        engine,
        viewport,
      );
    } catch (error) {
      // Avoid logging names, phone numbers, credentials or browser request details.
      throw Error(engine + " " + viewport + " failed at " + stage + " (" + error.name + ")");
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
