// node tests/local-seating-personalize.mjs <sync QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Use the isolated sync QA stack");
const { app, API_URL, account, checked, chromium, webkit, service, cleanupAccounts } =
  localAuthFixture(false);
const family = "משפחת אורן";
const first = "יעל אורן";
const second = "מיכל אורן";
let stage;

async function seed() {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const scope = { _event_id: event_id };
  const [result] = await owner.rpc("import_workspace_contacts", {
    ...scope,
    _contacts: [
      {
        ...scope,
        _request_id: randomUUID(),
        _phone: "+12025550107",
        _full_name: family,
        _first_name: "יעל",
        _group_size: 3,
      },
    ],
  });
  assert.equal(result.outcome, "created");
  const guestId = result.imported_guest_id;
  await owner.rpc("set_guest_rsvp_state", { _guest_id: guestId, _status: "confirmed" });
  const readReplies = () => owner.rpc("list_workspace_rsvps", scope);
  const addMember = async (full_name, position) =>
    checked(
      await owner.client
        .from("guest_members")
        .insert({ guest_id: guestId, full_name, position })
        .select("id")
        .single(),
      "add local member",
    ).id;
  const tableId = randomUUID();
  const block = { id: randomUUID(), tableId, guestId, count: 2, memberId: null, seatNumber: null };
  const personal = {
    ...block,
    id: randomUUID(),
    count: 1,
    memberId: await addMember(first, 0),
    seatNumber: 1,
  };
  await owner.rpc("save_seating_layout", {
    ...scope,
    _layout_id: randomUUID(),
    _expected_version: null,
    _activate: true,
    _name: "קבלת פנים",
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, shape: "rectangle", unit: "m" },
      objects: [],
      tables: [
        {
          id: tableId,
          number: 7,
          name: "",
          shape: "round",
          capacity: 3,
          x: 500,
          y: 310,
          rotation: 0,
        },
      ],
      assignments: [personal, block],
    },
  });
  // The family supplied another name only after all three places were taken.
  const memberId = await addMember(second, 1);
  const readPlan = async () => {
    const layouts = await owner.rpc("list_seating_layouts", scope);
    assert.equal(layouts.length, 1);
    assert.ok(layouts[0].is_active);
    return layouts[0];
  };
  const initial = await readPlan();
  const answers = await readReplies();
  assert.equal(answers[0].confirmed_count, 3);
  return {
    owner,
    event_id,
    memberId,
    async verify(saved) {
      const layout = await readPlan();
      assert.deepEqual(await readReplies(), answers);
      if (!saved) return assert.deepEqual(layout, initial);
      assert.equal(layout.id, initial.id);
      assert.equal(layout.version, initial.version + 1);
      assert.deepEqual(layout.plan.tables, initial.plan.tables);
      const seats = layout.plan.assignments;
      assert.equal(seats.length, 3);
      assert.ok(
        seats.every((row) => row.tableId === tableId && row.guestId === guestId && row.count === 1),
      );
      assert.deepEqual(
        seats.find((row) => row.memberId === personal.memberId),
        personal,
      );
      assert.equal(seats.find((row) => row.memberId === memberId)?.seatNumber, 2);
      assert.equal(seats.find((row) => row.memberId === null)?.seatNumber, null);
    },
  };
}

async function exercise(browser, mobile) {
  stage = "full table, confirmed family and late member";
  const data = await seed();
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    const writes = [];
    await context.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL) return route.abort();
      if (
        pathname.startsWith("/rest/") &&
        !["GET", "HEAD", "OPTIONS"].includes(request.method()) &&
        !/^\/rest\/v1\/rpc\/(list|get|can|has|is)_/.test(pathname)
      )
        writes.push(pathname);
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const button = (name, root = page) => root.getByRole("button", { name, exact: true });
    const table = page.getByRole("button", { name: /^שולחן 7, 3 מתוך 3 מקומות/ });
    const list = page.getByRole("list", { name: "שיבוצים לשולחן" });
    const member = page.getByLabel("שם למקום קיים · " + family, { exact: true });
    const block = list.locator("li").filter({ has: member });
    const choose = button("שיוך שם למקום", block);
    const seat = list.getByLabel("מושב עבור " + second, { exact: true });
    const open = async () => {
      if (mobile) await table.tap();
      else await table.press("Enter");
      await list.getByText(/יעל אורן.*מושב 1/).waitFor();
    };
    const close = async () => {
      if (mobile) await button("סגור", page.locator("aside[role=dialog]")).click();
      await table.waitFor();
    };
    stage = "local login and full seating";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(data.owner.email);
    await page.locator('input[type="password"]').fill(data.owner.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/seating");
    await page
      .getByRole("region", { name: "התאמת הושבה לאישורי הגעה" })
      .getByText("0 אישרו הגעה וטרם שובצו", { exact: true })
      .waitFor();
    await open();

    stage = "only the unseated member is available in the existing block";
    await block.getByText(/משפחת אורן.*2 מקומות/).waitFor();
    assert.deepEqual(
      await member
        .locator("option")
        .evaluateAll((options) => options.map((o) => o.value).filter(Boolean)),
      [data.memberId],
    );
    assert.equal(await seat.count(), 0);
    assert.ok(
      await list.evaluate(
        (el) => getComputedStyle(el).direction === "rtl" && el.scrollWidth <= el.clientWidth,
      ),
    );
    stage = "number one place from a full family block, undo without freeing any seats";
    const groupSeat = list.getByLabel("מושב לאחד מבני הקבוצה " + family, { exact: true });
    await groupSeat.waitFor({ timeout: 4000 });
    assert.equal(await groupSeat.locator('option[value="1"]:enabled').count(), 0);
    await groupSeat.selectOption("3");
    await list.getByText(/משפחת אורן.*1 מקום.*מושב 3/).waitFor();
    assert.equal(await list.getByRole("listitem").count(), 3);
    await close();
    await button("בטל פעולה").click();
    await open();
    await block.getByText(/משפחת אורן.*2 מקומות/).waitFor();
    assert.equal(await groupSeat.inputValue(), "");
    assert.deepEqual(writes, []);

    stage = "apply a name to a place in the restored family block";
    await member.selectOption(data.memberId);
    if (mobile) await choose.tap();
    else await choose.click();
    await seat.waitFor();
    await list.getByText(/משפחת אורן.*1 מקום/).waitFor();
    await close();

    stage = "one undo restores both anonymous places, redo leaves table full";
    await button("בטל פעולה").click();
    await open();
    await block.getByText(/משפחת אורן.*2 מקומות/).waitFor();
    assert.equal(await seat.count(), 0);
    await close();
    await button("בצע שוב").click();
    await open();
    await seat.waitFor();
    assert.equal(await seat.locator('option[value="1"]:enabled').count(), 0);
    await seat.selectOption("2");
    await list.getByText(/מיכל אורן.*מושב 2/).waitFor();
    stage = "clearing only the name keeps the numbered seat for the same group";
    const named = list
      .locator("li")
      .filter({ has: page.getByLabel("מושב עבור " + second, { exact: true }) });
    assert.equal(await named.count(), 1);
    const reservedId = await named.getAttribute("data-seating-assignment");
    assert.ok(reservedId);
    await button("הסרת השם בלבד", named).click();
    stage = "the family still holds seat two";
    const reserved = list.locator(`li[data-seating-assignment="${reservedId}"]`);
    const other = list
      .locator(`li:not([data-seating-assignment="${reservedId}"])`)
      .getByLabel("מושב עבור " + family, { exact: true });
    assert.equal(await other.inputValue(), "");
    assert.equal(await other.locator('option[value="2"]:enabled').count(), 0);
    const renamed = reserved.getByLabel("שם למקום קיים · " + family, { exact: true });
    await renamed.waitFor();
    assert.equal(await seat.count(), 0);
    assert.equal(
      await reserved.getByLabel("מושב עבור " + family, { exact: true }).inputValue(),
      "2",
    );
    assert.equal(
      await list
        .getByLabel("מושב עבור " + first, { exact: true })
        .locator('option[value="2"]:enabled')
        .count(),
      0,
    );
    stage = "put the name back on the original numbered place";
    await renamed.selectOption(data.memberId);
    await button("שיוך שם למקום", reserved).click();
    assert.equal(await seat.inputValue(), "2");
    await list.getByText(/מיכל אורן.*מושב 2/).waitFor();
    await close();
    await data.verify(false);
    assert.deepEqual(writes, []);

    stage = "one explicit save, three seats and no RSVP change";
    await button("שמור סקיצה").click();
    await page.getByText("הסקיצה נשמרה בסביבת העבודה.", { exact: true }).waitFor();
    await data.verify(true);
    assert.deepEqual(writes, ["/rest/v1/rpc/save_seating_layout"]);

    stage = "local Premium reception search by newly seated member";
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: "premium",
          premium_started_at: new Date().toISOString(),
          premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
        })
        .eq("event_id", data.event_id)
        .select("event_id")
        .single(),
      "local reception",
    );
    await page.goto(app + "/guests");
    await button("מצב יום החתונה").click();
    const card = page.getByRole("article").filter({
      has: page.getByRole("heading", { name: family, exact: true }),
    });
    await page.getByRole("textbox", { name: /חיפוש מהיר/ }).fill(second);
    await card.getByText("בקבוצה · " + second, { exact: true }).waitFor();
    await card.getByText("אישרו · 3 מתוך 3", { exact: true }).waitFor();
    await card.getByText("0 מתוך 3 הגיעו").waitFor();
    await card.getByText(/3 מקומות לקבוצה.*תפוסת השולחן 3 מתוך 3/).waitFor();
    await card.getByText("יעל אורן · מושב 1", { exact: true }).waitFor();
    await card.getByText("מיכל אורן · מושב 2", { exact: true }).waitFor();
    await button("הצגת שולחן 7 בסקיצה", card).click();
    await page.getByRole("img", { name: "סקיצת האולם · שולחן 7 מודגש" }).waitFor();
    assert.deepEqual(writes, ["/rest/v1/rpc/save_seating_layout"]);
    await data.verify(true);
  } finally {
    await context.close();
  }
}

const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
try {
  for (const mobile of [false, true]) {
    const variant = browser.browserType().name() + (mobile ? " mobile" : " desktop");
    try {
      await exercise(browser, mobile);
      console.log(
        "PASS full table, member assignment, undo/redo, seat 2, RSVP and reception",
        variant,
      );
    } catch (error) {
      throw Error(variant + " failed at " + stage + " (" + error.name + ")");
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
