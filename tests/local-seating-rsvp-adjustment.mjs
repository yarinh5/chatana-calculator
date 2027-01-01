// Start tests/local-browser-qa.mjs on wedding-os-qa, then run:
// node tests/local-seating-rsvp-adjustment.mjs <qa-directory> [Playwright package root] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, checked, chromium, webkit, service, cleanupAccounts } =
  localAuthFixture(false);
const family = "משפחת אלון";
const memberName = "יעל אלון";
let stage;

async function fixture() {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const args = { _event_id: event_id };
  const createGroup = async (name, size) => {
    const [{ id }] = await owner.rpc("create_workspace_guest", {
      ...args,
      _full_name: name,
      _group_size: size,
    });
    const [reply] = await owner.rpc("set_guest_rsvp_state", {
      _guest_id: id,
      _status: "confirmed",
    });
    assert.equal(reply.confirmed_count, size);
    return id;
  };
  const guestId = await createGroup(family, 5);
  const other = await createGroup("אורח נוסף", 1);
  const { id: memberId } = checked(
    await owner.client
      .from("guest_members")
      .insert({ guest_id: guestId, full_name: memberName, position: 0 })
      .select("id")
      .single(),
    "named seat",
  );
  const tables = [7, 8, 9, 10].map((number, i) => ({
    id: randomUUID(),
    number,
    name: "",
    shape: "round",
    capacity: number === 10 ? 1 : number === 8 ? 101 : 8,
    x: 250 + (i % 2) * 500,
    y: i < 2 ? 160 : 490,
    rotation: 0,
    locked: number === 9,
  }));
  const [source, target, locked, full] = tables;
  const block = {
    id: randomUUID(),
    tableId: source.id,
    guestId,
    count: 4,
    memberId: null,
    seatNumber: null,
  };
  const personal = { ...block, id: randomUUID(), count: 1, memberId, seatNumber: 1 };
  const unrelated = { ...block, id: randomUUID(), count: 1, tableId: full.id, guestId: other };
  await owner.rpc("save_seating_layout", {
    ...args,
    _layout_id: randomUUID(),
    _name: "קבלת פנים",
    _activate: true,
    _expected_version: null,
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, shape: "rectangle", unit: "m" },
      tables,
      objects: [],
      assignments: [personal, block, unrelated],
    },
  });
  const read = async () => {
    const rows = await owner.rpc("list_seating_layouts", args);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].is_active);
    return rows[0];
  };
  const initial = await read();
  const replies = () => owner.rpc("list_workspace_rsvps", args);
  return {
    owner,
    eventId: event_id,
    target,
    locked,
    full,
    reduce: async () => {
      await owner.rpc("set_guest_rsvp_state", {
        _guest_id: guestId,
        _status: "partially_confirmed",
        _confirmed_count: 3,
      });
      const updated = await replies();
      assert.equal(updated.find((reply) => reply.guest_id === guestId).confirmed_count, 3);
      return updated;
    },
    untouched: async () => assert.deepEqual(await read(), initial),
    verify: async (answers) => {
      const saved = await read();
      assert.equal(saved.id, initial.id);
      assert.equal(saved.version, initial.version + 1);
      const { assignments } = saved.plan;
      assert.equal(assignments.length, 4);
      assert.deepEqual(
        assignments.find((row) => row.memberId === memberId),
        personal,
      );
      assert.deepEqual(
        assignments.find((row) => row.guestId === other),
        unrelated,
      );
      const split = assignments.filter((row) => row.guestId === guestId && !row.memberId);
      assert.equal(split.length, 2);
      assert.deepEqual(new Set(split.map((row) => row.tableId)), new Set([source.id, target.id]));
      assert.ok(split.every((row) => row.count === 1));
      assert.equal(split.find((row) => row.tableId === source.id).seatNumber, 3);
      assert.equal(split.find((row) => row.tableId === target.id).seatNumber, 101);
      assert.deepEqual(await replies(), answers);
    },
  };
}

async function exercise(browser, mobile, viewer) {
  stage = "local group, personal seat and saved plan";
  const data = await fixture();
  const actor = viewer ? await account() : data.owner;
  if (viewer) {
    stage = "local viewer invitation";
    const [invite] = await data.owner.rpc("create_event_invitation", {
      _event_id: data.eventId,
      _email: actor.email,
      _role: "viewer",
    });
    await actor.rpc("accept_event_invitation", { _token: invite.token });
  }
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    await context.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    let saves = 0;
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url() === API_URL + "/rest/v1/rpc/save_seating_layout"
      )
        saves++;
    });
    const button = (name, root = page) => root.getByRole("button", { name, exact: true });
    const table = (n, occupied, capacity = 8) =>
      page.getByRole("button", {
        name: new RegExp(`^שולחן ${n}, ${occupied} מתוך ${capacity} מקומות`),
      });
    const summary = page.getByRole("region", { name: "התאמת הושבה לאישורי הגעה" });
    const conflict = summary.getByText(family + ": 5 שובצו, 3 אישרו", { exact: false });
    const list = page.getByRole("list", { name: "שיבוצים לשולחן" });
    const open = button("פיצול או פינוי מקומות", list);
    const count = list.getByLabel("מספר מקומות לשינוי");
    const action = list.getByLabel("פעולה על המקומות");
    const release = button("פינוי מקומות", list);
    const closePanel = async () => {
      if (mobile) await button("סגור", page.getByRole("dialog")).click();
    };
    const checkWidth = async () => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (mobile)
        assert.ok(
          await page.getByRole("dialog").evaluate((node) => node.scrollWidth <= node.clientWidth),
        );
    };
    stage = "sign in and load fully confirmed seating";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(actor.email);
    await page.locator('input[type="password"]').fill(actor.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    if (viewer) await page.getByLabel("בחירת Workspace").selectOption(data.eventId);
    await page.goto(app + "/seating");
    await table(7, 5).waitFor();
    await summary.getByText("0 אישרו הגעה וטרם שובצו", { exact: true }).waitFor();
    assert.equal(await summary.getByRole("alert").count(), 0);

    stage = "a verified empty waiting list stays free of assignment controls during refresh";
    const empty = page
      .getByRole("region", { name: "סיכום הושבה", exact: true })
      .locator("details")
      .filter({ hasText: "כל המוזמנים שטרם שובצו" });
    await empty.locator("summary").click();
    await empty.getByText("כל המוזמנים כבר שובצו.").waitFor();
    const answers = await data.reduce();
    const releaseGuests = Promise.withResolvers();
    await page.route(
      API_URL + "/rest/v1/rpc/list_workspace_guests*",
      async (route) => {
        await releaseGuests.promise;
        return route.continue();
      },
      { times: 1 },
    );
    try {
      await button("רענון נתוני מוזמנים").click();
      await empty.getByText(/בודקים את השיבוצים/).waitFor();
      stage = "empty list must not offer search or a table while guests are pending";
      assert.equal(await empty.getByRole("searchbox").count(), 0);
      assert.equal(await empty.getByRole("combobox").count(), 0);
    } finally {
      releaseGuests.resolve();
    }
    await empty.getByText("כל המוזמנים כבר שובצו.").waitFor();
    stage = "RSVP reduction preserves all seats and opens the affected assignments";
    await conflict.waitFor();
    await table(7, 5).waitFor();
    await data.untouched();
    await button("הצגת השיבוץ של משפחת אלון בשולחן 7", summary).click();
    const focused = list.locator("li:focus-within");
    await focused.waitFor();
    assert.ok(await focused.getByText(/משפחת אלון.*4 מקומות/).isVisible());
    await list.getByText(/יעל אלון.*מושב 1/).waitFor();
    if (viewer) {
      stage = "viewer can inspect assignments without edit controls";
      await page.getByText("סביבת העבודה במצב צפייה בלבד.", { exact: true }).waitFor();
      assert.equal(await open.count(), 0);
      assert.equal(await button("הסר שיבוץ", list).count(), 0);
      assert.equal(await list.getByRole("combobox").count(), 0);
      await checkWidth();
      await closePanel();
      await data.untouched();
      assert.equal(saves, 0);
      console.log("PASS read-only collaborator can inspect a conflict without changing seats");
      return;
    }
    stage = "keyboard focus on open and cancel";
    await open.press("Enter");
    await count.waitFor();
    if ((await open.count()) && (await open.evaluate((el) => el === document.activeElement)))
      await page.keyboard.press("Tab");
    assert.ok(await count.evaluate((el) => el === document.activeElement));
    await count.fill("2");
    await button("ביטול", list).click();
    assert.ok(await open.evaluate((el) => el === document.activeElement));
    await open.click();
    assert.equal(await count.inputValue(), "1");
    await checkWidth();
    assert.equal(await action.inputValue(), "");
    for (const tableId of [data.locked.id, data.full.id]) {
      assert.equal(await action.locator(`option[value="${tableId}"]:enabled`).count(), 0);
    }

    stage = "reject removing a whole assignment through partial release";
    await count.fill("4");
    if (await release.isEnabled()) await release.click();
    await list.getByText(/משפחת אלון.*4 מקומות/).waitFor();
    assert.ok(await button("שמור סקיצה").isDisabled());
    assert.ok(await button("בטל פעולה").isDisabled());

    stage = "explicit release of two seats, undo and redo";
    await count.fill("2");
    await release.click();
    await list.getByText(/משפחת אלון.*2 מקומות/).waitFor();
    await list.getByText(/יעל אלון.*מושב 1/).waitFor();
    await closePanel();
    await table(7, 3).waitFor();
    await summary.getByRole("alert").waitFor({ state: "hidden" });
    await button("בטל פעולה").click();
    await table(7, 5).waitFor();
    await conflict.waitFor();
    await button("בצע שוב").click();
    await table(7, 3).waitFor();
    await summary.getByRole("alert").waitFor({ state: "hidden" });

    stage = "split one remaining place to table 8";
    await table(7, 3).press("Enter");
    if (!mobile) {
      assert.ok(
        await table(7, 3).evaluate(
          (el) => el === document.activeElement && getComputedStyle(el).outlineStyle !== "none",
        ),
      );
    }
    await open.click();
    await count.fill("1");
    await action.selectOption(data.target.id);
    await checkWidth();
    await button("העברת מקומות", list).click();
    await list.getByText(/משפחת אלון.*1 מקום/).waitFor();
    stage = "choose, clear and reselect a seat after splitting a family without a member name";
    const familySeat = list.getByLabel("מושב עבור " + family, { exact: true });
    await familySeat.waitFor({ timeout: 4000 });
    assert.equal(await familySeat.inputValue(), "");
    assert.equal(await familySeat.locator('option[value="1"]:enabled').count(), 0);
    await familySeat.selectOption("2");
    await list.getByText(/משפחת אלון.*מושב 2/).waitFor();
    await familySeat.selectOption("");
    assert.equal(await familySeat.inputValue(), "");
    await familySeat.selectOption("3");
    await list.getByText(/משפחת אלון.*מושב 3/).waitFor();
    await checkWidth();
    await closePanel();
    await table(7, 2).waitFor();
    stage = "one guest without member records at a full table";
    await table(10, 1, 1).press("Enter");
    const singleSeat = list.getByLabel("מושב עבור אורח נוסף", { exact: true });
    await singleSeat.selectOption("1");
    await list.getByText(/אורח נוסף.*מושב 1/).waitFor();
    await singleSeat.selectOption("");
    assert.equal(await singleSeat.inputValue(), "");
    await closePanel();
    stage = "large table with one unnamed place uses the numeric editor";
    await table(8, 1, 101).press("Enter");
    const numeric = list.getByRole("spinbutton", { name: "מושב עבור " + family });
    await numeric.fill("102");
    await button("שמרו מושב", list).click();
    assert.ok(await numeric.evaluate((el) => el.validity.rangeOverflow));
    await numeric.fill("101");
    await button("שמרו מושב", list).click();
    await list.getByText(/משפחת אלון.*מושב 101/).waitFor();
    await checkWidth();
    await closePanel();
    await data.untouched();
    assert.equal(saves, 0);

    stage = "one explicit save preserves personal seat, other guest and current RSVP";
    await button("שמור סקיצה").click();
    await page.getByText("הסקיצה נשמרה בסביבת העבודה.", { exact: true }).waitFor();
    assert.equal(saves, 1);
    await data.verify(answers);
    stage = "reopen a saved numbered family place";
    await page.reload();
    await table(7, 2).press("Enter");
    await familySeat.waitFor();
    assert.equal(await familySeat.inputValue(), "3");
    await closePanel();
    stage = "read the updated active plan at the local Premium reception";
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: "premium",
          premium_started_at: new Date().toISOString(),
          premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
        })
        .eq("event_id", data.eventId)
        .select("event_id")
        .single(),
      "enable local reception",
    );
    await page.goto(app + "/guests");
    await button("מצב יום החתונה").click();
    const card = page
      .getByRole("article")
      .filter({ has: page.getByRole("heading", { name: family, exact: true }) });
    const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
    await button("הצגת שולחן 8 בסקיצה", card).waitFor();
    await search.fill("שולחן 8");
    await card.getByText(/3 מתוך 5 שובצו.*הקבוצה מפוצלת בין 2 שולחנות/).waitFor();
    await card.getByText("אישרו חלקית · 3 מתוך 5").waitFor();
    await card.getByText("0 מתוך 5 הגיעו").waitFor();
    await card.getByText(/יעל אלון.*מושב 1/).waitFor();
    await card.getByText("מושב 3", { exact: true }).waitFor();
    await card.getByText("מושב 101", { exact: true }).waitFor();
    await button("הצגת שולחן 7 בסקיצה", card).waitFor();
    await button("הצגת שולחן 8 בסקיצה", card).click();
    await page.getByRole("img", { name: "סקיצת האולם · שולחן 8 מודגש" }).waitFor();
    await checkWidth();
    assert.equal(saves, 1);
    await data.verify(answers);
    console.log(
      "PASS RSVP 5 to 3, partial release, undo/redo, split, save, seat preservation and reception map",
      mobile ? "mobile" : "desktop",
    );
  } finally {
    await context.close();
  }
}

const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
console.log("Local seating QA", browser.browserType().name(), browser.version());
try {
  for (const [mobile, viewer] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    try {
      await exercise(browser, mobile, viewer);
    } catch {
      throw Error(
        "Seating RSVP QA failed at " +
          stage +
          (mobile ? " (mobile)" : " (desktop)") +
          (viewer ? " viewer" : ""),
      );
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
