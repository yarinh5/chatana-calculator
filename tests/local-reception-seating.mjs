// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-reception-seating.mjs <local QA directory> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { interruptSubscriptionRefresh } from "./subscription-refresh-timeout.mjs";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, checked, account, service, chromium, webkit, cleanupAccounts } =
  localAuthFixture(false);
let owner;
const group = "משפחת גבעוני";
const assigned = "תמר שקד";
const unassigned = "ניר תבור";
const privateNote = "הערה חסויה לקבלת פנים";
const button = (root, name) => root.getByRole("button", { name, exact: true });

async function rpc(name, args) {
  return checked(await owner.rpc(name, args), name);
}
function table(number, name, x) {
  return {
    id: randomUUID(),
    number,
    name,
    x,
    y: 300,
    shape: "round",
    capacity: 8,
    rotation: 0,
    locked: false,
    notes: privateNote,
  };
}
async function saveLayout(eventId, name, tables, assignments, active) {
  const id = randomUUID();
  const [saved] = await rpc("save_seating_layout", {
    _event_id: eventId,
    _layout_id: id,
    _expected_version: null,
    _name: name,
    _activate: active,
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
      objects: [],
      tables,
      assignments,
    },
  });
  assert.equal(saved.id, id);
  return saved;
}
async function seed(userId) {
  const { id: eventId } = checked(
    await owner.from("events").select("id").eq("owner_id", userId).single(),
    "owner event",
  );
  // Service access is limited to this disposable account and its plan.
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", eventId)
      .select("event_id")
      .single(),
    "local Premium fixture",
  );
  const [guest] = await rpc("create_workspace_guest", {
    _event_id: eventId,
    _full_name: group,
    _group_size: 4,
    _notes: privateNote,
  });
  const guestId = guest.id;
  const members = checked(
    await owner
      .from("guest_members")
      .insert(
        [assigned, unassigned].map((full_name, position) => ({
          guest_id: guestId,
          full_name,
          position,
          dietary_notes: privateNote,
        })),
      )
      .select("id,full_name"),
    "guest members",
  );
  assert.equal(members.length, 2);
  const memberId = members.find((row) => row.full_name === assigned).id;
  const [rsvp] = await rpc("set_guest_rsvp_state", {
    _guest_id: guestId,
    _status: "partially_confirmed",
    _confirmed_count: 3,
    _note: privateNote,
  });
  assert.equal(rsvp.confirmed_count, 3);
  const [attendance] = await rpc("update_workspace_guest_attendance", {
    _guest_id: guestId,
    _arrived: false,
    _arrived_count: 0,
  });
  assert.equal(attendance.arrived_count, 0);
  const imports = [];
  for (const name of ["משפחת אלמוג", "משפחת כלנית"]) {
    const [contact] = await rpc("create_workspace_guest_from_contact", {
      _event_id: eventId,
      _request_id: randomUUID(),
      _full_name: name,
      _phone: "+97250100000" + imports.length,
      _group_size: 3,
    });
    imports.push(contact);
  }
  const [seated] = await rpc("create_workspace_guest", {
    _event_id: eventId,
    _full_name: "אורח יחיד",
    _group_size: 1,
  });
  const first = {
    ...table(2, "אורנים כחולים", 250),
    shape: "rectangle",
    seatsBySide: { top: 4, right: 0, bottom: 4, left: 0 },
    rotation: 90,
  };
  const second = table(8, "רקפות זהב 501", 750);
  const locked = { ...table(3, "יציע", 180), y: 120, locked: true };
  const full = { ...table(4, "מוזיקה", 450), y: 120, capacity: 1 };
  const small = { ...table(5, "מקום יחיד", 800), y: 120, capacity: 1 };
  const other = table(11, "סביונים כתומים", 500);
  const primary = await saveLayout(
    eventId,
    "אולם הגבעות",
    [first, second, locked, full, small],
    [
      { id: randomUUID(), tableId: first.id, guestId, memberId, count: 1, seatNumber: 3 },
      { id: randomUUID(), tableId: second.id, guestId, memberId: null, count: 2, seatNumber: null },
      {
        id: randomUUID(),
        tableId: full.id,
        guestId: seated.id,
        memberId: null,
        count: 1,
        seatNumber: null,
      },
    ],
    true,
  );
  const alternate = await saveLayout(
    eventId,
    "גן החלופות",
    [other],
    [{ id: randomUUID(), tableId: other.id, guestId, memberId: null, count: 4, seatNumber: null }],
    false,
  );
  const layouts = await rpc("list_seating_layouts", { _event_id: eventId });
  assert.equal(layouts.length, 2);
  assert.deepEqual(
    layouts.filter((row) => row.is_active).map((row) => row.id),
    [primary.id],
  );
  return { alternate, imports, eventId };
}

async function login(browser, mobile, email, password) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const origin = new URL(route.request().url()).origin;
    return origin === app || origin === API_URL ? route.continue() : route.abort();
  });
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|45321)\/)/, (ws) =>
    ws.close(),
  );
  const page = await context.newPage();
  if (mobile) await page.clock.install();
  try {
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(email);
    await page.locator('input[type="password"]').fill(password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
  } catch {
    throw Error("Local browser login failed");
  }
  return page;
}

async function checkScreen(page, locator) {
  assert.ok(
    await locator.evaluate((el) => el.scrollWidth <= el.clientWidth),
    "Horizontal overflow",
  );
  assert.ok(
    !(await page.locator("body").innerHTML()).includes(privateNote),
    "Private note in reception",
  );
}
async function checkQuickAssignment(page, eventId, guest, mobile) {
  const args = { _event_id: eventId };
  const layouts = () => rpc("list_seating_layouts", args);
  const guestState = () => rpc("list_workspace_guests", args);
  const responses = () => rpc("list_workspace_rsvps", args);
  const beforeGuests = await guestState();
  const beforeResponses = await responses();
  assert.equal(beforeResponses.find((row) => row.guest_id === guest.id)?.status, "not_sent");
  const [initial, alternative] = await layouts();
  assert.equal(initial.is_active, true);
  assert.equal(alternative.is_active, false);
  const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
  const card = page.getByRole("article").filter({ hasText: guest.full_name });
  const title = "שיבוץ לשולחן · " + guest.full_name;
  const open = button(card, title);
  const dialog = page.getByRole("dialog", { name: title });
  const select = dialog.getByRole("combobox");
  const count = dialog.getByRole("spinbutton");
  const save = button(dialog, "שמירת שיבוץ");
  const tableId = (number) => initial.plan.tables.find((t) => t.number === number).id;
  const option = (n) => select.getByRole("option", { name: new RegExp("^שולחן " + n + " ") });
  const write = API_URL + "/rest/v1/rpc/save_seating_layout";
  let attempts = 0;
  let hold;
  let failure;
  const lostReply = Promise.withResolvers();
  let assignedId;
  await page.route(write, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    attempts++;
    if (hold) await hold.promise;
    if (failure === "offline") return route.abort();
    if (failure === "lost-response") {
      const draft = route.request().postDataJSON();
      assignedId = draft._plan.assignments.find(
        (seat) => seat.guestId === guest.id && seat.tableId === tableId(8),
      )?.id;
      const response = await route.fetch({ maxRedirects: 0 });
      lostReply.resolve(response.status());
      await response.dispose();
      if (mobile) return; // Hold the response until the client deadline.
      return route.abort();
    }
    return route.continue();
  });
  await search.fill(guest.full_name);
  await card.getByText("טרם שובצו לשולחן").waitFor();
  await open.click();
  await checkScreen(page, dialog);
  assert.equal(await dialog.evaluate((el) => getComputedStyle(el).animationName), "none");
  assert.equal(await count.inputValue(), "3");
  assert.equal(await select.inputValue(), "", "Table selection must be explicit");
  assert.ok(await save.isDisabled());
  // isDisabled() on a native option reports the enclosing select's state.
  assert.ok(await option(3).evaluate((el) => el.disabled), "Locked table offered for assignment");
  assert.ok(await option(4).evaluate((el) => el.disabled), "Full table offered for assignment");
  assert.match(await option(5).innerText(), /מקום פנוי אחד/);
  await select.selectOption(tableId(5));
  await count.fill("2");
  assert.ok(await save.isDisabled(), "Cannot exceed the available seats");
  await select.selectOption(tableId(2));
  for (const value of ["", "0", "1.5", "4"]) {
    await count.fill(value);
    assert.ok(await save.isDisabled(), "Unexpected count accepted: " + value);
  }
  await count.fill("1");
  await dialog.getByText(/מקומות שיישארו לשיבוץ בקבוצה · 2/).waitFor();
  // Both the page banner and the dialog report the failure. Wait for the
  // dialog itself to pause, then verify the draft survives a successful retry.
  await interruptSubscriptionRefresh(page, API_URL, () =>
    dialog.getByText(/השיבוץ מושהה עד לאימות חוזר/).waitFor({ timeout: 16000 }),
  );
  assert.equal(
    await dialog.count(),
    1,
    "Subscription timeout should pause, not discard, seat selection",
  );
  assert.ok(await save.isDisabled());
  await button(dialog, "בדיקה חוזרת של המנוי").click();
  await select.waitFor({ timeout: 6000 });
  assert.equal(await select.inputValue(), tableId(2));
  assert.equal(await count.inputValue(), "1");
  assert.ok(await save.isEnabled());
  assert.equal(attempts, 0);

  // The other station changes the plan while the picker is open.
  await rpc("save_seating_layout", {
    ...args,
    _layout_id: initial.id,
    _expected_version: initial.version,
    _name: initial.name,
    _activate: false,
    _plan: {
      ...initial.plan,
      tables: initial.plan.tables.map((t) => (t.number === 2 ? { ...t, x: t.x + 5 } : t)),
    },
  });
  const [concurrent] = await layouts();
  await save.click();
  await dialog.getByText(/הסקיצה השתנתה בעמדה אחרת/).waitFor();
  assert.equal(attempts, 1);
  assert.deepEqual(await layouts(), [concurrent, alternative]);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });

  await open.click();
  await select.selectOption(tableId(2));
  await count.fill("1");
  failure = "offline";
  await save.click();
  await dialog.getByText(/לא הצלחנו לאמת את השיבוץ/).waitFor();
  assert.equal(await count.inputValue(), "1");
  assert.equal(await select.inputValue(), tableId(2));
  assert.equal(attempts, 2);
  assert.deepEqual(await layouts(), [concurrent, alternative]);

  failure = null;
  hold = Promise.withResolvers();
  const read = API_URL + "/rest/v1/rpc/list_seating_layouts*";
  const verification = Promise.withResolvers();
  try {
    const pending = page.waitForRequest((req) => req.method() === "POST" && req.url() === write);
    await save.evaluate((el) => {
      el.click();
      el.click();
    });
    await pending;
    await page.keyboard.press("Escape");
    for (const input of [select, count, save]) assert.ok(await input.isDisabled());
    // The save is acknowledged but verification hangs or the browser goes offline.
    if (mobile) {
      await page.route(read, () => verification.resolve(true), { times: 1 });
    } else await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  } finally {
    hold.resolve();
    hold = undefined;
  }
  if (mobile) {
    assert.equal(await Promise.race([verification.promise, page.waitForTimeout(5000)]), true);
    await dialog.getByText("בודקים את השיבוץ שנשמר…").waitFor();
    await page.clock.fastForward(16_000);
  }
  await dialog.waitFor({ state: "hidden", timeout: 5000 });
  await page.getByText(/השיבוץ נשמר. רעננו את הרשימה/).waitFor({ timeout: 5500 });
  assert.equal(await open.count(), 0, "Stale seating must not be editable");
  await page.getByText(/שיבוץ לא זמין/).waitFor({ timeout: 3500 });
  if (mobile) await button(page, "רענון רשימת המוזמנים").click();
  else await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await card.getByText(/1 מתוך 3 שובצו/).waitFor();
  assert.equal(attempts, 3, "Double submission");
  await open.click();
  assert.equal(await count.inputValue(), "2");
  await select.selectOption(tableId(8));
  await dialog.getByText(/הקבוצה תשב בכמה שולחנות/).waitFor();
  await checkScreen(page, dialog);
  failure = "lost-response";
  await save.click();
  assert.equal(await Promise.race([lostReply.promise, page.waitForTimeout(5000)]), 200);
  if (mobile) {
    assert.ok(await save.isDisabled());
    await page.clock.fastForward(16_000);
  }
  await dialog.waitFor({ state: "hidden", timeout: 5000 });
  await page.getByText("השיבוץ נשמר בסקיצה הפעילה", { exact: true }).waitFor({ timeout: 3000 });
  await button(card, "הצגת שולחן 8 בסקיצה").waitFor();
  assert.equal(attempts, 4, "Retried a committed write");
  await page.unroute(write);
  const [after, untouched] = await layouts();
  assert.deepEqual(untouched, alternative);
  assert.equal(after.id, initial.id);
  assert.equal(after.version, concurrent.version + 2);
  const ours = after.plan.assignments.filter((a) => a.guestId === guest.id);
  assert.equal(ours.length, 2);
  assert.equal(ours.find((a) => a.tableId === tableId(2))?.count, 1);
  assert.ok(assignedId);
  assert.equal(ours.find((a) => a.id === assignedId && a.tableId === tableId(8))?.count, 2);
  assert.deepEqual(
    {
      ...after.plan,
      assignments: after.plan.assignments.filter((a) => a.guestId !== guest.id),
    },
    concurrent.plan,
    "Existing placements, seats and geometry must stay intact",
  );
  assert.deepEqual(await guestState(), beforeGuests, "Guest, attendance or gift changed");
  assert.deepEqual(await responses(), beforeResponses, "RSVP changed");
  if (mobile)
    console.log("PASS stalled layout verification and committed seating reply, no replay");
  await page.reload();
  const enter = button(page, "מצב יום החתונה");
  await enter.or(search).first().waitFor();
  if (await enter.isVisible()) await enter.click();
  await search.fill(guest.full_name);
  await card.getByText(/הקבוצה מפוצלת/).waitFor();
  assert.equal(await open.count(), 0);
  await checkScreen(page, card);
  await search.fill(group);
}
async function checkReception(page, { eventId, imports, alternate }, mobile) {
  // Reproduce a server row cap below the page size using the real local RPC.
  const memberOffsets = [];
  await page.route(API_URL + "/rest/v1/rpc/list_workspace_guest_members*", async (route) => {
    const url = new URL(route.request().url());
    memberOffsets.push(Number(url.searchParams.get("offset")));
    url.searchParams.set("limit", "1");
    await route.continue({ url: url.href });
  });
  await page.goto(app + "/guests");
  const enter = button(page, "מצב יום החתונה");
  const card = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: group }) });
  const mapButton = button(card, "הצגת שולחן 2 בסקיצה");
  const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
  const checkSplit = async () => {
    await mapButton.waitFor();
    await card.getByText("אורנים כחולים").waitFor();
    await card.getByText("רקפות זהב 501").waitFor();
    await card.getByText("מושב 3").waitFor();
    await card.getByText("אישרו חלקית · 3 מתוך 4").waitFor();
    await card.getByText("0 מתוך 4 הגיעו").waitFor();
    assert.ok(!(await card.innerText()).includes("סביונים כתומים"));
    await checkScreen(page, card);
  };
  await enter.click();
  await checkSplit();
  // Both phones contain 501. Only the desktop run seats the first family before mobile starts.
  await search.fill("050-100");
  await page.getByRole("heading", { name: imports[0].full_name }).waitFor();
  assert.equal(await page.getByRole("article").count(), 2);
  await search.fill("שולחן רקפות זהב 501");
  await mapButton.waitFor();
  const tableGroups = await page
    .getByRole("article")
    .getByRole("heading", { level: 3 })
    .allTextContents();
  assert.deepEqual(tableGroups.sort(), (mobile ? [group, imports[0].full_name] : [group]).sort());
  for (const query of [
    "שולחן 2",
    "אורנים כחולים",
    "שולחן רקפות זהב",
    group,
    assigned,
    unassigned,
  ]) {
    // Force the group out of the results before each positive search.
    await search.fill("שולחן 999");
    await card.waitFor({ state: "hidden" });
    await search.fill(query);
    await mapButton.waitFor();
  }
  assert.ok(memberOffsets.includes(0) && memberOffsets.includes(1));
  await mapButton.click();
  const dialog = page.getByRole("dialog", { name: "שולחן 2 · אורנים כחולים" });
  await dialog.getByRole("img", { name: "סקיצת האולם · שולחן 2 מודגש" }).waitFor();
  await dialog.getByText("מושב 3 · מימין במפה").waitFor();
  await checkScreen(page, dialog);
  const layoutRpc = API_URL + "/rest/v1/rpc/list_seating_layouts*";
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route(
    layoutRpc,
    async (route) => {
      await held;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await page
      .getByRole("dialog")
      .getByText("בודקים את השיבוץ המעודכן…")
      .waitFor({ timeout: 6500 });
    assert.equal(await page.getByRole("dialog").getByRole("img").count(), 0);
    assert.equal(
      await page
        .getByRole("dialog")
        .getByText(/מושב 3/)
        .count(),
      0,
    );
  } finally {
    release();
  }
  await dialog.getByRole("img", { name: "סקיצת האולם · שולחן 2 מודגש" }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.reload();
  await enter.or(search).first().waitFor();
  if (await enter.isVisible()) await enter.click();
  await checkSplit();
  await checkScreen(page, page.locator("html"));

  await checkQuickAssignment(page, eventId, imports[Number(mobile)], mobile);
  await checkSplit();
  await search.fill("");
  await button(card, "הגעה חלקית / מתנה").click();
  const giftAmount = card.getByLabel("סכום מתנה");
  await giftAmount.fill("127");
  const checkIn = button(card, "סמן את כל קבוצת " + group + " כהגיעה");
  if (mobile) await checkIn.tap();
  else await checkIn.click();
  await card.getByText("4 מתוך 4 הגיעו").waitFor({ timeout: 5000 });
  await card.getByText("אישרו חלקית · 3 מתוך 4").waitFor();
  await card.getByText("מושב 3").waitFor();
  await card.getByText(/הקבוצה מפוצלת/).waitFor();
  await mapButton.click();
  await dialog.getByRole("img", { name: "סקיצת האולם · שולחן 2 מודגש" }).waitFor();
  await checkScreen(page, dialog);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await giftAmount.inputValue(), "127");
  const savedGuest = (await rpc("list_workspace_guests", { _event_id: eventId })).find(
    (g) => g.full_name === group,
  );
  assert.equal(savedGuest.arrived_count, 4);
  assert.equal(savedGuest.gift_amount, 0, "Check-in never writes an unfinished gift");
  await search.fill("אורח יחיד");
  await card.waitFor({ state: "hidden" });
  const back = button(page, "חזרה לעריכה");
  await back.waitFor({ timeout: 4000 });
  const other = page
    .getByRole("article")
    .filter({ has: page.getByRole("heading", { name: "אורח יחיד" }) });
  const attempts = [];
  const monitor = (r) => {
    if (r.url().includes("/rpc/set_workspace_guest_reception") && r.method() === "POST")
      attempts.push(r);
  };
  const reject = async (dialog) => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  };
  const prompts = [];
  page.on("request", monitor);
  page.on("dialog", reject);
  try {
    for (const target of [
      button(other, "הגעה חלקית / מתנה"),
      button(other, "סמן את כל קבוצת אורח יחיד כהגיעה"),
      page.getByRole("link", { name: "סקיצת אולם", exact: true }),
    ]) {
      if (mobile) await target.tap();
      else await target.click();
      await back.waitFor({ timeout: 4000 });
    }
  } finally {
    page.off("dialog", reject);
    page.off("request", monitor);
  }
  assert.equal(attempts.length, 0);
  assert.equal(prompts.length, 3);
  assert.ok(prompts.every((message) => message.includes(group) && !message.includes("127")));
  await back.click();
  await page.waitForFunction(() => document.activeElement?.tagName === "ARTICLE", null, {
    timeout: 4000,
  });
  assert.equal(await search.inputValue(), "");
  assert.ok(await card.evaluate((el) => document.activeElement === el));
  assert.equal(await giftAmount.inputValue(), "127");
  const discarded = [];
  page.once("dialog", async (d) => {
    discarded.push(d.message());
    await d.accept();
  });
  await button(card, "סגור פרטים").click();
  await card.waitFor({ state: "hidden", timeout: 4000 });
  assert.equal(discarded.length, 1);
  await search.fill("שולחן 2");
  await button(card, "סמן את קבוצת " + group + " כלא הגיעה").click();
  await checkSplit();
  assert.equal(await giftAmount.inputValue(), "0");
  await button(card, "סגור פרטים").click();
  // The next checks change or remove the layout, so find the family independently of its table.
  await search.fill(group);
  if (mobile) {
    // The navigation may wrap to several rows on phones. The search must still
    // receive taps at the bottom of the list with a reduced viewport.
    await page.setViewportSize({ width: 390, height: 540 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForFunction(() => window.scrollY > 0);
    assert.ok(
      await search.evaluate((input) => {
        const rect = input.getBoundingClientRect();
        return (
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === input
        );
      }),
      "Search hidden under navigation",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await mapButton.click();
    await dialog.getByRole("img").waitFor();
    assert.equal(
      await rpc("activate_seating_layout", {
        _layout_id: alternate.id,
        _expected_version: alternate.version,
      }),
      true,
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const openMap = page.getByRole("dialog");
    await openMap.getByText(/השיבוץ שנבחר אינו זמין/).waitFor({ timeout: 6500 });
    assert.equal(await openMap.getByRole("img").count(), 0);
    assert.doesNotMatch(await openMap.innerText(), /אורנים כחולים/);
    await page.keyboard.press("Escape");
    await openMap.waitFor({ state: "hidden" });
    await button(page, "רענון רשימת המוזמנים").click();
    await card.getByText("סביונים כתומים").waitFor();
    assert.doesNotMatch(await card.innerText(), /אורנים כחולים|רקפות זהב|מושב 3/);
    assert.equal(await mapButton.count(), 0);
    await search.fill("שולחן 2");
    await card.waitFor({ state: "hidden" });
    await search.fill("שולחן 11");
    await button(card, "הצגת שולחן 11 בסקיצה").waitFor();
    await checkScreen(page, card);
    await button(card, "הגעה חלקית / מתנה").click();
    await card.getByLabel("מספר אנשים שהגיעו").fill("2");
    await button(card, "שמור הגעה חלקית").click();
    await card.getByText("2 מתוך 4 הגיעו").waitFor();
    await button(page, "רענון רשימת המוזמנים").click();
    await page.getByText(/הרשימה עודכנה/).waitFor();
    await card.getByText("2 מתוך 4 הגיעו").waitFor();
    await card.getByText("אישרו חלקית · 3 מתוך 4").waitFor();
  } else {
    const refresh = button(page, "רענון רשימת המוזמנים");
    await page.route(layoutRpc, (route) =>
      route.fulfill({ status: 403, json: { message: "Test denied" } }),
    );
    await refresh.click();
    await page.getByText(/חלק מנתוני הקבלה לא התרעננו/).waitFor();
    assert.equal(await mapButton.count(), 0);
    assert.doesNotMatch(await card.innerText(), /אורנים כחולים|רקפות זהב|מושב 3/);
    await search.fill("שולחן 2");
    await card.waitFor({ state: "hidden", timeout: 4000 });
    await search.fill("#501");
    assert.equal(await page.getByRole("article").count(), 0);
    await search.fill(group);
    await page.unroute(layoutRpc);
    await refresh.click();
    await checkSplit();
  }
}

const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
try {
  const { email, password, client, id } = await account();
  owner = client;
  const fixture = await seed(id);
  for (const mobile of [false, true]) {
    const page = await login(browser, mobile, email, password);
    await checkReception(page, fixture, mobile);
    await page.context().close();
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
console.log(
  "PASS desktop and mobile reception, member pagination, contact seating, conflict and lost reply, RSVP, partial arrival, map refresh, replacement and recovery",
);
