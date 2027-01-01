// Run after tests/local-browser-qa.mjs with the same QA directory and Playwright root.
// node tests/local-campaign-timeout.mjs <qa-dir> <playwright-root> --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, checked, chromium, webkit, cleanupAccounts } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const saveDraft = "save_workspace_rsvp_campaign_draft";
const getDraft = "get_workspace_rsvp_campaign_draft";
const saveNames = "save_workspace_recipient_names";
const getNames = "list_workspace_guest_recipient_names";
const list = "list_workspace_rsvps_with_link_id";
const add = "import_workspace_contacts";
let stage;

async function exercise(scenario) {
  stage = "local owner";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const args = { _event_id: event_id };
  await owner.rpc("create_workspace_guest", {
    ...args,
    _full_name: "מחוץ לבחירה",
    _phone: "+972505440003",
  });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const writes = [];
  const reads = [];
  const release = Promise.withResolvers();
  const pageSizes = [];
  const interrupted = new Set();
  let held = false;
  let target;
  const waitForDelay = async () => {
    const until = Date.now() + 6000;
    while (!held && Date.now() < until) await page.waitForTimeout(35);
    assert.ok(held, "expected one withheld server response");
  };
  try {
    await page.clock.install();
    page.setDefaultTimeout(8000);
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.route("**/*", async (route) => {
      const req = route.request();
      const { origin, pathname } = new URL(req.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
      if (req.method() === "OPTIONS" || !pathname.startsWith("/rest/v1/")) return route.continue();
      const method = pathname.split("/").at(-1);
      if (/^(list|get|has|can|is)_/.test(method)) reads.push(method);
      else if (req.method() !== "GET") {
        writes.push(method);
        if (![saveNames, saveDraft, add].includes(method)) return route.abort();
      }
      if (
        scenario === "outage" &&
        target === getDraft &&
        [list, getNames, "list_workspace_guests"].includes(method) &&
        !interrupted.has(method)
      ) {
        interrupted.add(method);
        return route.abort("failed");
      }
      if (scenario === "pages" && target === list && method === list) {
        const response = await route.fetch({ maxRedirects: 0 });
        assert.ok(response.ok());
        pageSizes.push((await response.json()).length);
        await page.clock.fastForward(9000);
        return route.fulfill({ response });
      }
      const lost = scenario === "verification" && method === saveDraft;
      if (!lost && (held || target !== method)) return route.continue();
      const response = await route.fetch({ maxRedirects: 0 });
      assert.ok(response.ok());
      if (lost) {
        target = getDraft;
        await response.dispose();
        return route.abort("failed");
      }
      held = true;
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    stage = "import two contacts alongside an existing group";
    await page.goto(app + "/guests");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").tap();
    await page.waitForURL(app + "/guests");
    await button(page, "ייבוא אנשי קשר מהטלפון").tap();
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    await dialog.locator("input[type=file]").setInputFiles({
      name: "contacts.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("שם,טלפון\nבדיקה אחת,0505440001\nבדיקה שתיים,0505440002\n"),
    });
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).tap();
    await button(dialog, "סימון להזמנה (2)").tap();
    await button(dialog, "שמור 2 מוזמנים שנבחרו").tap();
    // Import itself reloads list_workspace_guests. Start the outage only
    // after that operation has completed and the campaign is available.
    const prepare = button(dialog, "הכנת הודעה לקבוצות שנשמרו");
    await prepare.waitFor();
    const close = button(dialog, "סגירת הטיוטה");
    const save = button(dialog, "שמור טיוטה");
    const template = dialog.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
    const original = "היי $שם פרטי, מחכים לך! $קישור";
    const later = "עריכה נוספת $שם פרטי $קישור";
    // Advancing the page clock expires all pending requests. Isolate one
    // delayed read from a connection loss affecting the entire form.
    const parallelReads =
      scenario === "load"
        ? [list, getNames, "get_workspace_rsvp_settings", "list_workspace_guests"].map((rpc) =>
            page.waitForEvent(
              "requestfinished",
              (req) =>
                req.method() === "POST" && new URL(req.url()).pathname.endsWith("/rpc/" + rpc),
            ),
          )
        : [];
    if (scenario === "load" || scenario === "outage") target = getDraft;
    await prepare.tap();
    if (target === getDraft) {
      stage = "recover first draft read";
      await Promise.all(parallelReads);
      await waitForDelay();
      if (scenario === "outage") assert.equal(interrupted.size, 3);
      await page.clock.fastForward(20000);
      const retry = button(dialog, "נסו שוב");
      await retry.waitFor({ timeout: 2600 });
      await retry.tap();
    }
    stage = "import selection";
    await dialog.getByText(/נבחרו רק הקבוצות מהייבוא הנוכחי \(2\)/).waitFor();
    await template.fill(original);
    const count = (rpc) => reads.filter((r) => r === rpc).length;
    const ids = (await owner.rpc(list, args))
      .filter((g) => g.guest_name.startsWith("בדיקה"))
      .map((g) => g.guest_id)
      .sort();
    assert.equal(ids.length, 2);
    if (scenario.startsWith("names")) {
      stage = "edit both greetings";
      const editor = dialog.locator("details").filter({ hasText: "שמות פנייה אישיים" });
      await editor.locator("summary").tap();
      const search = editor.getByLabel("חיפוש שמות פנייה");
      const field = editor.getByLabel("שם פרטי לפנייה");
      for (const [phone, name] of [
        ["0505440001", "דנה"],
        ["0505440002", "רועי"],
      ]) {
        await search.fill(phone);
        await field.fill(name);
      }
      target = scenario === "names" ? saveNames : getNames;
      const before = count(getNames);
      await button(editor, "שמרו את כל השמות (2)").tap();
      await waitForDelay();
      assert.ok(await close.isDisabled());
      await page.clock.fastForward(20000);
      stage = "name editor must unlock after the deadline";
      await dialog
        .getByRole("button", { name: "סגירת הטיוטה", disabled: false })
        .waitFor({ timeout: 2600 });
      assert.equal(count(getNames), before + 1);
      if (target === getNames) {
        await dialog.getByText(/עריכות לשמות פנייה נשמרות בנפרד/).waitFor();
        assert.equal(await field.inputValue(), "רועי");
        await button(dialog, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").tap();
      }
      stage = "verify both greetings with no replay";
      await button(editor, "שמרו את כל השמות (0)").waitFor();
      const example = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
      const names = await owner.rpc(getNames, args);
      assert.equal(names.length, 2);
      for (const row of names) {
        await example.selectOption(row.guest_id);
        await dialog
          .getByText("היי " + row.first_name + ", מחכים לך!", { exact: false })
          .first()
          .waitFor();
      }
      assert.deepEqual(writes, [add, saveNames]);
    } else {
      const before = count(getDraft);
      if (scenario === "draft") target = saveDraft;
      await save.tap();
      if (scenario === "draft" || scenario === "verification") {
        stage = "save committed, keep editing during the wait";
        await waitForDelay();
        assert.ok(await close.isDisabled());
        await template.fill(later);
        await page.clock.fastForward(20000);
        stage = "save must release the dialog without a second write";
        await dialog
          .getByRole("button", { name: "סגירת הטיוטה", disabled: false })
          .waitFor({ timeout: 2600 });
        assert.equal(count(getDraft), before + 1);
        assert.equal(await template.inputValue(), later);
        assert.equal(await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).count(), 0);
        if (scenario === "verification") {
          await dialog
            .getByRole("alert")
            .filter({ hasText: "לא ניתן לאמת את שמירת הטיוטה" })
            .waitFor();
        } else {
          await dialog.getByText("יש שינויי תכנון שלא נשמרו.", { exact: true }).waitFor();
          await template.fill(original);
          assert.ok(await save.isDisabled());
        }
      } else {
        await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
      }
      if (scenario === "pages") {
        stage = "load 501 groups in two timely pages totalling 18 seconds";
        checked(
          await owner.client.from("guests").insert(
            Array.from({ length: 498 }, (_, i) => ({
              event_id,
              group_size: 1,
              full_name: "קבוצה נוספת " + (i + 1),
              phone: "+97250" + (2430000 + i),
            })),
          ),
          "additional groups",
        );
        await template.fill(later);
        target = list;
        page.once("dialog", (d) => d.accept());
        await button(dialog, "טען גרסה שמורה").tap();
        await template.waitFor();
        assert.deepEqual(pageSizes, [500, 1]);
        assert.equal(await template.inputValue(), original.replace("$שם פרטי", "$שם_פרטי"));
        await dialog.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
      }
      if (scenario === "audience") {
        stage = "confirm reload but keep current edits if the audience read hangs";
        target = list;
        await template.fill(later);
        page.once("dialog", (d) => d.accept());
        await button(dialog, "טען גרסה שמורה").tap();
        await waitForDelay();
        await page.clock.fastForward(20000);
        await dialog
          .getByRole("alert")
          .filter({ hasText: "לא הצלחנו לטעון את הגרסה השמורה" })
          .waitFor({ timeout: 2600 });
        assert.equal(await template.inputValue(), later);
        await button(dialog, "רענון רשימת הנמענים").tap();
        await dialog.getByRole("button", { name: "שמור טיוטה", disabled: false }).waitFor();
        await dialog.getByText(/נבחרו רק הקבוצות מהייבוא הנוכחי \(2\)/).waitFor();
      }
      const [draft] = await owner.rpc(getDraft, args);
      assert.equal(draft.version, 1);
      // The editor stores the supported alias as the canonical variable.
      assert.equal(draft.draft.template, original.replace("$שם פרטי", "$שם_פרטי"));
      assert.deepEqual(draft.draft.manualGuestIds.sort(), ids);
      assert.deepEqual(writes, [add, saveDraft]);
    }
    stage = "release the old response";
    release.resolve();
    await page.waitForTimeout(150);
    assert.ok(await close.isEnabled());
    assert.equal(
      await template.inputValue(),
      ["verification", "audience"].includes(scenario)
        ? later
        : scenario === "pages"
          ? original.replace("$שם פרטי", "$שם_פרטי")
          : original,
    );
    assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    const rows = await owner.rpc(list, args);
    assert.equal(rows.length, scenario === "pages" ? 501 : 3);
    assert.ok(rows.every((r) => !r.link_active && !r.sent_at && !r.last_contact_at));
  } finally {
    release.resolve();
    await page.context().close();
  }
}
const failures = [];
try {
  for (const scenario of [
    "load",
    "outage",
    "draft",
    "verification",
    "names",
    "names-read",
    "audience",
    "pages",
  ]) {
    try {
      await exercise(scenario);
      console.log("PASS mobile campaign recovery", scenario);
    } catch (error) {
      const line = error.stack?.match(/local-campaign-timeout\.mjs:\d+/)?.[0];
      const note = scenario + " at " + stage + " (" + error.name + ", " + line + ")";
      console.error(note);
      failures.push(note);
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
if (failures.length) throw Error(failures.join(", "));
