// Run against the isolated local stack only. See tests/local-browser-qa.mjs.
// node tests/local-seating-notices.mjs <qa-directory> [Playwright package root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
let stage = "setup";

async function exercise(browser, mobile, viewer) {
  stage = "local confirmed, unanswered, declined and seated groups";
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const args = { _event_id: event_id };
  const actor = viewer ? await account() : owner;
  if (viewer) {
    const [invite] = await owner.rpc("create_event_invitation", {
      ...args,
      _email: actor.email,
      _role: "viewer",
    });
    await actor.rpc("accept_event_invitation", { _token: invite.token });
  }
  const create = async (_full_name, status, count) => {
    const [{ id }] = await owner.rpc("create_workspace_guest", {
      ...args,
      _full_name,
      _group_size: 4,
    });
    if (status)
      await owner.rpc("set_guest_rsvp_state", {
        _guest_id: id,
        _status: status,
        _confirmed_count: count,
      });
    return id;
  };
  const partial = await create("משפחת פז", "partially_confirmed", 3);
  const full = await create("משפחת ברק", "confirmed", 4);
  const cancelled = await create("משפחת שקד", "declined", 0);
  await create("משפחת גפן");
  for (let i = 1; i <= 6; i++) await create("משפחה נוספת " + i, "partially_confirmed", 1);
  const tables = [7, 8, 9, 10].map((number, i) => ({
    id: randomUUID(),
    number,
    name: "",
    shape: "round",
    capacity: i === 1 ? 4 : 6,
    x: i === 3 ? 250 : 250 + (i % 2) * 500,
    y: i === 2 ? 490 : 160,
    rotation: 0,
    locked: i === 2,
  }));
  const assignment = (index, guestId, count) => ({
    id: randomUUID(),
    guestId,
    count,
    memberId: null,
    seatNumber: null,
    tableId: tables[index].id,
  });
  const assignments = [
    assignment(0, partial, 1),
    assignment(1, full, 4),
    assignment(2, cancelled, 1),
  ];
  await owner.rpc("save_seating_layout", {
    ...args,
    _layout_id: randomUUID(),
    _name: "סידורי הושבה",
    _activate: true,
    _expected_version: null,
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, shape: "rectangle", unit: "m" },
      tables,
      objects: [],
      assignments,
    },
  });
  const read = async () => (await owner.rpc("list_seating_layouts", args))[0];
  const before = await read();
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
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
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
    const review = page.getByRole("region", { name: "בדיקת התראת הושבה" });
    const checkWidth = async () =>
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const close = async () => {
      if (mobile) await button("סגור", page.getByRole("dialog")).click();
    };
    stage = "sign in and dashboard notice";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(actor.email);
    await page.locator('input[type="password"]').fill(actor.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    if (viewer) await page.getByLabel("בחירת Workspace").selectOption(event_id);
    await page
      .getByRole("region", { name: "התראות באירוע" })
      .getByRole("link", { name: /חריגות בסידורי ההושבה/ })
      .click();
    stage = "conflict review and affected assignment";
    await review.getByText("משפחת שקד · 1 שובצו, 0 אישרו").waitFor();
    await review.getByText("חפיפה בין שולחנות").waitFor();
    await checkWidth();
    await button("שולחן 9", review).click();
    await page
      .getByRole("list", { name: "שיבוצים לשולחן" })
      .locator("li:focus-within")
      .filter({ hasText: "משפחת שקד" })
      .waitFor();
    await close();
    stage = "jump to overlapping table";
    await button("שולחן 10", review).click();
    const heading = page.locator("[data-seating-details]:focus");
    await heading.waitFor();
    assert.equal(await heading.textContent(), "שולחן 10");
    await close();

    stage = "ordinary seating summary separates confirmed from all unseated people";
    // Reloading the same URL preserves the notification's history state.
    await page.goto(app + "/dashboard");
    if (!viewer) await page.clock.install();
    await page.goto(app + "/seating");
    await page.getByText("8 אישרו הגעה וטרם שובצו", { exact: true }).waitFor();
    assert.equal(await review.count(), 0, "ordinary visit should not carry a notice");
    const summary = page.getByRole("region", { name: "סיכום הושבה", exact: true });
    const panel = (name) =>
      summary.locator("details").filter({ has: page.getByText(name, { exact: true }) });
    const confirmed = panel("מאשרים שטרם שובצו");
    const invited = panel("כל המוזמנים שטרם שובצו");
    const show = async (section, count) => {
      const toggle = section.locator("summary");
      assert.equal(await toggle.count(), 1, "draft review is missing from the seating summary");
      await toggle.waitFor();
      assert.equal(await section.evaluate((el) => el.open), false);
      await toggle.click();
      await section.getByText("נותרו לשיבוץ בחלופה זו · " + count, { exact: true }).waitFor();
    };
    await show(invited, 34); // 40 invited minus six places, including one declined guest.
    await invited.getByLabel("חיפוש לפי שם קבוצה").fill("פז");
    await invited.getByText(/משפחת פז.*נותרו לשיבוץ 3/).waitFor();
    await invited.locator("summary").click();
    await show(confirmed, 8);
    const search = confirmed.getByLabel("חיפוש לפי שם קבוצה");
    const destination = confirmed.getByLabel("שולחן לשיבוץ");
    await search.fill("פז");
    await confirmed.getByText(/משפחת פז.*נותרו לשיבוץ 2/).waitFor();
    await checkWidth();
    if (viewer) {
      assert.equal(await destination.count(), 0);
      assert.equal(await button("מעבר לטופס השיבוץ", summary).count(), 0);
    } else {
      const layouts = page.getByRole("region", { name: "חלופות סקיצה" }).getByRole("combobox");
      const activeId = await layouts.inputValue();
      await destination.selectOption(tables[0].id);
      stage = "public RSVP changes while the seating editor searches a family";
      const [{ token }] = await owner.rpc("issue_guest_rsvp_link", { _guest_id: partial });
      const guest = await browser.newPage({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        serviceWorkers: "block",
      });
      guest.setDefaultTimeout(10000);
      try {
        await guest.route("**/*", (route) => {
          const { origin, pathname } = new URL(route.request().url());
          return origin === app ||
            (origin === API_URL &&
              [
                "/rest/v1/rpc/get_public_rsvp",
                "/rest/v1/rpc/submit_public_rsvp_if_current",
              ].includes(pathname))
            ? route.continue()
            : route.abort();
        });
        await guest.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:8097\/)/, (ws) => ws.close());
        await guest.goto(app + "/rsvp/" + token);
        const count = guest.getByRole("spinbutton");
        assert.equal(await count.inputValue(), "3");
        const reply = async (value) => {
          await count.fill(String(value));
          await button("שמירת אישור הגעה", guest).click();
          await guest.getByText(new RegExp("^נשמר: אישרו חלקית .*" + value + " מגיעים")).waitFor();
        };
        await reply(2);
        await search.focus();
        const replies = API_URL + "/rest/v1/rpc/list_workspace_rsvps_with_link_id*";
        const release = Promise.withResolvers();
        await page.route(
          replies,
          async (route) => {
            await release.promise;
            return route.continue();
          },
          { times: 1 },
        );
        try {
          await Promise.all([page.waitForRequest(replies), page.clock.fastForward(61000)]);
          await confirmed.getByText(/בודקים את השיבוצים/).waitFor();
          assert.equal(await confirmed.getByRole("listitem").count(), 0);
          assert.equal(await button("מעבר לטופס השיבוץ", confirmed).count(), 0);
          assert.equal(await destination.inputValue(), tables[0].id);
          assert.equal(
            await search.and(page.locator(":focus")).count(),
            1,
            "the automatic check removed the focused search field",
          );
          await page.keyboard.press("End");
          await page.keyboard.insertText(" ");
        } finally {
          release.resolve();
        }
        await confirmed.getByText(/משפחת פז.*נותרו לשיבוץ 1/).waitFor();
        await confirmed.getByText("נותרו לשיבוץ בחלופה זו · 7", { exact: true }).waitFor();
        assert.equal(await search.inputValue(), "פז ");
        assert.ok(await search.evaluate((el) => el === document.activeElement));
        assert.equal(await destination.inputValue(), tables[0].id);
        await button("מעבר לטופס השיבוץ", confirmed).click();
        await page.locator("[data-seating-guest]:focus").waitFor();
        assert.equal(await page.getByLabel("מספר אנשים מהקבוצה").inputValue(), "1");
        await close();
        await reply(3);
        await page.clock.fastForward(61000);
        await confirmed.getByText(/משפחת פז.*נותרו לשיבוץ 2/).waitFor();
        assert.equal(saves, 0);
        assert.deepEqual(await read(), before);
      } finally {
        await guest.close();
      }
      stage = "unsaved alternative seats only the updated confirmed places";
      await button("שכפל חלופה").click();
      assert.notEqual(await layouts.inputValue(), activeId);
      await show(confirmed, 8);
      assert.equal(await search.inputValue(), "");
      assert.equal(await destination.inputValue(), "");
      assert.deepEqual(
        await destination.locator("option").evaluateAll((options) => options.map((o) => o.value)),
        ["", tables[0].id, tables[3].id],
      );
      await search.fill("פז");
      await destination.selectOption(tables[0].id);
      await button("מעבר לטופס השיבוץ", confirmed).click();
      const field = page.locator("[data-seating-guest]:focus");
      await field.waitFor();
      assert.equal(await field.inputValue(), partial);
      assert.equal(await page.getByLabel("הצגת מועמדים לשיבוץ").inputValue(), "confirmed");
      assert.equal(await page.getByLabel("מספר אנשים מהקבוצה").inputValue(), "2");
      stage = "leaving an unsubmitted assignment clears the group and quantity";
      const copyId = await layouts.inputValue();
      await close();
      await layouts.selectOption(activeId);
      await page.locator(`[data-seating-table-id="${tables[0].id}"]`).press("Enter");
      assert.equal(await page.locator("[data-seating-guest]").inputValue(), "");
      assert.equal(await page.getByLabel("מספר אנשים מהקבוצה").inputValue(), "1");
      await close();
      await layouts.selectOption(copyId);
      await show(confirmed, 8);
      await search.fill("פז");
      await destination.selectOption(tables[0].id);
      await button("מעבר לטופס השיבוץ", confirmed).click();
      await field.waitFor();
      await button("שבצו לשולחן").click();
      await close();
      await confirmed.getByText("נותרו לשיבוץ בחלופה זו · 6", { exact: true }).waitFor();
      await confirmed.getByText("אין קבוצה מתאימה לחיפוש.").waitFor();
      await layouts.selectOption(activeId);
      await show(confirmed, 8);
      assert.equal(await search.inputValue(), "");
      assert.equal(await destination.inputValue(), "");
      await checkWidth();
      page.once("dialog", (dialog) => dialog.accept());
    }
    assert.equal(saves, 0);
    assert.deepEqual(await owner.rpc("list_seating_layouts", args), [before]);

    stage = "notification center and unseated guests";
    await page.goto(app + "/notifications");
    await page
      .getByRole("listitem")
      .filter({ hasText: "אורחים שאישרו ועדיין אין להם שולחן" })
      .getByRole("link")
      .click();
    await review.getByText("נותרו לשיבוץ בסקיצה הפעילה · 8").waitFor();
    await checkWidth();
    const names = async () => review.getByRole("listitem").allInnerTexts();
    const first = await names();
    assert.equal(first.length, 6);
    await button("הבא", review).click();
    const second = await names();
    assert.equal(second.length, 1);
    const all = [...first, ...second];
    assert.equal(new Set(all).size, 7);
    assert.doesNotMatch(all.join(), /שקד|גפן|ברק/);
    await review.getByLabel("חיפוש לפי שם קבוצה").fill("פז");
    await review.getByText(/משפחת פז.*נותרו לשיבוץ 2/).waitFor();
    const target = review.getByLabel("שולחן לשיבוץ");
    assert.deepEqual(await read(), before);
    assert.equal(saves, 0);
    if (viewer) {
      stage = "viewer has no edit controls, switching event hides review";
      assert.equal(await target.count(), 0);
      assert.equal(await button("שבצו לשולחן").count(), 0);
      const [{ event_id: otherId }] = (await actor.rpc("list_my_workspace_access")).filter(
        (row) => row.event_id !== event_id,
      );
      await page.getByLabel("בחירת Workspace").selectOption(otherId);
      await review.waitFor({ state: "detached" });
      assert.equal(await page.getByText(/משפחת פז/).count(), 0);
      return;
    }
    stage = "prefill only, excluding locked and full tables";
    await target.selectOption(tables[0].id);
    assert.equal(await target.locator("option").count(), 3);
    await button("מעבר לטופס השיבוץ", review).click();
    const form = page.locator("[data-seating-guest]:focus");
    await form.waitFor();
    assert.equal(await form.inputValue(), partial);
    assert.equal(await page.getByLabel("הצגת מועמדים לשיבוץ").inputValue(), "confirmed");
    assert.equal(await page.getByLabel("מספר אנשים מהקבוצה").inputValue(), "2");
    assert.equal(saves, 0);
    await checkWidth();
    stage = "manual assignment, list follows draft, only explicit save persists";
    await button("שבצו לשולחן").click();
    await close();
    await review.getByText("נותרו לשיבוץ בסקיצה הפעילה · 6").waitFor();
    await review.getByText("אין קבוצה מתאימה לחיפוש.").waitFor();
    assert.deepEqual(await read(), before);
    assert.equal(saves, 0, "no autosave");
    stage = "one save of the active plan";
    await button("שמור סקיצה").click();
    await page.getByText("הסקיצה נשמרה בסביבת העבודה.", { exact: true }).waitFor();
    assert.equal(saves, 1, "single RPC");
    const saved = await read();
    assert.equal(saved.version, before.version + 1, "single version increment");
    assert.equal(
      saved.plan.assignments
        .filter((a) => a.guestId === partial)
        .reduce((sum, a) => sum + a.count, 0),
      3,
      "exact confirmation count",
    );
    if (!mobile) {
      stage = "unavailable RSVP hides names and counts, explicit retry restores them";
      const replies = API_URL + "/rest/v1/rpc/list_workspace_rsvps*";
      await page.route(replies, (route) =>
        route.fulfill({ status: 403, json: { message: "Local fixture refusal" } }),
      );
      await page.reload();
      await review.getByText(/לא ניתן לבדוק את ההתראה כרגע/).waitFor({ timeout: 20000 });
      assert.equal(await review.getByRole("listitem").count(), 0);
      assert.equal(await review.getByText(/נותרו לשיבוץ/).count(), 0);
      await confirmed.locator("summary").click();
      await confirmed.getByText(/לא ניתן לבדוק את השיבוצים כרגע/).waitFor();
      assert.equal(await confirmed.getByRole("listitem").count(), 0);
      assert.equal(await destination.count(), 0);
      await page.unroute(replies);
      await button("רענון נתוני מוזמנים").click();
      await review.getByText("נותרו לשיבוץ בסקיצה הפעילה · 6").waitFor();
      await confirmed.getByText("נותרו לשיבוץ בחלופה זו · 6").waitFor();
    }
    stage = "reload retains notice, ordinary navigation does not";
    await page.reload();
    await review.getByText("נותרו לשיבוץ בסקיצה הפעילה · 6").waitFor();
    await page.goto(app + "/notifications");
    await page.getByText("נותרו לשיבוץ בסקיצה הפעילה · 6", { exact: true }).waitFor();
    await page.goto(app + "/seating");
    await page.getByText("6 אישרו הגעה וטרם שובצו", { exact: true }).waitFor();
    assert.equal(await review.count(), 0);
  } finally {
    await context.close();
  }
}

const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
try {
  console.log("Local seating notices", browser.browserType().name(), browser.version());
  for (const [mobile, viewer] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    try {
      await exercise(browser, mobile, viewer);
      console.log("PASS", mobile ? "mobile" : "desktop", viewer ? "viewer" : "owner", stage);
    } catch (error) {
      throw Error(
        "Local seating notices failed at " +
          stage +
          " (" +
          (mobile ? "mobile" : "desktop") +
          ", " +
          (viewer ? "viewer" : "owner") +
          ") " +
          error.name +
          " " +
          error.message
            .split("\n")[0]
            .replace(/\/rsvp\/[^\s"]+/g, "/rsvp/[redacted]")
            .slice(0, 135),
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
