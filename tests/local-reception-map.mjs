// node tests/local-reception-map.mjs <sync QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Use the isolated sync QA stack");
const { API_URL, app, account, checked, service, chromium, webkit, cleanupAccounts } =
  localAuthFixture(false);
const family = "משפחת שדה";
const member = "נטע שדה";
const secret = "הערה פרטית לבדיקה";
const button = (root, name) => root.getByRole("button", { name, exact: true });
let stage;

async function seed(owner) {
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", event_id)
      .select("event_id")
      .single(),
    "local Premium",
  );
  const [{ id: guestId }] = await owner.rpc("create_workspace_guest", {
    _event_id: event_id,
    _full_name: family,
    _group_size: 3,
    _notes: secret,
  });
  const { id: memberId } = checked(
    await owner.client
      .from("guest_members")
      .insert({ guest_id: guestId, full_name: member, position: 0, dietary_notes: secret })
      .select("id")
      .single(),
    "named guest",
  );
  const layout = randomUUID();
  const tables = [2, 8].map((number, i) => ({
    id: randomUUID(),
    number,
    name: i ? "דפנה" : "אלון",
    x: i ? 750 : 250,
    y: 300,
    shape: "round",
    capacity: 8,
    rotation: 0,
    locked: false,
    notes: secret,
  }));
  // Keep one anonymous place at each table. Checking the family and table IDs
  // alone will still find a match after the named person has moved elsewhere.
  const anonymous = tables.map(({ id: tableId }) => ({
    id: randomUUID(),
    guestId,
    tableId,
    count: 1,
    memberId: null,
    seatNumber: null,
  }));
  const named = { id: randomUUID(), guestId, memberId, count: 1 };
  let version = null;
  async function save(table, seatNumber) {
    const [saved] = await owner.rpc("save_seating_layout", {
      _event_id: event_id,
      _layout_id: layout,
      _expected_version: version,
      _name: "אולם בדיקה",
      _activate: version === null,
      _plan: {
        hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
        tables,
        objects: [],
        assignments: [...anonymous, { ...named, tableId: table.id, seatNumber }],
      },
    });
    assert.equal(saved.id, layout);
    version = saved.version;
  }
  await save(tables[0], 3);
  return { save, tables };
}

async function exercise(browser, mobile) {
  stage = "local setup";
  const owner = await account();
  const { save, tables } = await seed(owner);
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  try {
    let blockedWrites = 0;
    await context.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin === app) return route.continue();
      if (origin !== API_URL) return route.abort();
      if (
        !["GET", "HEAD", "OPTIONS"].includes(request.method()) &&
        !pathname.startsWith("/auth/") &&
        !/^\/rest\/v1\/rpc\/(list|get|has|can|is)_/.test(pathname)
      ) {
        blockedWrites++;
        return route.abort();
      }
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    stage = "login and split group";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/guests");
    await button(page, "מצב יום החתונה").click();
    const card = page.getByRole("article").filter({ hasText: family });
    const show = (n) => button(card, "הצגת שולחן " + n + " בסקיצה");
    const placement = (n) =>
      card
        .getByRole("region", { name: "שיבוץ הקבוצה" })
        .locator(":scope > div")
        .filter({ has: button(page, "הצגת שולחן " + n + " בסקיצה") });
    await placement(2)
      .getByText(member + " · מושב 3")
      .waitFor();
    await show(8).waitFor();
    const dialog = page.getByRole("dialog");
    const image = dialog.getByRole("img", { name: "סקיצת האולם · שולחן 8 מודגש" });
    const close = async () => {
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
    };
    const checkPrivacy = async () => {
      const html = await dialog.innerHTML();
      assert.ok([family, member, secret].every((value) => !html.includes(value)));
      assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    };
    const unavailable = async () => {
      await dialog.getByText(/השיבוץ שנבחר אינו זמין/).waitFor();
      assert.equal(await dialog.getByRole("img").count(), 0);
      await checkPrivacy();
      await close();
    };
    const focus = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const heldCheck = async (action, closeEarly = false) => {
      const rpc = API_URL + "/rest/v1/rpc/list_seating_layouts*";
      const gate = Promise.withResolvers();
      await page.route(
        rpc,
        async (route) => {
          await gate.promise;
          await route.continue();
        },
        { times: 1 },
      );
      try {
        const started = page.waitForRequest(rpc, { timeout: 6000 });
        await action();
        try {
          await started;
        } catch {
          if (await dialog.getByRole("img").isVisible())
            stage = "outdated seating map visible without a new read";
          throw Error("Expected a fresh seating read");
        }
        await dialog.getByText(/בודקים את השיבוץ המעודכן/).waitFor();
        assert.equal(await dialog.getByRole("img").count(), 0);
        await checkPrivacy();
        if (closeEarly) await close();
      } finally {
        gate.resolve();
      }
    };

    stage = "move before opening, verify before rendering the cached map";
    await save(tables[1], 3);
    await heldCheck(() => (mobile ? show(2).tap() : show(2).click()));
    stage = "same family still sits at old table";
    await unavailable();
    await placement(8)
      .getByText(member + " · מושב 3")
      .waitFor();
    assert.ok(!(await placement(2).innerText()).includes(member));
    await show(8).click();
    await image.waitFor();
    await checkPrivacy();

    stage = "unrelated layout change preserves current directions";
    tables[0].x += 10;
    await save(tables[1], 3);
    await heldCheck(focus);
    await image.waitFor();
    await checkPrivacy();
    stage = "personal seat changed in open map";
    await save(tables[1], 4);
    await heldCheck(focus);
    await unavailable();
    await placement(8)
      .getByText(member + " · מושב 4")
      .waitFor();
    stage = "read failure hides the cached map and a new read restores it";
    const rpc = API_URL + "/rest/v1/rpc/list_seating_layouts*";
    await page.route(rpc, (route) => route.fulfill({ status: 403, json: { message: "denied" } }));
    await show(8).click();
    const retry = button(dialog, "בדקו שוב את השיבוץ");
    await retry.waitFor({ timeout: 18000 });
    assert.equal(await dialog.getByRole("img").count(), 0);
    await checkPrivacy();
    await page.unroute(rpc);
    await heldCheck(() => retry.click());
    await image.waitFor();
    await checkPrivacy();
    await close();

    stage = "closing the dialog while reading never reopens it";
    const finished = page.waitForResponse(rpc);
    await heldCheck(async () => {
      await show(8).click();
      await dialog.waitFor();
    }, true);
    await finished;
    await show(8).waitFor();
    assert.equal(await dialog.count(), 0);
    assert.equal(blockedWrites, 0);
  } finally {
    await context.close();
  }
}

const engine = process.argv.includes("--webkit") ? "webkit" : "chromium";
const browser = await (engine === "webkit" ? webkit : chromium).launch();
try {
  for (const mobile of [false, true]) {
    const viewport = mobile ? "mobile" : "desktop";
    try {
      await exercise(browser, mobile);
      console.log(
        "PASS split-group map, member move, unrelated save, seat change",
        engine,
        viewport,
      );
    } catch (error) {
      throw Error(engine + " " + viewport + " failed at " + stage + " (" + error.name + ")");
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
