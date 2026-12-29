// Start tests/local-browser-qa.mjs first. Use only wedding-os-qa with the local Auth fixture.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, ANON_KEY, chromium, account, checked, cleanupAccounts } =
  localAuthFixture(false);
const browser = await chromium.launch();
async function run(mobile) {
  const owner = await account();
  const peer = await account();
  const { id: event } = checked(
    await owner.client.from("events").select("id").eq("owner_id", owner.id).single(),
    "event",
  );
  const [invitation] = await owner.rpc("create_event_invitation", {
    _event_id: event,
    _email: peer.email,
    _role: "editor",
  });
  const [member] = await peer.rpc("accept_event_invitation", { _token: invitation.token });
  assert.equal(member.event_id, event);
  const [guest] = await owner.rpc("create_workspace_guest", {
    _event_id: event,
    _full_name: "QA family",
    _group_size: 2,
  });
  const rows = () => peer.rpc("list_seating_layouts", { _event_id: event });
  const read = async (id) => (await rows()).find((row) => row.id === id);
  const write = (id, name, plan, version = null) =>
    peer.rpc("save_seating_layout", {
      _event_id: event,
      _layout_id: id,
      _name: name,
      _plan: plan,
      _expected_version: version,
      _activate: false,
    });
  const floorTable = {
    id: randomUUID(),
    number: 7,
    name: "משפחה",
    shape: "round",
    capacity: 8,
    x: 400,
    y: 300,
    rotation: 0,
    locked: false,
  };
  const reserved = {
    id: randomUUID(),
    tableId: floorTable.id,
    guestId: guest.id,
    memberId: null,
    seatNumber: null,
    count: 2,
  };
  const floor = {
    hall: { widthMeters: 20, lengthMeters: 13, shape: "rectangle", unit: "m" },
    tables: [floorTable],
    objects: [],
    assignments: [reserved],
  };
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  try {
    await ctx.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    await ctx.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.name));
    const btn = (name) => page.getByRole("button", { name, exact: true });
    const controls = page.getByRole("region", { name: "חלופות סקיצה" });
    const choice = controls.getByRole("combobox");
    const input = controls.getByRole("textbox", { name: "שם הסקיצה" });
    const save = btn("שמור סקיצה");
    const waitEditable = () => controls.locator("input:enabled").waitFor();
    const activate = btn("סמן כפעילה");
    const rpc = API_URL + "/rest/v1/rpc/save_seating_layout";
    const writes = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url() === rpc) writes.push(req.postDataJSON());
    });
    async function saveOnce() {
      const request = page.waitForRequest((req) => req.method() === "POST" && req.url() === rpc);
      await save.click();
      await request;
      await waitEditable();
    }
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await btn("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/seating");
    await waitEditable();
    const draft = await choice.inputValue();
    assert.equal((await rows()).length, 0);
    const unsaved = page.getByText(/יש שינויים שטרם נשמרו/);
    assert.equal(await unsaved.count(), 0, "An untouched empty hall is not a pending change");
    await page.getByText(/^עדיין אין סקיצה שמורה לאירוע/).waitFor();
    const initialName = await input.inputValue();
    await input.fill("ראשית");
    await unsaved.waitFor();
    await input.fill(initialName);
    await page.getByText(/^עדיין אין סקיצה שמורה לאירוע/).waitFor();
    assert.equal(writes.length, 0);
    await input.fill("אולם שני");
    await btn("שולחן עגול").click();
    await unsaved.waitFor();

    // An editor saves the first plan after this browser has already loaded an empty workspace.
    const first = randomUUID();
    await write(first, "עמדת קבלה", floor);
    const original = await read(first);
    assert.ok(original.is_active);
    await saveOnce();
    await page.getByText(/^הסקיצה נטענה מהאירוע/).waitFor();
    const race = await read(first);
    console.log("First plan after another ordinary save", {
      active: race.is_active,
      version: race.version,
      requestedActivation: writes.at(-1)._activate,
    });

    // Commit a new plan, drop its response, then change it from the editor's session.
    await btn("שכפל חלופה").click();
    const third = await choice.inputValue();
    await input.fill("חלופה שלי");
    const lost = async (afterCommit) => {
      await page.route(
        rpc,
        async (route) => {
          const response = await route.fetch({ maxRedirects: 0 });
          assert.equal(response.status(), 200);
          if (afterCommit) await afterCommit();
          await route.abort();
        },
        { times: 1 },
      );
    };
    await lost(async () => {
      const other = await read(third);
      await write(third, "חלופה של עורך נוסף", floor, other.version);
    });
    await saveOnce();
    const remote = await read(third);
    assert.equal(remote.version, 2);
    assert.equal(await input.inputValue(), "חלופה שלי");
    const conflictedButtons = [save, activate, btn("מחק חלופה")];
    for (const action of conflictedButtons) assert.equal(await action.isDisabled(), true);
    const afterRetry = await read(third);
    console.log("Remote plan after lost reply and conflict", {
      version: afterRetry.version,
      assignmentCount: afterRetry.plan.assignments.length,
    });
    assert.deepEqual(race, original, "Ordinary save replaced the active seating plan");
    assert.deepEqual(
      afterRetry,
      remote,
      "Lost reply allowed overwrite of another editor's changes",
    );
    assert.equal(await choice.locator("option").count(), 3);
    assert.equal(await input.inputValue(), "חלופה שלי");
    await page
      .getByText(/שכפלו.*חלופה/)
      .first()
      .waitFor();
    await btn("שכפל חלופה").click();
    const copy = await choice.inputValue();
    assert.notEqual(copy, third);
    await lost();
    await saveOnce();
    await page.getByText(/השמירה אומתה מול הסקיצה בשרת/).waitFor();
    assert.ok(await save.isDisabled());
    assert.equal((await read(copy)).name, "חלופה שלי עותק");
    assert.equal(await choice.locator("option").count(), 4);
    assert.deepEqual(await read(third), remote);

    // Switching active alternatives advances metadata even on a dirty previous plan.
    await choice.selectOption(first);
    await input.fill("עמדת קבלה מעודכנת");
    // A family changes its reply while the organizer is editing this two-seat layout.
    const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: guest.id });
    const summary = page.getByRole("region", { name: "התאמת הושבה לאישורי הגעה" });
    const refreshGuests = btn("רענון נתוני מוזמנים");
    const beforeReplies = writes.length;
    for (const count of [1, 0, 2]) {
      const reply = await fetch(API_URL + "/rest/v1/rpc/submit_public_rsvp", {
        method: "POST",
        headers: { apikey: ANON_KEY, "Content-Type": "application/json" },
        redirect: "error",
        body: JSON.stringify({ _token: token, _confirmed_count: count }),
      });
      assert.equal(reply.ok, true, "Anonymous local RSVP submission");
      assert.equal((await reply.json())[0].confirmed_count, count);
      await refreshGuests.click();
      if (count < 2) {
        await summary.getByText(`QA family: 2 שובצו, ${count} אישרו`, { exact: false }).waitFor();
      } else {
        await summary.getByText("0 אישרו הגעה וטרם שובצו", { exact: true }).waitFor();
        await summary.getByRole("alert").waitFor({ state: "detached" });
      }
      assert.equal(await input.inputValue(), "עמדת קבלה מעודכנת");
      assert.equal(writes.length, beforeReplies);
    }
    // Simulate an RSVP response from a different group size during an independent refetch.
    await page.route(
      API_URL + "/rest/v1/rpc/list_workspace_rsvps*",
      async (route) => {
        const response = await route.fetch({ maxRedirects: 0 });
        const [answer] = await response.json();
        await route.fulfill({ response, json: [{ ...answer, group_size: 1, confirmed_count: 1 }] });
      },
      { times: 1 },
    );
    await refreshGuests.click();
    await summary.getByText(/עדיין אין ספירה מלאה/).waitFor();
    assert.equal(await summary.getByRole("alert").count(), 0);
    await btn("רענון מוזמנים ואישורים").click();
    await summary.getByText("0 אישרו הגעה וטרם שובצו", { exact: true }).waitFor();
    assert.equal(await input.inputValue(), "עמדת קבלה מעודכנת");
    assert.equal(writes.length, beforeReplies);
    assert.deepEqual((await read(first)).plan, original.plan);
    console.log(
      "PASS public reply 1 → 0 → 2, snapshot mismatch, preserved draft and assigned seats",
    );
    await choice.selectOption(draft);
    const listRpc = API_URL + "/rest/v1/rpc/list_seating_layouts";
    if (mobile) await page.route(listRpc, (route) => route.abort(), { times: 1 });
    await activate.click();
    if (mobile) {
      const error = page.getByRole("alert").filter({ hasText: /לא הצלחנו לאמת איזו חלופה פעילה/ });
      await error.waitFor();
      assert.equal((await read(draft)).is_active, true);
      const warnings = [];
      page.on("dialog", async (d) => {
        warnings.push(d.type());
        await d.dismiss();
      });
      await error.getByRole("button").click();
      assert.deepEqual(warnings, [], "Recovering an active layout must not force discarding edits");
      await waitEditable();
      assert.equal(await choice.inputValue(), draft);
      assert.equal(await activate.isDisabled(), true);
    } else await page.getByText("החלופה הפעילה עודכנה.", { exact: true }).waitFor();
    assert.equal((await read(draft)).is_active, true);
    await choice.selectOption(first);
    assert.equal(await input.inputValue(), "עמדת קבלה מעודכנת");
    const previous = await read(first);
    assert.equal(previous.version, 2);
    const attempts = writes.length;
    await lost();
    await saveOnce();
    assert.equal(writes.length, attempts + 1);
    assert.equal(writes.at(-1)._expected_version, previous.version);
    assert.ok(await save.isDisabled(), "Saved layout should be verified after a dropped response");
    const updated = await read(first);
    assert.equal(updated.version, 3);
    assert.equal(updated.is_active, false);
    assert.equal(updated.name, "עמדת קבלה מעודכנת");
    assert.deepEqual(updated.plan, original.plan);
    assert.equal((await read(draft)).is_active, true);
    assert.equal((await rows()).filter((item) => item.is_active).length, 1);
    // Saving an edited alternative can also request activation explicitly.
    await choice.selectOption(copy);
    await input.fill("קבלת פנים סופית");
    const priorCount = writes.length;
    await lost();
    await activate.click();
    await choice
      .getByRole("option", { name: "קבלת פנים סופית · פעילה", exact: true })
      .waitFor({ state: "attached" });
    assert.equal(writes.length, priorCount + 1);
    assert.equal(writes.at(-1)._activate, true);
    assert.equal((await read(copy)).is_active, true);
    assert.deepEqual((await read(first)).plan, original.plan);
    assert.deepEqual(await read(third), remote);
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.dir === "rtl" &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    assert.deepEqual(errors, []);
    console.log(
      "PASS",
      mobile ? "mobile" : "desktop",
      "two editors, preserved reception plan, explicit activation, dirty draft, duplicate prevention and lost update reply",
    );
  } finally {
    await ctx.close();
  }
}
try {
  for (const mobile of [false, true]) await run(mobile);
} finally {
  await browser.close();
  await cleanupAccounts();
}
