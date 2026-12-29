// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-campaign-names.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
import { checkCampaignRecovery } from "./campaign-subscription-recovery.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

const [, , directory, packageRoot] = process.argv;
if (
  !directory ||
  !/^project_id\s*=\s*"wedding-os-qa"\s*$/m.test(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )
)
  throw Error("Select the isolated wedding-os-qa workspace");

function localKeys() {
  try {
    const status = execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(status);
  } catch {
    throw Error("Unable to read local Supabase status");
  }
}
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = localKeys();
if (API_URL !== "http://127.0.0.1:54321" || !ANON_KEY || !SERVICE_ROLE_KEY)
  throw Error("Local keys required");
const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const localService = createClient(API_URL, SERVICE_ROLE_KEY, options);
const admin = localService.auth.admin;
const owner = createClient(API_URL, ANON_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");

const batch = "save_workspace_recipient_names";
const saveDraft = "save_workspace_rsvp_campaign_draft";
const button = (root, name) => root.getByRole("button", { name, exact: true });
const openDraft = (page) => button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
const people = [
  { group: "משפחת שקד", phone: "+972501000311", name: "נטע" },
  { group: "משפחת גפן", phone: "+972501000312", name: "עדי" },
  { group: "משפחת מור", phone: "+972501000313", name: "יעל" },
];
const [first, second, existing] = people;
const scope = {};

function checked({ error, data }, action) {
  if (error)
    throw Error("Local fixture failed at " + action + " (" + (error.code ?? "unknown") + ")");
  return data;
}
async function rpc(name, args = {}) {
  return checked(await owner.rpc(name, { ...scope, ...args }), name);
}
async function setOne(person, name) {
  const [row] = await rpc("set_workspace_guest_recipient_name", {
    _guest_id: person.id,
    _expected_phone: person.phone,
    _first_name: name,
  });
  assert.equal(row.first_name, name);
  assert.equal(row.guest_id, person.id);
}
async function seed(userId) {
  scope._event_id = checked(
    await owner.from("events").select("id").eq("owner_id", userId).single(),
    "event",
  ).id;
  for (const person of people) {
    const [guest] = await rpc("create_workspace_guest", {
      _full_name: person.group,
      _phone: person.phone,
      _group_size: 2,
    });
    person.id = guest.id;
  }
  await setOne(existing, existing.name);
}
async function verifyServer(expected) {
  const names = await rpc("list_workspace_guest_recipient_names");
  assert.equal(names.length, expected.filter(Boolean).length);
  const rows = await rpc("list_workspace_rsvps");
  assert.equal(rows.length, people.length);
  for (const [index, person] of people.entries()) {
    const saved = names.find((row) => row.guest_id === person.id);
    assert.equal(saved?.first_name ?? null, expected[index]);
    if (saved) assert.equal(saved.phone_snapshot, person.phone);
    const guest = rows.find((row) => row.guest_id === person.id);
    assert.equal(guest.guest_name, person.group);
    assert.equal(guest.guest_phone, person.phone);
    assert.ok(
      !guest.link_active &&
        !guest.link_expires_at &&
        !guest.sent_at &&
        !guest.last_contact_at &&
        !guest.last_reminder_at,
    );
  }
}

async function session(browser, credentials, mobile, allowedRpc = batch) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const writes = [];
  await context.route("**/*", (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (origin !== app && origin !== API_URL) return route.abort();
    if (
      origin === API_URL &&
      request.method() !== "OPTIONS" &&
      pathname.startsWith("/rest/v1/rpc/")
    ) {
      const rpc = pathname.split("/").at(-1);
      if (!/^(get|list|has|can|is)_/.test(rpc)) {
        writes.push(rpc);
        if (rpc !== allowedRpc) return route.abort();
      }
    }
    return route.continue();
  });
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  const page = await context.newPage();
  try {
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(credentials.email);
    await page.locator('input[type="password"]').fill(credentials.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
  } catch {
    throw Error("Local browser login failed");
  }
  if (mobile) {
    await button(page, "תפריט").tap();
    await page.getByRole("menuitem", { name: "אישורי הגעה", exact: true }).tap();
  } else {
    await page
      .getByRole("navigation", { name: "ניווט באירוע" })
      .getByRole("link", { name: "אישורי הגעה", exact: true })
      .click();
  }
  await page.waitForURL(app + "/rsvp");
  return { page, writes };
}

async function openNames(page) {
  await openDraft(page);
  await button(page, "נוסח עם שם פרטי").click();
  const picker = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  // The previously verified name becoming eligible signals that saved names have loaded.
  await picker.selectOption(existing.id);
  const editor = page
    .locator("details")
    .filter({ has: page.locator("summary", { hasText: "שמות פנייה אישיים" }) });
  await editor.locator("summary").click();
  const input = (person) =>
    editor.getByText(person.group, { exact: true }).locator("..").getByLabel("שם פרטי לפנייה");
  assert.equal(await input(existing).inputValue(), existing.name);
  return {
    editor,
    picker,
    input,
    filter: editor.getByLabel("חיפוש שמות פנייה", { exact: true }),
    save: button(editor, "שמרו את כל השמות (2)"),
  };
}

async function filteredEdits(ui, nameA, nameB) {
  await ui.input(first).fill(nameA);
  await ui.filter.fill(second.group);
  await ui.input(first).waitFor({ state: "hidden" });
  await ui.input(existing).waitFor({ state: "hidden" });
  await ui.input(second).fill(nameB);
  await ui.save.waitFor();
  assert.ok(
    await ui.editor.evaluate((el) => el.scrollWidth <= el.clientWidth),
    "Name editor overflow",
  );
}

async function submit({ page, writes }, ui, stale) {
  assert.deepEqual(writes, [], "Editing and searching should not write anything");
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === "/rest/v1/rpc/" + batch,
    ),
    ui.save.click(),
  ]);
  const payload = response.request().postData();
  assert.ok(
    payload.includes(first.id) && payload.includes(second.id) && !payload.includes(existing.id),
  );
  if (stale) assert.equal(response.status(), 409);
  else assert.ok(response.ok());
  assert.deepEqual(writes, [batch]);
}

async function preview(page, picker, expected = people) {
  const review = page
    .getByRole("heading", { name: "בדיקת טיוטה לכל הנמענים שנבחרו" })
    .locator("..");
  await review.getByText("נבחרו: " + expected.length, { exact: true }).waitFor();
  await review.getByText("פרטים תקינים לטיוטה: " + expected.length, { exact: true }).waitFor();
  await picker.waitFor();
  assert.equal(await picker.locator("option").count(), expected.length);
  for (const person of expected) {
    await picker.selectOption(person.id);
    const example = page.locator("pre").filter({ hasText: "היי " + person.name + "," });
    await example.waitFor();
    assert.ok((await example.innerText()).includes("[קישור אישי ייווצר בעת שליחה]"));
  }
  assert.ok(
    await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth),
    "Page overflow",
  );
}

async function checkFreshDraftClose(page) {
  const message = page.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
  const close = button(page, "סגירת הטיוטה");
  const filter = page.getByLabel("בחרו נמענים");
  const sender = page.getByRole("radio", { name: /מספר WhatsApp Business של הזוג/ });
  const prompts = [];
  const refuse = async (d) => {
    prompts.push(d.type());
    await d.dismiss();
  };
  page.on("dialog", refuse);
  try {
    await openDraft(page);
    await close.click();
    assert.deepEqual(prompts, [], "Untouched drafts should close without a prompt");
    await openDraft(page);
    const text = "היי $שם פרטי, נשמח לחגוג יחד! $קישור";
    await message.fill(text);
    await filter.selectOption("awaiting_only");
    await sender.check();
    await checkCampaignRecovery(page, API_URL);
    // A browser reload cancelled by the user leaves the edited message in place.
    const browserWarning = page.waitForEvent("dialog", { timeout: 4000 });
    await page.evaluate(() => window.location.reload());
    assert.equal((await browserWarning).type(), "beforeunload");
    const back = page.waitForEvent("dialog", { timeout: 4000 });
    await page.evaluate(() => history.back());
    assert.equal((await back).type(), "confirm");
    await page.waitForURL(app + "/rsvp", { timeout: 4000 });
    await page.getByRole("link", { name: "Wedding Budget IL" }).tap();
    await close.click();
    assert.deepEqual(
      prompts,
      ["beforeunload", "confirm", "confirm", "confirm"],
      "Discarding unsaved campaign changes requires confirmation",
    );
    assert.equal(await message.inputValue(), text);
    assert.equal(await filter.inputValue(), "awaiting_only");
    assert.ok(await sender.isChecked());
  } finally {
    page.off("dialog", refuse);
  }
  page.once("dialog", (d) => d.accept());
  await close.click();
  assert.equal(await message.count(), 0);
  assert.deepEqual(await rpc("get_workspace_rsvp_campaign_draft"), []);
}
async function mobileSave(session) {
  const { page, writes } = session;
  await checkFreshDraftClose(page);
  const ui = await openNames(page);
  assert.equal(await ui.input(first).inputValue(), "");
  assert.equal(await ui.input(second).inputValue(), "");
  await filteredEdits(ui, first.name, second.name);
  await preview(page, ui.picker);
  await verifyServer([null, null, existing.name]);
  await submit(session, ui, false);
  await verifyServer(people.map((person) => person.name));
  // Names are saved separately. The change to the personal template is still unsaved.
  await reloadDiscardingChanges(page);
  const loaded = await openNames(page);
  for (const person of people) assert.equal(await loaded.input(person).inputValue(), person.name);
  await preview(page, loaded.picker);
  assert.deepEqual(writes, [batch]);
}

async function desktopConflict(session) {
  const { page, writes } = session;
  const ui = await openNames(page);
  await filteredEdits(ui, "אביב", "ליאור");
  const warning = page.waitForEvent("dialog", { timeout: 4000 });
  page.once("dialog", (d) => d.dismiss());
  await page
    .getByRole("navigation", { name: "ניווט באירוע" })
    .getByRole("link", { name: "מוזמנים", exact: true })
    .click();
  assert.match((await warning).message(), /שמות הפנייה/);
  assert.equal(await ui.input(second).inputValue(), "ליאור");
  assert.deepEqual(writes, []);
  // Another signed-in client changes only one name after both edits are in progress.
  await setOne(second, "שחר");
  await submit(session, ui, true);
  await page.getByText("הפרטים השתנו", { exact: false }).first().waitFor();
  await ui.filter.fill("");
  assert.equal(await ui.input(first).inputValue(), "אביב");
  assert.equal(await ui.input(second).inputValue(), "ליאור");
  await verifyServer([first.name, "שחר", existing.name]);
  assert.deepEqual(writes, [batch]);
  const restore = button(ui.editor, "השתמשו בשם השמור");
  await restore.waitFor();
  assert.equal(await ui.save.isEnabled(), false);
  await restore.click();
  assert.equal(await ui.input(second).inputValue(), "שחר");
  // A first-name search must leave the input mounted while correcting it.
  await ui.filter.fill(first.name);
  await ui.input(first).waitFor({ timeout: 2000 });
  await ui.input(first).fill("נעמה");
  assert.equal(await ui.input(first).isVisible(), true, "search result must survive typing");
  await button(ui.editor, "שמור שם").click();
  await page.getByText("שם הפנייה נשמר לאירוע הזה.", { exact: true }).first().waitFor();
  await verifyServer(["נעמה", "שחר", existing.name]);
  assert.deepEqual(writes, [batch, batch]);
}

async function setRsvp(person, status) {
  const [saved] = checked(
    await owner.rpc("set_guest_rsvp_state", {
      _guest_id: person.id,
      _status: status,
      _confirmed_count: status === "partially_confirmed" ? 1 : null,
    }),
    "RSVP update",
  );
  assert.equal(saved.status, status);
}

async function reloadDiscardingChanges(page) {
  const dialogs = [];
  const accept = async (d) => {
    dialogs.push(d.type());
    await d.accept();
  };
  page.on("dialog", accept);
  try {
    await page.reload();
  } finally {
    page.off("dialog", accept);
  }
  assert.deepEqual(dialogs, ["beforeunload"]);
}

async function dynamicAudience(browser, credentials, mobile) {
  await setRsvp(first, mobile ? "not_sent" : "sent");
  await setRsvp(second, "awaiting_response");
  await setRsvp(existing, "partially_confirmed");
  const { page, writes } = await session(browser, credentials, mobile, saveDraft);
  const filter = page.getByLabel("בחרו נמענים");
  const picker = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  const legacy = "טרם השיבו או אישרו חלקית";
  const pending = "טרם השיבו בלבד";
  await openDraft(page);
  await button(page, "נוסח עם שם פרטי").click();

  for (const [label, kind, expected] of [
    [legacy, "unanswered", people],
    [pending, "awaiting_only", [first, second]],
  ]) {
    await filter.selectOption({ label });
    assert.equal(await filter.inputValue(), kind);
    await preview(page, picker, expected);
    await button(page, "שמור טיוטה").click();
    await page.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
    const prompts = [];
    const refuse = async (d) => {
      prompts.push(d.type());
      await d.dismiss();
    };
    page.on("dialog", refuse);
    try {
      await button(page, "סגירת הטיוטה").click();
      assert.deepEqual(prompts, [], "Saved draft should close without a prompt");
      await openDraft(page);
      await filter.waitFor();
    } finally {
      page.off("dialog", refuse);
    }
    const [saved] = await rpc("get_workspace_rsvp_campaign_draft");
    assert.equal(saved.draft.selectionKind, kind);
    assert.deepEqual(saved.draft.manualGuestIds, []);
    await page.reload();
    await openDraft(page);
    assert.equal(await filter.inputValue(), kind);
    await preview(page, picker, expected);
  }
  // An RSVP update by another client must remove the selected example without
  // turning the dynamic rule into a saved list of guest IDs.
  await picker.selectOption(second.id);
  await setRsvp(second, "partially_confirmed");
  await setRsvp(existing, mobile ? "confirmed" : "declined");
  await button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click();
  await page
    .locator("pre")
    .filter({ hasText: "היי " + first.name + "," })
    .waitFor();
  assert.ok(
    (await picker.inputValue()) === first.id,
    "The example must move to the remaining group",
  );
  await preview(page, picker, [first]);
  assert.equal(await filter.inputValue(), "awaiting_only");
  assert.equal(await button(page, "שמור טיוטה").isDisabled(), true);
  await filter.selectOption({ label: legacy });
  await preview(page, picker, [first, second]);
  const dialogs = [];
  const reject = async (d) => {
    dialogs.push(d.type());
    await d.dismiss();
  };
  page.on("dialog", reject);
  try {
    await button(page, "סגירת הטיוטה").click();
  } finally {
    page.off("dialog", reject);
  }
  assert.deepEqual(dialogs, ["confirm"], "Changing only the audience must be protected");
  assert.equal(await filter.inputValue(), "unanswered");
  await reloadDiscardingChanges(page);
  await openDraft(page);
  assert.equal(await filter.inputValue(), "awaiting_only");
  await preview(page, picker, [first]);
  assert.deepEqual(writes, [saveDraft, saveDraft]);
  const rows = await rpc("list_workspace_rsvps");
  assert.equal(rows.length, people.length);
  assert.ok(
    rows.every(
      (row) =>
        !row.link_active && !row.link_expires_at && !row.last_contact_at && !row.last_reminder_at,
    ),
  );
  await page.context().close();
}

async function sharedNumber(browser, credentials, mobile, alias) {
  const { page, writes } = await session(browser, credentials, mobile, saveDraft);
  try {
    // Earlier scenarios intentionally marked invitations sent and recorded responses.
    const snapshot = async () => {
      const rows = await rpc("list_workspace_rsvps");
      const names = await rpc("list_workspace_guest_recipient_names");
      return people.map(({ id }) => ({
        row: rows.find((item) => item.guest_id === id),
        name: names.find((item) => item.guest_id === id),
      }));
    };
    const before = await snapshot();
    assert.ok(before.some(({ row }) => row.sent_at));
    assert.ok(before.every(({ row }) => !row.link_active && !row.link_expires_at));
    const [kept, removed] = mobile ? [alias, first] : [first, alias];
    const expected = [kept, second, existing];
    const audience = page.getByLabel("בחרו נמענים");
    const picker = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
    await openDraft(page);
    await audience.selectOption("all");
    await button(page, "נוסח עם שם פרטי").click();
    const review = page.getByRole("group", { name: "בדיקת פרטים לפי קבוצת הזמנה" });
    await page.getByText(/מספרים כפולים: 1\D/).waitFor();
    await review.getByLabel("סינון לפי תקינות הפרטים").selectOption("duplicate");
    await review.getByText("נמצאו 2 מתוך 4 קבוצות").waitFor();
    await review.getByLabel("חיפוש בנמעני הטיוטה").fill(kept.group);
    await review.getByText("נמצאו 1 מתוך 4 קבוצות").waitFor();
    const choose = review.getByRole("button", { name: /לבחור בקבוצה זו למספר המשותף/ });
    assert.ok(await review.evaluate((el) => el.scrollWidth <= el.clientWidth));
    for (const accept of [false, true]) {
      const prompt = page.waitForEvent("dialog");
      const click = choose.click();
      const dialog = await prompt;
      const message = dialog.message();
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      await click;
      assert.ok(message.includes(first.phone) && message.includes(kept.group));
      assert.ok(message.includes(removed.group) && !message.includes(second.group));
      if (!accept) {
        assert.equal(await audience.inputValue(), "all");
        await review.getByText("נמצאו 1 מתוך 4 קבוצות").waitFor();
      }
    }
    assert.equal(await audience.inputValue(), "manual");
    await preview(page, picker, expected);
    assert.deepEqual(writes, [], "Resolving a duplicate only edits the local draft");
    await button(page, "שמור טיוטה").click();
    await page.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
    const [saved] = await rpc("get_workspace_rsvp_campaign_draft");
    assert.equal(saved.draft.selectionKind, "manual");
    assert.deepEqual(saved.draft.manualGuestIds, expected.map((person) => person.id).sort());
    await page.reload();
    await openDraft(page);
    assert.equal(await audience.inputValue(), "manual");
    await preview(page, picker, expected);
    assert.deepEqual(writes, [saveDraft]);
    assert.deepEqual(await snapshot(), before, "No group, recipient name, RSVP or link changed");
    console.log(
      "PASS shared number, cancel, filter, save and reload",
      mobile ? "mobile" : "desktop",
    );
  } finally {
    await page.context().close();
  }
}

async function checkConfirmedExpiry(browser, credentials) {
  const { page, writes } = await session(browser, credentials, true, saveDraft);
  try {
    const original = await rpc("get_workspace_rsvp_campaign_draft");
    await openDraft(page);
    const text = page.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
    const unsaved = "נוסח בדיקה מקומי $קישור";
    await text.fill(unsaved);
    // Expiry verified by the server must not be treated like a transient error.
    checked(
      await localService
        .from("subscriptions")
        .update({
          trial_started_at: new Date(Date.now() - 30 * 86400000).toISOString(),
          trial_expires_at: new Date(Date.now() - 86400000).toISOString(),
        })
        .eq("event_id", scope._event_id)
        .eq("plan", "trial")
        .select("id")
        .single(),
      "expire test trial",
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await page.getByText("הגישה לעריכה הסתיימה", { exact: true }).waitFor({ timeout: 7000 });
    await page.getByText(/הטיוטה זמינה לצפייה/).waitFor({ timeout: 7000 });
    assert.equal(await text.count(), 0);
    assert.equal(await button(page, "בדיקה חוזרת של המנוי").count(), 0);
    assert.equal(await button(page, "שמור טיוטה").count(), 0);
    assert.equal(await page.getByText(unsaved, { exact: true }).count(), 0);
    assert.deepEqual(await rpc("get_workspace_rsvp_campaign_draft"), original);
    assert.deepEqual(writes, []);
    console.log("PASS confirmed expiry leaves only the saved campaign readable");
  } finally {
    await page.context().close();
  }
}

const browser = await chromium.launch();
let userId;
try {
  const credentials = {
    email: "qa-campaign-names-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  userId = checked(await admin.createUser({ ...credentials, email_confirm: true }), "create user")
    .user.id;
  checked(await owner.auth.signInWithPassword(credentials), "sign in");
  await seed(userId);
  const mobile = await session(browser, credentials, true);
  await mobileSave(mobile);
  await mobile.page.context().close();
  const desktop = await session(browser, credentials, false);
  await desktopConflict(desktop);
  await desktop.page.context().close();
  await setOne(first, first.name);
  await setOne(second, second.name);
  await dynamicAudience(browser, credentials, true);
  await dynamicAudience(browser, credentials, false);

  const alias = { group: "משפחת רימון", phone: "050-100-0311", name: "רון" };
  const [guest] = await rpc("create_workspace_guest", {
    _full_name: alias.group,
    _phone: alias.phone,
    _group_size: 2,
  });
  alias.id = guest.id;
  people.push(alias);
  await setOne(alias, alias.name);
  await sharedNumber(browser, credentials, true, alias);
  await sharedNumber(browser, credentials, false, alias);
  await checkConfirmedExpiry(browser, credentials);
} finally {
  try {
    await browser.close();
  } finally {
    if (userId) checked(await admin.deleteUser(userId), "remove local user");
  }
}
console.log(
  "PASS batch names, desktop conflict and rollback, dynamic awaiting-only and legacy RSVP drafts on mobile and desktop",
);
