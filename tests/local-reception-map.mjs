// node tests/local-reception-map.mjs <sync QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Use the isolated sync QA stack");
const { API_URL, app, account, checked, service, chromium, webkit, cleanupAccounts } =
  localAuthFixture(false);
const family = "משפחת שדה";
const member = "נטע שדה";
const renamed = "מור לוין";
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
  const { id: memberId, updated_at: originalVersion } = checked(
    await owner.client
      .from("guest_members")
      .insert({ guest_id: guestId, full_name: member, position: 0, dietary_notes: secret })
      .select("id, updated_at")
      .single(),
    "named guest",
  );
  const [{ id: otherGroup }] = await owner.rpc("create_workspace_guest", {
    _event_id: event_id,
    _full_name: "משפחת בר",
    _group_size: 1,
  });
  const { id: otherId } = checked(
    await owner.client
      .from("guest_members")
      .insert({ guest_id: otherGroup, full_name: "גיל בר", position: 0 })
      .select("id")
      .single(),
    "unrelated member",
  );
  const editor = await account();
  const [invitation] = await owner.rpc("create_event_invitation", {
    _event_id: event_id,
    _email: editor.email,
    _role: "editor",
  });
  await editor.rpc("accept_event_invitation", { _token: invitation.token });
  const layout = randomUUID();
  const tables = [2, 8].map((number, i) => ({
    id: randomUUID(),
    number,
    name: i ? "דפנה" : "אלון",
    // Table 8 fits near the top-right corner, but its focus ring extends past the hall.
    x: i ? 2440 : 250,
    y: i ? 60 : 300,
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
  const neighbour = {
    id: randomUUID(),
    guestId: otherGroup,
    memberId: otherId,
    count: 1,
    tableId: tables[1].id,
    seatNumber: 6,
  };
  // The view must preserve nearby orientation cues without exposing other groups.
  const others = Array.from({ length: 30 }, (_, i) => ({
    ...tables[0],
    id: randomUUID(),
    number: i + 10,
    name: "",
    x: 460 + (i % 8) * 264,
    y: 485 + Math.floor(i / 8) * 250,
    shape: i % 2 ? "square" : "round",
  }));
  others.push({ ...tables[0], id: randomUUID(), number: 9, name: "", x: 2270, y: 60 });
  const entrance = {
    id: randomUUID(),
    kind: "entrance",
    label: "כניסה",
    x: 2370,
    y: 152,
    width: 125,
    height: 54,
    rotation: 0,
    locked: false,
  };
  let version = null;
  async function save(table, seatNumber) {
    const [saved] = await owner.rpc("save_seating_layout", {
      _event_id: event_id,
      _layout_id: layout,
      _expected_version: version,
      _name: "אולם בדיקה",
      _activate: version === null,
      _plan: {
        hall: { widthMeters: 50, lengthMeters: 30, unit: "m", shape: "rectangle" },
        tables: [...tables, ...others],
        objects: [entrance],
        assignments: [...anonymous, { ...named, tableId: table.id, seatNumber }, neighbour],
      },
    });
    assert.equal(saved.id, layout);
    version = saved.version;
  }
  let memberVersion = originalVersion;
  async function rename(full_name, other = false) {
    const changed = checked(
      await editor.client
        .from("guest_members")
        .update({ full_name })
        .eq("id", other ? otherId : memberId)
        .eq("guest_id", other ? otherGroup : guestId)
        .select("id, full_name, updated_at")
        .single(),
      "editor renames guest",
    );
    assert.ok(changed.id === (other ? otherId : memberId) && changed.full_name === full_name);
    if (!other) {
      assert.notEqual(changed.updated_at, memberVersion);
      memberVersion = changed.updated_at;
    }
    const [current] = await owner.rpc("list_seating_layouts", { _event_id: event_id });
    assert.ok(current.id === layout && current.is_active && current.version === version);
  }
  await save(tables[0], 3);
  return { save, tables, rename };
}

async function exercise(browser, mobile) {
  stage = "local setup";
  const owner = await account();
  const { save, tables, rename } = await seed(owner);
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
    const overview = button(dialog, "כל האולם");
    const detail = button(dialog, "תקריב לשולחן");
    const press = (control) => (mobile ? control.tap() : control.click());
    const measureMap = () =>
      image.evaluate(async (svg) => {
        await document.fonts.ready;
        const text = [...svg.querySelectorAll("text")].find((el) => el.textContent === "8");
        const bounds = svg.getBoundingClientRect();
        const ring = svg.querySelector("circle[stroke-dasharray]");
        const circle = ring.getBoundingClientRect();
        const pad = (parseFloat(getComputedStyle(ring).strokeWidth) * ring.getScreenCTM().a) / 2;
        return {
          viewBox: svg.getAttribute("viewBox"),
          locations: [...svg.querySelectorAll("text")].map((el) =>
            el.parentNode.getAttribute("transform"),
          ),
          height: text.getBoundingClientRect().height,
          ringInside:
            circle.left - pad >= bounds.left &&
            circle.top - pad >= bounds.top &&
            circle.right + pad <= bounds.right &&
            circle.bottom + pad <= bounds.bottom,
        };
      });
    const checkHiddenMap = async () => {
      assert.equal(await dialog.getByRole("img").count(), 0);
      assert.equal(await overview.count(), 0);
      assert.equal(await detail.count(), 0);
    };
    const close = async () => {
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
    };
    const checkPrivacy = async () => {
      const html = await dialog.innerHTML();
      assert.ok(
        [family, member, renamed, secret, "משפחת בר", "גיל בר", "שחר בר", "מושב 6"].every(
          (value) => !html.includes(value),
        ),
      );
      assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
    };
    const unavailable = async () => {
      await dialog.getByText(/השיבוץ שנבחר אינו זמין/).waitFor();
      assert.equal(await dialog.getByText(/^מושב \d+/).count(), 0);
      await checkHiddenMap();
      await checkPrivacy();
      await close();
    };
    const focus = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const rpc = API_URL + "/rest/v1/rpc/list_seating_layouts*";
    const membersRpc = API_URL + "/rest/v1/rpc/list_workspace_guest_members*";
    const heldCheck = async (action, closeEarly = false, target = rpc) => {
      const gate = Promise.withResolvers();
      await page.route(
        target,
        async (route) => {
          await gate.promise;
          await route.continue();
        },
        { times: 1 },
      );
      try {
        const started = page.waitForRequest(target, { timeout: 6000 });
        await action();
        let request;
        try {
          request = await started;
        } catch {
          if (await dialog.getByRole("img").isVisible())
            stage = "outdated seating map visible without a new read";
          throw Error("Expected a fresh seating read");
        }
        if (target === membersRpc)
          assert.equal(
            new URL(request.url()).searchParams.get("select"),
            "id,guest_id,full_name,updated_at",
          );
        await dialog.getByText(/בודקים את השיבוץ המעודכן/).waitFor();
        await checkHiddenMap();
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

    stage = "large hall overview and edge-table magnification";
    const full = await measureMap();
    const viewport = mobile ? "mobile" : "desktop";
    console.log(engine, viewport, "overview table number height (CSS px)", full.height.toFixed(1));
    assert.ok(full.ringInside);
    await dialog.getByText("מושב 3", { exact: true }).waitFor();
    assert.equal(await overview.getAttribute("aria-pressed"), "true");
    assert.equal(await detail.getAttribute("aria-pressed"), "false");
    await press(detail);
    assert.equal(await detail.getAttribute("aria-pressed"), "true");
    assert.equal(await overview.getAttribute("aria-pressed"), "false");
    const zoomed = await measureMap();
    console.log(
      engine,
      viewport,
      "close-up table number height (CSS px)",
      zoomed.height.toFixed(1),
    );
    assert.notEqual(zoomed.viewBox, full.viewBox);
    assert.ok(zoomed.height > full.height && zoomed.height >= 16);
    assert.ok(zoomed.ringInside);
    const mapBounds = await image.boundingBox();
    for (const label of ["9", "כניסה"]) {
      const nearby = await image.getByText(label, { exact: true }).boundingBox();
      assert.ok(
        nearby.x >= mapBounds.x &&
          nearby.y >= mapBounds.y &&
          nearby.x + nearby.width <= mapBounds.x + mapBounds.width &&
          nearby.y + nearby.height <= mapBounds.y + mapBounds.height,
      );
    }
    await dialog.getByText("מושב 3", { exact: true }).waitFor();
    await checkPrivacy();
    await press(overview);
    assert.equal(await overview.getAttribute("aria-pressed"), "true");
    const restored = await measureMap();
    assert.equal(restored.viewBox, full.viewBox);
    assert.deepEqual(restored.locations, full.locations);
    await press(detail);

    stage = "unrelated layout change preserves close-up and current directions";
    tables[0].x += 10;
    await save(tables[1], 3);
    await heldCheck(focus);
    await image.waitFor();
    assert.equal(await detail.getAttribute("aria-pressed"), "true");
    assert.equal((await measureMap()).viewBox, zoomed.viewBox);
    await checkPrivacy();
    stage = "personal seat changed in open map";
    await save(tables[1], 4);
    await heldCheck(focus);
    await unavailable();
    await placement(8)
      .getByText(member + " · מושב 4")
      .waitFor();
    stage = "read failure hides the cached map and a new read restores it";
    await page.route(rpc, (route) => route.fulfill({ status: 403, json: { message: "denied" } }));
    await show(8).click();
    const retry = button(dialog, "בדקו שוב את השיבוץ");
    await retry.waitFor({ timeout: 18000 });
    await checkHiddenMap();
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

    // The member can change independently of the layout, even at the same numbered place.
    const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
    const verifyIdentity = async (current, previous) => {
      const seat = placement(8).getByText(current + " · מושב 4", { exact: true });
      await seat.waitFor();
      assert.ok(!(await card.innerText()).includes(previous));
      await search.fill(previous);
      await card.waitFor({ state: "hidden" });
      await search.fill(current);
      await seat.waitFor();
      await search.fill("");
    };
    stage = "rename before opening at unchanged layout revision";
    await rename(renamed);
    await heldCheck(() => show(8).click(), false, membersRpc);
    await unavailable();
    await verifyIdentity(renamed, member);
    await show(8).click();
    await image.waitFor();
    await checkPrivacy();

    stage = "editor renames someone in another group";
    await rename("שחר בר", true);
    await heldCheck(focus, false, membersRpc);
    await image.waitFor();
    await checkPrivacy();

    stage = "rename at unchanged seat while map is open";
    await rename(member);
    await heldCheck(focus, false, membersRpc);
    await unavailable();
    await verifyIdentity(member, renamed);

    stage = "missing name verification blocks directions until retry";
    await page.route(membersRpc, (route) =>
      route.fulfill({ status: 403, json: { message: "denied" } }),
    );
    await show(8).click();
    await retry.waitFor({ timeout: 18000 });
    await checkHiddenMap();
    await checkPrivacy();
    await page.unroute(membersRpc);
    await heldCheck(() => retry.click(), false, membersRpc);
    await image.waitFor();
    await checkPrivacy();
    await close();
    stage = "missing member data blocks only named placements before opening";
    await page.route(membersRpc, (route) =>
      route.fulfill({ status: 403, json: { message: "denied" } }),
    );
    await focus();
    await page.getByText(/שמות המשתתפים אינם זמינים/).waitFor();
    await show(8).waitFor();
    assert.ok(await show(8).isDisabled());
    await show(2).click();
    await dialog.getByRole("img", { name: "סקיצת האולם · שולחן 2 מודגש" }).waitFor();
    assert.equal(await overview.getAttribute("aria-pressed"), "true");
    assert.equal(await dialog.getByText(/^מושב \d+/).count(), 0);
    await checkPrivacy();
    await close();
    await page.unroute(membersRpc);
    await button(page, "רענון רשימת המוזמנים").click();
    await placement(8)
      .getByText(member + " · מושב 4")
      .waitFor();
    assert.ok(await show(8).isEnabled());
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
        "PASS split-group map, member move, unrelated save, seat change, name change and retry",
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
