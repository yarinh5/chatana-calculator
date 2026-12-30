// Start tests/local-browser-qa.mjs without --campaign-review. Local draft writes only.
// node tests/local-campaign-bulk.mjs <local campaign QA directory> [Playwright root] [--webkit] [--large]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { localCampaignStack } from "./campaign-local-stack.mjs";

const large = process.argv.includes("--large");
const [, , directory, packageRoot] = process.argv.filter(
  (arg) => !["--webkit", "--large"].includes(arg),
);
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = localCampaignStack(directory);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const admin = createClient(API_URL, SERVICE_ROLE_KEY, options).auth.admin;
const saveRpc = "save_workspace_rsvp_campaign_draft";
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage;

function checked({ data, error }) {
  if (error) throw Error("Local campaign fixture failed");
  return data;
}

async function confirm(page, action, agree) {
  const answer = page.waitForEvent("dialog").then(async (dialog) => {
    if (agree) await dialog.accept();
    else await dialog.dismiss();
    assert.equal(dialog.type(), "confirm");
  });
  await Promise.all([answer, action.click()]);
}

async function largeList(page, owner, eventId, writes, mobile) {
  stage = "extend the 32-group fixture beyond the API cap";
  const added = Array.from({ length: 971 }, (_, i) => ({
    id: randomUUID(),
    event_id: eventId,
    group_size: 2,
    full_name: "משפחת תמר " + (i + 1),
    phone: "+97250" + (1400000 + i),
    email: "family" + (i + 1) + "@example.test",
  }));
  checked(await owner.from("guests").insert(added));
  stage = "load full response summary";
  const started = Date.now();
  await page.goto(app + "/rsvp");
  const summary = page.getByLabel("סיכום אישורי הגעה");
  await summary.getByText("1/1003 קבוצות").waitFor({ timeout: 40000 });
  await summary.getByText("2006", { exact: true }).waitFor();
  const edit = button(page, "עריכה");
  console.log(
    "RSVP ready (ms)",
    Date.now() - started,
    "DOM",
    await page.locator("*").count(),
    "visible edit actions",
    await edit.count(),
  );
  stage = "navigate to the final three groups without truncating stats";
  assert.equal(await edit.count(), 50);
  const pager = page.getByLabel("עמוד אישורי הגעה");
  const status = page.getByLabel("סינון לפי סטטוס");
  const target = added.at(-1);
  const name = page.getByText(target.full_name, { exact: true }).filter({ visible: true });
  assert.equal(await name.count(), 0);
  await button(page, "העמוד הבא").click();
  assert.equal(await pager.inputValue(), "1");
  await pager.selectOption({ label: "עמוד 21 מתוך 21" });
  await name.waitFor();
  assert.equal(await edit.count(), 3);
  assert.ok(await button(page, "העמוד הבא").isDisabled());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button(page, "העמוד הקודם").click();
  assert.equal(await pager.inputValue(), "19");
  await status.selectOption("unanswered");
  assert.equal(await pager.inputValue(), "0");
  await pager.selectOption("20");
  assert.equal(await edit.count(), 2);
  await status.selectOption("all");
  assert.equal(await pager.inputValue(), "0");
  stage = "find a stored international number using local digits";
  const search = page.getByPlaceholder("חיפוש לפי שם, טלפון או אימייל");
  await search.fill(target.phone.replace("+97250", "050-"));
  await name.waitFor({ timeout: 4000 });
  assert.equal(await edit.count(), 1);
  await search.fill(target.email.toUpperCase());
  await name.waitFor();
  assert.equal(await edit.count(), 1);
  await search.fill("תמר");
  await pager.selectOption({ label: "עמוד 20 מתוך 20" });
  assert.equal(await edit.count(), 21);
  await search.fill("");
  assert.equal(await pager.inputValue(), "0");
  await pager.selectOption("20");
  stage = "the campaign includes all groups, independent of the RSVP page";
  await summary.getByText("1/1003 קבוצות").waitFor();
  await button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
  const review = page.getByRole("group", { name: "בדיקת פרטים לפי קבוצת הזמנה" });
  await review.getByText("נמצאו 1003 מתוך 1003 קבוצות", { exact: true }).waitFor();
  const picker = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  assert.equal(await picker.locator("option").count(), 1003);
  await picker.selectOption(target.id);
  assert.equal(await picker.inputValue(), target.id);
  assert.deepEqual(writes, []);

  stage = "count partially confirmed guests before bulk seating";
  await page.goto(app + "/seating");
  const summaryPanel = page.getByRole("region", { name: "התאמת הושבה לאישורי הגעה" });
  await summaryPanel
    .getByText("1 אישרו הגעה וטרם שובצו", { exact: true })
    .waitFor({ timeout: 30000 });
  await button(page, "שולחן עגול").click();
  if (mobile) await button(page, "פתח פרטי השולחן ושיבוץ").click();
  const source = page.getByLabel("הצגת מועמדים לשיבוץ");
  await source.selectOption("confirmed");
  const bulk = page.getByRole("group", { name: "שיבוץ כמה קבוצות יחד" });
  const choices = bulk.getByRole("checkbox");
  await choices.first().waitFor();
  assert.equal(await choices.count(), 1);
  await bulk.getByText("משפחת גפן 1 · 1 מקומות זמינים", { exact: true }).waitFor();

  stage = "assign two unanswered groups without saving or changing the RSVP";
  await source.selectOption("awaiting");
  const first = bulk.getByLabel("משפחת תמר 970 · 2 מקומות זמינים", { exact: true });
  const second = bulk.getByLabel("משפחת תמר 971 · 2 מקומות זמינים", { exact: true });
  await second.waitFor();
  assert.equal(await choices.count(), 1002);
  await first.check();
  await second.check();
  await bulk.getByText("2 קבוצות · 4 אנשים לשיבוץ").waitFor();
  await button(bulk, "שבצו את הקבוצות שנבחרו").click();
  await second.waitFor({ state: "detached" });
  assert.equal(await first.count(), 0);
  assert.equal(await choices.count(), 1000);
  assert.deepEqual(writes, []);
}

async function exercise(browser, mobile) {
  stage = "isolated fixture";
  const owner = createClient(API_URL, ANON_KEY, options);
  const credentials = {
    email: "qa-campaign-bulk-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(await admin.createUser({ ...credentials, email_confirm: true }));
  let context;
  try {
    checked(await owner.auth.signInWithPassword(credentials));
    const rpc = async (name, args) => checked(await owner.rpc(name, args));
    const [{ event_id }] = await rpc("list_my_workspace_access");
    const event = { _event_id: event_id };
    const group = async (_full_name, index) => {
      const [{ id }] = await rpc("create_workspace_guest", {
        ...event,
        _full_name,
        _phone: "+972501000" + (400 + index),
        _group_size: 2,
      });
      return id;
    };
    const matches = [];
    for (let i = 1; i <= 30; i++) matches.push(await group("משפחת גפן " + i, i));
    const retained = await group("משפחת שקד", 31);
    const excluded = await group("משפחת נרקיס", 32);
    const greeting = (first_name, expected_name) =>
      rpc("save_workspace_recipient_names", {
        ...event,
        _changes: [
          { guest_id: retained, expected_phone: "+972501000431", first_name, expected_name },
        ],
      });
    await greeting("רוני", null);
    // This group belongs to the manual selection, even when absent from reminders.
    await rpc("set_guest_rsvp_state", {
      _guest_id: matches[0],
      _status: "partially_confirmed",
      _confirmed_count: 1,
    });

    const writes = [];
    context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      hasTouch: mobile,
      isMobile: mobile,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL || pathname.startsWith("/functions/")) return route.abort();
      if (pathname.startsWith("/rest/v1/") && request.method() !== "OPTIONS") {
        const name = pathname.startsWith("/rest/v1/rpc/") ? pathname.split("/").at(-1) : null;
        const read = name
          ? /^(get|list|has|can|is)_/.test(name)
          : ["GET", "HEAD"].includes(request.method());
        if (!read) {
          writes.push(name);
          if (name !== saveRpc || request.method() !== "POST") return route.abort();
        }
      }
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|46321)\/)/, (ws) =>
      ws.close(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    stage = "browser sign-in";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(credentials.email);
    await page.locator('input[type="password"]').fill(credentials.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    if (large) return await largeList(page, owner, event_id, writes, mobile);
    await page.goto(app + "/rsvp");
    const open = () => button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
    const audience = page.getByLabel("בחרו נמענים");
    const subset = page.getByLabel("סינון בתוך הבחירה הידנית");
    const manual = page.getByRole("group", { name: /^קבוצות הזמנה שנבחרו/ });
    const search = manual.getByLabel("חיפוש קבוצות לבחירה ידנית");
    const add = manual.getByRole("button", { name: /^הוספת כל התוצאות לבחירה/ });
    const remove = manual.getByRole("button", { name: /^הסרת כל התוצאות מהבחירה/ });
    const review = page.getByRole("group", { name: "בדיקת פרטים לפי קבוצת הזמנה" });
    const picker = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
    const preview = async (ids) => {
      await review
        .getByText(`נמצאו ${ids.length} מתוך ${ids.length} קבוצות`, { exact: true })
        .waitFor();
      const actual = await picker.locator("option").evaluateAll((rows) => rows.map((r) => r.value));
      assert.deepEqual(actual.sort(), [...ids].sort());
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.ok(await manual.evaluate((el) => el.scrollWidth <= el.clientWidth));
    };
    const find = async (text, count) => {
      await search.fill(text);
      await manual
        .getByText(count ? `נמצאו ${count} מתוך 32 קבוצות` : /אין קבוצות שתואמות/)
        .waitFor();
    };

    stage = "retain an individual selection outside the search";
    await open();
    await audience.selectOption("manual");
    await find("שקד", 1);
    await manual.getByRole("checkbox", { name: /שקד/ }).check();
    await preview([retained]);
    stage = "cancel bulk add on the second page";
    await find("גפן", 30);
    await button(manual, "הבא").click();
    await manual.getByText("עמוד 2 מתוך 2").waitFor();
    assert.equal(await manual.getByRole("checkbox").count(), 5);
    assert.ok(await remove.isDisabled());
    await confirm(page, add, false);
    await preview([retained]);
    assert.ok(await remove.isDisabled());

    stage = "add every matching page without replacing the selection";
    const chosen = [...matches, retained];
    await confirm(page, add, true);
    await preview(chosen);
    assert.ok(await add.isDisabled());
    assert.equal(await manual.getByRole("checkbox", { checked: false }).count(), 0);
    stage = "cancel then remove every matching page";
    await confirm(page, remove, false);
    await preview(chosen);
    await confirm(page, remove, true);
    await preview([retained]);
    assert.ok(await remove.isDisabled());
    assert.equal(await manual.getByRole("checkbox", { checked: true }).count(), 0);
    stage = "empty search results cannot alter the selection";
    await find("חסר ברשימה", 0);
    for (const action of [add, remove]) {
      if (await action.isVisible()) assert.ok(await action.isDisabled());
    }
    await preview([retained]);

    stage = "select all with live reply filter then uncheck one phone";
    await find("", 32);
    await subset.selectOption("awaiting_only");
    await confirm(page, add, true);
    const reminders = [...matches.slice(1), retained];
    await preview([...reminders, excluded]);
    assert.equal(await subset.inputValue(), "awaiting_only");
    assert.ok(await add.isDisabled());
    await find("050-100-0432", 1);
    await manual.getByRole("checkbox", { name: /נרקיס/ }).uncheck();
    await preview(reminders);
    assert.deepEqual(writes, []);

    stage = "persist exact manual membership separately from reply filter";
    await button(page, "שמור טיוטה").click();
    await page.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
    const [{ draft }] = await rpc("get_workspace_rsvp_campaign_draft", event);
    assert.deepEqual(draft.manualGuestIds, [...chosen].sort());
    assert.equal(draft.selectionKind, "manual_awaiting_only");
    stage = "reload filtered draft and recover the hidden member";
    await page.reload();
    await open();
    assert.equal(await audience.inputValue(), "manual");
    assert.equal(await subset.inputValue(), "awaiting_only");
    await preview(reminders);
    await subset.selectOption("all");
    await preview(chosen);
    stage = "another editor changes the search results";
    await find("גפן", 30);
    assert.ok(await remove.isEnabled());
    await rpc("update_workspace_guest_details", {
      _guest_id: excluded,
      _full_name: "משפחת גפן 31",
      _phone: "+972501000432",
      _group_size: 2,
    });
    const gate = Promise.withResolvers();
    const list = API_URL + "/rest/v1/rpc/list_workspace_rsvps*";
    await page.route(
      list,
      async (route) => {
        await gate.promise;
        await route.continue();
      },
      { times: 1 },
    );
    stage = "selection and save stay paused while a newer audience is loading";
    try {
      await Promise.all([
        page.waitForRequest(list),
        button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click(),
      ]);
      await manual
        .getByRole("button", { name: /^הסרת כל התוצאות מהבחירה/, disabled: true })
        .waitFor({ timeout: 2500 });
      assert.ok(await button(page, "שמור טיוטה").isDisabled());
    } finally {
      gate.resolve();
    }
    stage = "updated results preserve search and require a new choice";
    await manual.getByText("נמצאו 31 מתוך 32 קבוצות").waitFor();
    assert.equal(await search.inputValue(), "גפן");
    await preview(chosen);
    await confirm(page, add, true);
    await preview([...chosen, excluded]);
    stage = "newer names load separately from the RSVP list";
    await find("רוני", 1);
    const reviewSearch = review.getByLabel("חיפוש בנמעני הטיוטה");
    const replace = review.getByRole("button", { name: /בחירה ידנית של הקבוצות התקינות בלבד/ });
    await reviewSearch.fill("רוני");
    await review.getByText("נמצאו 1 מתוך 32 קבוצות").waitFor();
    await greeting("יעל", "רוני");
    const namesGate = Promise.withResolvers();
    const names = API_URL + "/rest/v1/rpc/list_workspace_guest_recipient_names*";
    await page.route(
      names,
      async (route) => {
        await namesGate.promise;
        await route.continue();
      },
      { times: 1 },
    );
    try {
      await Promise.all([
        page.waitForRequest(names),
        page.waitForResponse(list),
        button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click(),
      ]);
      await page.getByText(/מרעננים את רשימת הנמענים/).waitFor({ state: "hidden" });
      await page
        .getByRole("button", { name: "שמור טיוטה", exact: true, disabled: false })
        .waitFor();
      stage = "both audience editors reject stale first name matches";
      assert.ok(!(await remove.isVisible()) || (await remove.isDisabled()));
      assert.ok(!(await replace.isVisible()) || (await replace.isDisabled()));
      await find("0501000431", 1);
      assert.ok(await remove.isEnabled());
      await search.fill("רוני");
    } finally {
      namesGate.resolve();
    }
    stage = "new first name replaces the old match without changing membership";
    await manual.getByText(/אין קבוצות שתואמות/).waitFor();
    await review.getByText(/אין קבוצות שתואמות/).waitFor();
    await find("יעל", 1);
    await manual.getByText("יעל", { exact: true }).waitFor();
    await reviewSearch.fill("");
    await preview([...chosen, excluded]);
    stage = "name read failure and explicit retry";
    await page.route(names, (route) => route.fulfill({ status: 403, json: { message: "denied" } }));
    await button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click();
    const retry = button(manual, "לנסות שוב");
    await retry.waitFor({ timeout: 18000 });
    assert.equal(await manual.getByRole("checkbox").count(), 0);
    assert.equal(await remove.count(), 0);
    await page.unroute(names);
    await retry.click();
    await manual.getByText("יעל", { exact: true }).waitFor();
    assert.equal(await search.inputValue(), "יעל");
    await preview([...chosen, excluded]);
    stage = "no other mutations or link creation";
    assert.deepEqual(writes, [saveRpc]);
    const rows = await rpc("list_workspace_rsvps", event);
    assert.equal(rows.length, 32);
    assert.ok(
      rows.every(
        (row) =>
          !row.link_active &&
          !row.link_expires_at &&
          !row.link_revoked_at &&
          !row.last_reminder_at &&
          !row.last_contact_at &&
          !row.sent_at,
      ),
    );
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await admin.deleteUser(user.id));
    }
  }
}

const browser = await require("playwright")[engine].launch();
try {
  for (const mobile of [false, true]) {
    const viewport = mobile ? "mobile" : "desktop";
    try {
      await exercise(browser, mobile);
      console.log(
        large
          ? "PASS full RSVP search, pagination, campaign and bulk seating"
          : "PASS bulk manual selection, exclusions, reply filter and reload",
        engine,
        viewport,
      );
    } catch (error) {
      throw Error(`${engine} ${viewport} at ${stage} (${error.name})`);
    }
  }
} finally {
  await browser.close();
}
