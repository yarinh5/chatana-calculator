// With local-browser-qa.mjs running, use the isolated stack only.
// node tests/local-contact-recovery.mjs <QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, cleanupAccounts, chromium, webkit } = localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
let stage = "local sign-in";

try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(11000);
  const sent = [];
  const draftSaves = [];
  let loseResponse = true;
  let committed = false;
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", async (route) => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (![app, API_URL].includes(origin) || pathname.startsWith("/functions/"))
      return route.abort();
    if (
      origin === API_URL &&
      pathname === "/rest/v1/rpc/import_workspace_contacts" &&
      req.method() === "POST"
    ) {
      sent.push(req.postDataJSON());
      if (loseResponse) {
        loseResponse = false;
        const response = await route.fetch({ maxRedirects: 0 }).catch(() => null);
        committed = response?.ok() ?? false;
        await response?.dispose();
        return route.abort("failed").catch(() => {});
      }
    }
    if (pathname === "/rest/v1/rpc/save_workspace_rsvp_campaign_draft" && req.method() === "POST")
      draftSaves.push(req.postDataJSON());
    return route.continue();
  });
  const name = "רות שפירא";
  // The OS picker is simulated. Both import attempts reach the actual local RPC.
  await page.addInitScript((name) => {
    Object.defineProperty(navigator, "contacts", {
      value: {
        getProperties: async () => ["name", "tel"],
        select: async () => [{ name: [name], tel: ["0500016221"] }],
      },
    });
  }, name);
  const button = (label) => page.getByRole("button", { name: label, exact: true });
  await page.goto(app + "/login");
  await page.locator("input[type=email]").fill(owner.email);
  await page.locator("input[type=password]").fill(owner.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/guests");
  const open = button("ייבוא אנשי קשר מהטלפון");
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const tab = (label) => dialog.getByRole("tab", { name: label, exact: true });
  const resume = button("המשך טיוטה שמורה במכשיר");
  const file = dialog.getByLabel("בחירת קובצי אנשי קשר");
  const review = tab("סקירה ושמירה");
  const source = tab("ייבוא");
  const save = button("שמור את המוזמן שנבחר");
  const draftName = "שחר לב";
  stage = "save an unrelated file as device draft";
  await open.click();
  await file.setInputFiles({
    name: "earlier.vcf",
    mimeType: "text/vcard",
    buffer: Buffer.from("BEGIN:VCARD\r\nFN:" + draftName + "\r\nTEL:0500016222\r\nEND:VCARD"),
  });
  await review.click();
  await source.click();
  await button("שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר", { exact: true }).waitFor();
  await button("סגור ושמור טיוטה במכשיר").click();
  await dialog.waitFor({ state: "hidden" });
  stage = "choose a different contact without overwriting previous draft";
  await open.click();
  await resume.waitFor();
  await button("בחרו אנשי קשר מהמכשיר").click();
  await review.click();
  await dialog.getByLabel("החלטה עבור " + name, { exact: true }).selectOption("invite");
  assert.equal(sent.length, 0);
  stage = "lose the acknowledgement of a committed request";
  await save.click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /לחצו שוב על שמירה/ })
    .waitFor();
  await dialog.getByText(/ניסיון שמירה שלא אומת יישלח שוב/).waitFor();
  assert.ok(committed);
  const read = () => owner.rpc("list_workspace_guests", { _event_id: event_id });
  assert.deepEqual(
    (await read()).map((row) => row.full_name),
    [name],
  );
  await source.click();
  stage = "retain the request id until verification";
  assert.ok(await resume.isDisabled());
  await dialog.getByText(/לפני שחזור הטיוטה/).waitFor();
  await dialog.getByText(/מקור אחרון · אנשי קשר מהמכשיר/).waitFor();
  await review.click();
  await save.click();
  await dialog.getByText(/אומתה שמירה קודמת/).waitFor();
  assert.equal(sent.length, 2);
  assert.ok(sent[0]._contacts[0]._request_id);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(
    (await read()).map((row) => row.full_name),
    [name],
  );
  stage = "recover earlier draft after verified replay";
  await source.click();
  assert.ok(await resume.isEnabled());
  page.once("dialog", (d) => d.accept());
  await resume.click();
  await review.click();
  await dialog.getByLabel("החלטה עבור " + draftName, { exact: true }).waitFor();
  await source.click();
  await dialog.getByLabel("שם איש הקשר להזנה ידנית").fill("ניר ברק");
  await dialog.getByLabel("מספר טלפון להזנה ידנית").fill("0500016223");
  await button("הוסף לבדיקה").click();
  await review.click();
  await source.click();
  await dialog.getByText(/מקור אחרון · הזנה ידנית/).waitFor();
  assert.equal(sent.length, 2);
  console.log(
    mobile ? "WebKit 390x844" : "Chromium desktop",
    "PASS lost reply, same request, one guest, older draft recovered, source labels",
  );

  stage = "select both recovered contacts and review their greetings";
  const peer = await account();
  const scope = { _event_id: event_id };
  const [invite] = await owner.rpc("create_event_invitation", {
    ...scope,
    _role: "guest_manager",
    _email: peer.email,
  });
  await peer.rpc("accept_event_invitation", { _token: invite.token });
  await review.click();
  for (const fullName of [draftName, "ניר ברק"]) {
    await dialog.getByLabel("החלטה עבור " + fullName, { exact: true }).selectOption("invite");
  }
  await button("בדיקת שמות לפנייה").click();
  const greetings = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
  assert.equal(await greetings.getByLabel("שם לפנייה עבור " + draftName).inputValue(), "שחר");
  assert.equal(await greetings.getByLabel("שם לפנייה עבור ניר ברק").inputValue(), "ניר");
  await button("החילו על הטיוטה").click();
  await greetings.waitFor({ state: "hidden" });
  stage = "partner receives the previous phone while acknowledgement is lost";
  committed = false;
  loseResponse = true;
  const saveBoth = button("שמור 2 מוזמנים שנבחרו");
  await saveBoth.click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /לחצו שוב על שמירה/ })
    .waitFor();
  assert.ok(committed);
  const rows = await read();
  const moved = rows.find((g) => g.full_name === draftName);
  const kept = rows.find((g) => g.full_name === "ניר ברק");
  await peer.rpc("save_workspace_guest_details", {
    ...scope,
    _guest_id: moved.id,
    _expected_updated_at: moved.updated_at,
    _full_name: moved.full_name,
    _phone: "+972500016224",
    _group_size: moved.group_size,
  });
  const [replacement] = await peer.rpc("import_workspace_contacts", {
    ...scope,
    _contacts: [
      {
        ...scope,
        _request_id: crypto.randomUUID(),
        _phone: moved.phone,
        _group_size: 1,
        _full_name: "גל אור",
        _first_name: "גל",
      },
    ],
  });
  assert.equal(replacement.outcome, "created");
  stage = "replay original request and verify replacement is outside selection";
  await saveBoth.click();
  await dialog.getByText(/אומתה שמירה קודמת/).waitFor();
  assert.equal(sent.length, 4);
  assert.deepEqual(sent[3], sent[2]);
  assert.equal((await read()).length, 4);
  const names = await peer.rpc("list_workspace_guest_recipient_names", scope);
  assert.equal(names.length, 2);
  assert.equal(names.find((n) => n.guest_id === kept.id)?.first_name, "ניר");
  assert.equal(names.find((n) => n.guest_id === replacement.imported_guest_id)?.first_name, "גל");
  await button("הכנת הודעה לקבוצות שנשמרו").click();
  const keep = button("המשך עם קבוצה מאומתת אחת");
  await keep.waitFor();
  const saveDraft = button("שמור טיוטה");
  const preview = dialog.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  assert.equal(await preview.count(), 0);
  assert.ok(await saveDraft.isDisabled());
  page.once("dialog", (d) => d.dismiss());
  await keep.click();
  assert.ok(await saveDraft.isDisabled());
  assert.equal(draftSaves.length, 0);
  stage = "explicitly approve the unchanged destination and persist that audience only";
  page.once("dialog", (d) => d.accept());
  await keep.click();
  await preview.waitFor();
  assert.equal(await preview.locator("option").count(), 1);
  assert.equal(await preview.inputValue(), kept.id);
  await dialog
    .getByRole("textbox", { name: "נוסח ההודעה", exact: true })
    .fill("היי $שם פרטי, מחכים לך! $קישור");
  await dialog.locator("pre").filter({ hasText: "היי ניר, מחכים לך!" }).waitFor();
  await saveDraft.click();
  await page.getByText("טיוטת הקמפיין נשמרה לאירוע.", { exact: true }).first().waitFor();
  assert.equal(draftSaves.length, 1);
  const [saved] = await peer.rpc("get_workspace_rsvp_campaign_draft", scope);
  assert.equal(saved.draft.selectionKind, "manual");
  assert.deepEqual(saved.draft.manualGuestIds, [kept.id]);
  assert.equal(saved.draft.template, "היי $שם_פרטי, מחכים לך! $קישור");
  const rsvps = await peer.rpc("list_workspace_rsvps", scope);
  assert.equal(rsvps.length, 4);
  assert.ok(rsvps.every((r) => !r.link_active && !r.sent_at && r.status === "not_sent"));
  console.log(
    "PASS reassigned phone, exact replay, explicit subset and shared draft without delivery",
  );
} catch (error) {
  throw Error(
    "Local contact recovery failed at " +
      stage +
      " (" +
      error.name +
      ", " +
      error.stack?.match(/local-contact-recovery\.mjs:\d+/)?.[0] +
      ")",
  );
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
