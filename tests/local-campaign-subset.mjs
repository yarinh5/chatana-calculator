// Start tests/local-browser-qa.mjs without --campaign-review. No provider or Edge calls.
// node tests/local-campaign-subset.mjs <local campaign QA directory> [Playwright root] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { localCampaignStack } from "./campaign-local-stack.mjs";

const [, , directory, packageRoot] = process.argv.filter((arg) => arg !== "--webkit");
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = localCampaignStack(directory);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const browser = await require("playwright")[engine].launch();
const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const admin = createClient(API_URL, SERVICE_ROLE_KEY, options).auth.admin;
const saveRpc = "save_workspace_rsvp_campaign_draft";
const replyIdsRpc = "list_workspace_rsvp_link_reply_ids";
const button = (page, name) => page.getByRole("button", { name, exact: true });
let stage;
function checked({ error, data }) {
  if (error) throw Error("Local campaign fixture failed");
  return data;
}

async function confirm(page, action, agree) {
  const prompt = page.waitForEvent("dialog");
  const clicked = action.click();
  const dialog = await prompt;
  if (agree) await dialog.accept();
  else await dialog.dismiss();
  await clicked;
  assert.equal(dialog.type(), "confirm");
}

async function exercise(mobile) {
  stage = "local setup";
  const owner = createClient(API_URL, ANON_KEY, options);
  const credentials = {
    email: "qa-subset-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(await admin.createUser({ ...credentials, email_confirm: true }));
  let context;
  try {
    checked(await owner.auth.signInWithPassword(credentials));
    const rpc = async (name, args) => checked(await owner.rpc(name, args));
    const [{ event_id }] = await rpc("list_my_workspace_access");
    const event = { _event_id: event_id };
    const group = async (_full_name, _phone) => {
      const [{ id }] = await rpc("create_workspace_guest", {
        ...event,
        _full_name,
        _phone,
        _group_size: 2,
      });
      return id;
    };
    const kept = await group("משפחת נרקיס", "+972501000311");
    const removed = await group("משפחת שושן", "050-100-0311");
    const first = await group("משפחת שקד", "+972501000312");
    const second = await group("משפחת גפן", "+972501000313");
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
      if (request.method() === "POST" && pathname.startsWith("/rest/v1/rpc/")) {
        const name = pathname.split("/").at(-1);
        if (!/^(get|list|has|can|is)_/.test(name)) {
          writes.push(name);
          if (name !== saveRpc) return route.abort();
        }
      }
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|46321)\/)/, (ws) =>
      ws.close(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    stage = "browser login";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(credentials.email);
    await page.locator('input[type="password"]').fill(credentials.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/rsvp");
    const open = () => button(page, "טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
    const audience = page.getByLabel("בחרו נמענים");
    const subset = page.getByLabel("סינון בתוך הבחירה הידנית");
    const review = page.getByRole("group", { name: "בדיקת פרטים לפי קבוצת הזמנה" });
    const picker = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
    const save = button(page, "שמור טיוטה");
    const refresh = () => button(page, "רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click();
    const preview = async (ids) => {
      await review.getByText(`נמצאו ${ids.length} מתוך ${ids.length} קבוצות`).waitFor();
      const actual = await picker.locator("option").evaluateAll((rows) => rows.map((r) => r.value));
      assert.deepEqual(actual.sort(), [...ids].sort());
      assert.ok(!actual.includes(removed));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    };
    const returnToManual = async (kind, ids) => {
      stage = "retain manual filter " + kind;
      await audience.selectOption("all");
      await audience.selectOption("manual");
      assert.equal(await subset.inputValue(), kind);
      await preview(ids);
    };
    const saved = async (kind, ids) => {
      const [row] = await rpc("get_workspace_rsvp_campaign_draft", event);
      assert.deepEqual(row.draft.manualGuestIds, [...ids].sort());
      if (row.draft.selectionKind === "manual") stage = kind + " lost on save (plain manual)";
      assert.equal(row.draft.selectionKind, "manual_" + kind);
    };
    const persist = async (kind, ids) => {
      stage = "save subset " + kind;
      await preview(ids);
      await save.click();
      await page.getByText("כל שינויי התכנון נשמרו.", { exact: true }).waitFor();
      await saved(kind, ids);
      stage = "restore subset " + kind;
      await page.reload();
      await open();
      assert.equal(await audience.inputValue(), "manual");
      assert.equal(await subset.inputValue(), kind);
      await preview(ids);
    };

    stage = "resolve duplicate among unanswered groups";
    await open();
    await audience.selectOption("awaiting_only");
    const choose = review.getByRole("button", { name: /לבחור בקבוצה זו למספר המשותף.*נרקיס/ });
    await confirm(page, choose, false);
    assert.equal(await audience.inputValue(), "awaiting_only");
    await review.getByText("נמצאו 4 מתוך 4 קבוצות").waitFor();
    await confirm(page, choose, true);
    assert.deepEqual(writes, []);
    const reminders = [kept, first, second];
    await persist("awaiting_only", reminders);
    stage = "partial response excludes resolved group without restoring duplicate";
    await rpc("set_guest_rsvp_state", {
      _guest_id: kept,
      _status: "partially_confirmed",
      _confirmed_count: 1,
    });
    await refresh();
    await preview([first, second]);
    assert.ok(await save.isDisabled());
    await saved("awaiting_only", reminders);
    await returnToManual("awaiting_only", [first, second]);
    await subset.selectOption("unanswered");
    await preview(reminders);
    await returnToManual("unanswered", reminders);

    stage = "eligible recipients within first invitations";
    await audience.selectOption("not_sent");
    await review.getByText("נמצאו 4 מתוך 4 קבוצות").waitFor();
    const eligible = review.getByRole("button", { name: /בחירה ידנית של הקבוצות התקינות בלבד/ });
    await confirm(page, eligible, true);
    await persist("not_sent", [first, second]);
    stage = "manual contact excludes group from first invitations";
    await rpc("mark_guest_rsvp_contact", { _guest_id: first, _contact_type: "contact" });
    await refresh();
    await preview([second]);
    await saved("not_sent", [first, second]);
    await returnToManual("not_sent", [second]);
    assert.ok(await save.isDisabled());
    await subset.selectOption("all");
    await preview([first, second]);
    stage = "resolving a second duplicate preserves checked groups hidden by the filter";
    await subset.selectOption("not_sent");
    await page.getByRole("checkbox", { name: /משפחת נרקיס/ }).check();
    await page.getByRole("checkbox", { name: /משפחת שושן/ }).check();
    await confirm(page, choose, true);
    await preview([kept, second]);
    assert.ok(await page.getByRole("checkbox", { name: /משפחת שקד/ }).isChecked());
    await subset.selectOption("all");
    await preview(reminders);
    assert.deepEqual(writes, [saveRpc, saveRpc]);
    const rows = await rpc("list_workspace_rsvps", event);
    assert.equal(rows.length, 4);
    assert.ok(
      rows.every((row) => !row.link_active && !row.link_expires_at && !row.last_reminder_at),
    );

    stage = "public answer outlives its link in first-invitation filters";
    await subset.selectOption("not_sent");
    await page.getByText(/קבוצות שהוצאו מהבחירה/).waitFor();
    await preview([kept, second]);
    const visitor = createClient(API_URL, ANON_KEY, options);
    const [{ token }] = await rpc("issue_guest_rsvp_link", { _guest_id: second });
    checked(await visitor.rpc("get_public_rsvp", { _token: token }));
    assert.deepEqual(await rpc(replyIdsRpc, event), []);
    checked(await visitor.rpc("submit_public_rsvp", { _token: token, _confirmed_count: 0 }));
    await rpc("issue_guest_rsvp_link", { _guest_id: second });
    const reply = (await rpc("list_workspace_rsvps_with_link_id", event)).find(
      (row) => row.guest_id === second,
    );
    assert.ok(
      reply?.status === "declined" && reply.sent_at === null && reply.link_last_used_at === null,
    );
    assert.deepEqual(await rpc(replyIdsRpc, event), [second]);
    assert.ok((await visitor.rpc(replyIdsRpc, event)).error);
    assert.ok((await owner.rpc(replyIdsRpc, { _event_id: randomUUID() })).error);
    stage = "header refresh updates history, names and side without replacing unsaved edits";
    const message = page.getByRole("textbox", { name: "נוסח ההודעה", exact: true });
    const unsaved = "שלום $שם פרטי, נשמח לראותכם $קישור";
    await message.fill(unsaved);
    await rpc("update_workspace_guest_details", {
      _guest_id: kept,
      _phone: "+972501000311",
      _side: "כלה",
    });
    await rpc("save_workspace_recipient_names", {
      ...event,
      _changes: [
        {
          guest_id: kept,
          expected_phone: "+972501000311",
          expected_name: null,
          first_name: "נועה",
        },
      ],
    });
    await button(page.locator("main header"), "רענון").click();
    await page.getByText(/מתאימות כעת 1 מתוך 3/).waitFor();
    await preview([kept]);
    assert.equal(await message.inputValue(), unsaved);
    await page.locator("pre").filter({ hasText: "שלום נועה," }).waitFor();
    stage = "refreshed side selects only the updated guest";
    await audience.selectOption("side");
    await page.getByRole("combobox", { name: "צד", exact: true }).selectOption("כלה");
    await preview([kept]);
    await audience.selectOption("manual");
    assert.equal(await subset.inputValue(), "not_sent");
    await preview([kept]);
    // The other groups do not have a first name for a personal greeting.
    await button(page, "נוסח כללי").click();
    await subset.selectOption("all");
    await preview(reminders);
    await audience.selectOption("not_sent");
    await review.getByText("נמצאו 2 מתוך 2 קבוצות").waitFor();
    assert.equal(await review.getByText(/משפחת גפן/).count(), 0);
    stage = "first-invitation history failure blocks selection until retry";
    const historyRoute = API_URL + "/rest/v1/rpc/" + replyIdsRpc;
    await page.route(historyRoute, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 403, json: { message: "local permission denied" } })
        : route.continue(),
    );
    await refresh();
    await page.getByText(/לא הצלחנו לבדוק הזמנות קודמות/).waitFor();
    assert.ok(await save.isDisabled());
    assert.equal(await picker.count(), 0);
    await page.unroute(historyRoute);
    await button(page, "בדקו שוב הזמנות קודמות").click();
    await review.getByText("נמצאו 2 מתוך 2 קבוצות").waitFor();
    stage = "explicit reload restores the saved manual filter and checked groups";
    await confirm(page, button(page, "טען גרסה שמורה"), true);
    await page.getByText(/מתאימות כעת 0 מתוך 2/).waitFor();
    assert.equal(await subset.inputValue(), "not_sent");
    await subset.selectOption("all");
    await preview([first, second]);
    assert.deepEqual(writes, [saveRpc, saveRpc]);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await admin.deleteUser(user.id));
    }
  }
}

try {
  for (const mobile of [false, true]) {
    const viewport = mobile ? "mobile" : "desktop";
    try {
      await exercise(mobile);
      console.log(
        "PASS campaign subset, retained filter, duplicate, reload, partial, contact, header refresh, retired public reply, history retry",
        engine,
        viewport,
      );
    } catch (error) {
      // Do not print browser request bodies, invitations or account details.
      throw Error(`${engine} ${viewport} at ${stage} (${error.name})`);
    }
  }
} finally {
  await browser.close();
}
