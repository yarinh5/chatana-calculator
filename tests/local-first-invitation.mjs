// Run with tests/local-browser-qa.mjs on the isolated wedding-os-qa-sync stack.
// node tests/local-first-invitation.mjs <stack directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, app, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
assert.equal(API_URL, "http://127.0.0.1:45321");
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
let stage;

async function exercise(mobile) {
  stage = "test workspace";
  const owner = await account();
  const manager = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const event = { _event_id: event_id };
  const [invite] = await owner.rpc("create_event_invitation", {
    ...event,
    _role: "guest_manager",
    _email: manager.email,
  });
  await manager.rpc("accept_event_invitation", { _token: invite.token });
  const member = (await owner.rpc("list_workspace_members", event)).find(
    (row) => row.user_id === manager.id,
  );
  const names = ["רות", "יעל", "עמית", "נועם"];
  const imported = await owner.rpc("import_workspace_contacts", {
    ...event,
    _contacts: names.map((name, i) => ({
      ...event,
      _request_id: randomUUID(),
      _full_name: "QA " + i,
      _first_name: name,
      _group_size: 2,
      _phone: "+1202555011" + (i + 1),
    })),
  });
  assert.equal(imported.length, 4);
  const ids = imported
    .sort((a, b) => a.input_index - b.input_index)
    .map((row) => row.imported_guest_id);
  const [answered, opened, manual, contacted] = ids;
  const template = "שלום $שם_פרטי, נשמח לראותכם $קישור";
  await owner.rpc("save_workspace_rsvp_campaign_draft", {
    ...event,
    _expected_version: null,
    _draft: {
      selectionKind: "manual_not_sent",
      manualGuestIds: ids,
      side: "משותף",
      category: "",
      senderSource: "couple",
      template,
    },
  });
  const [original] = await owner.rpc("get_workspace_rsvp_campaign_draft", event);
  assert.equal(original.version, 1);
  // The RPC preserves the input order. The UI only sorts IDs when comparing drafts.
  assert.deepEqual(original.draft.manualGuestIds, ids);

  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  await page.clock.install();
  let writes = 0;
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
  await context.route("**/*", (route) => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (origin === app) return route.continue();
    if (origin !== API_URL) return route.abort();
    if (
      pathname.startsWith("/functions/") ||
      (pathname.startsWith("/rest/v1/") &&
        !["GET", "HEAD", "OPTIONS"].includes(req.method()) &&
        !/^\/rest\/v1\/rpc\/(get|list|has|is|can)_/.test(pathname))
    ) {
      writes++;
      return route.abort();
    }
    return route.continue();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const picker = page.getByLabel("תצוגה מקדימה לפי קבוצת הזמנה");
  const verify = async (current) => {
    await page.getByText(new RegExp("מתאימות כעת " + current.length + " מתוך 4")).waitFor();
    const choices = await picker
      .locator("option")
      .evaluateAll((rows) => rows.map((row) => row.value));
    assert.deepEqual(choices.sort(), [...current].sort());
    assert.ok(
      await page.getByRole("radio", { name: /מספר WhatsApp Business של הזוג/ }).isChecked(),
    );
    for (const id of current) {
      await picker.selectOption(id);
      await page
        .locator("pre")
        .filter({ hasText: "שלום " + names[ids.indexOf(id)] + "," })
        .waitFor();
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  };
  try {
    stage = "open shared first invitation";
    await page.goto(app + "/login");
    await page.locator("input[type=email]").fill(manager.email);
    await page.locator("input[type=password]").fill(manager.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    const workspace = page.getByRole("combobox", { name: "בחירת Workspace" });
    await workspace.selectOption(event_id);
    await page.goto(app + "/rsvp");
    await button("טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").click();
    await verify(ids);
    stage = "open, record by hand, contact and reply on separate groups";
    const visitor = createClient(API_URL, ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: (u, i) => fetch(u, { ...i, redirect: "error" }) },
    });
    const issue = async (guestId) =>
      (await owner.rpc("issue_guest_rsvp_link", { _guest_id: guestId }))[0].token;
    const viewed = await issue(opened);
    const replied = await issue(answered);
    assert.equal(
      checked(await visitor.rpc("get_public_rsvp", { _token: viewed }), "open only").length,
      1,
    );
    await owner.rpc("set_guest_rsvp_state", { _guest_id: manual, _status: "declined" });
    await owner.rpc("mark_guest_rsvp_contact", { _guest_id: contacted, _contact_type: "contact" });
    checked(
      await visitor.rpc("submit_public_rsvp_if_current", {
        _token: replied,
        _confirmed_count: 1,
        _expected: {
          group_size: 2,
          status: null,
          confirmed_count: null,
          note: null,
          dietary_notes: null,
          rsvp_collect_dietary: false,
        },
      }),
      "public reply",
    );
    await issue(answered);
    stage = "refresh after link replacement";
    await button("רענן נמענים וקטגוריות לפני בדיקת הקמפיין").click();
    await verify([opened, manual]);
    assert.ok(await button("שמור טיוטה").isDisabled());

    stage = "view only after role change";
    await owner.rpc("update_event_member_role", { _member_id: member.member_id, _role: "viewer" });
    await page.clock.fastForward(61_000);
    await page.getByText(/הטיוטה זמינה לצפייה/).waitFor();
    await page
      .locator("dl div")
      .filter({ hasText: "קבוצות תואמות כעת" })
      .locator("dd")
      .filter({ hasText: /^2$/ })
      .waitFor();
    assert.equal(await button("שמור טיוטה").count(), 0);
    assert.equal(await picker.count(), 0);
    stage = "removed member returns to own event";
    await owner.rpc("remove_event_member", { _member_id: member.member_id });
    await page.clock.fastForward(61_000);
    await workspace.waitFor({ state: "detached" });
    await button("טיוטת הודעה לקבוצות הזמנה · תצוגה מקדימה בלבד").waitFor();
    await page.getByText("אין קבוצות להזמנה שתואמות לחיפוש.", { exact: true }).first().waitFor();
    assert.equal(await page.getByText(template, { exact: true }).count(), 0);
    stage = "revoked manager cannot read reply history";
    const denied = await manager.client.rpc("list_workspace_rsvp_link_reply_ids", event);
    assert.equal(denied.error?.code, "42501");
    stage = "saved draft unchanged";
    const [saved] = await owner.rpc("get_workspace_rsvp_campaign_draft", event);
    assert.deepEqual(saved, original);
    stage = "no browser mutations or sends";
    assert.equal(writes, 0);
    console.log(
      "PASS first-invitation audience, greetings, rotated reply, viewer and removed member",
      mobile ? "mobile" : "desktop",
    );
  } finally {
    await context.close();
  }
}

try {
  for (const mobile of [false, true]) await exercise(mobile);
} catch (err) {
  throw Error("Local campaign check failed at " + stage + " (" + err.name + ")");
} finally {
  await browser.close();
  await cleanupAccounts();
}
