// Run with tests/local-browser-qa.mjs on the isolated wedding-os-qa stack.
// node tests/local-reception-expected.mjs <qa-directory> [Playwright package root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, ANON_KEY, app, account, checked, service, chromium, webkit, cleanupAccounts } =
  localAuthFixture(false);
const anonymous = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
const button = (root, name) => root.getByRole("button", { name, exact: true });
const family = "משפחת נרקיס";
const member = "עמית";
const dial = "0044 20 7946 0123";
const declined = "משפחת תמר";
const unanswered = "משפחת אורן";
let stage = "setup";

async function setup(user) {
  const [{ event_id }] = await user.rpc("list_my_workspace_access");
  const args = { _event_id: event_id };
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
    "activate local Premium",
  );
  async function group(name, size, status, arrived) {
    const [{ id }] = await user.rpc("create_workspace_guest", {
      ...args,
      _full_name: name,
      _group_size: size,
      _phone: name === family ? "+442079460123" : undefined,
    });
    if (status) await user.rpc("set_guest_rsvp_state", { _guest_id: id, _status: status });
    await user.rpc("update_workspace_guest_attendance", {
      _guest_id: id,
      _arrived: arrived > 0,
      _arrived_count: arrived,
    });
    return id;
  }
  const guestId = await group(family, 4, null, 0);
  checked(
    await user.client
      .from("guest_members")
      .insert({ guest_id: guestId, full_name: member, position: 0 })
      .select("id")
      .single(),
    "family member",
  );
  await group("משפחת כוכב", 2, "confirmed", 2);
  await group(declined, 2, "declined", 0);
  // Their unexpected arrival cannot settle another family's outstanding headcount.
  await group(unanswered, 2, null, 1);
  const [{ token }] = await user.rpc("issue_guest_rsvp_link", { _guest_id: guestId });
  async function reply(count) {
    const [before] = checked(
      await anonymous.rpc("get_public_rsvp", { _token: token }),
      "public read",
    );
    assert.ok(before.can_submit && before.guest_name === family);
    const [saved] = checked(
      await anonymous.rpc("submit_public_rsvp", {
        _token: token,
        _confirmed_count: count,
      }),
      "public response",
    );
    assert.equal(saved.confirmed_count, count);
  }
  await reply(3);
  const tableId = randomUUID();
  await user.rpc("save_seating_layout", {
    ...args,
    _layout_id: randomUUID(),
    _expected_version: null,
    _name: "אולם המשחק",
    _activate: true,
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
      objects: [],
      tables: [
        {
          id: tableId,
          number: 3,
          name: "הדר",
          x: 250,
          y: 300,
          shape: "round",
          capacity: 8,
          rotation: 0,
          locked: false,
          notes: "",
        },
      ],
      assignments: [
        { id: randomUUID(), tableId, guestId, memberId: null, count: 3, seatNumber: null },
      ],
    },
  });
  const layouts = () => user.rpc("list_seating_layouts", args);
  const original = await layouts();
  assert.equal(original[0].plan.assignments[0].count, 3);
  return {
    reply,
    async updateAtOtherStation() {
      const row = (await user.rpc("list_workspace_guests", args)).find((g) => g.id === guestId);
      await user.rpc("set_workspace_guest_reception", {
        ...args,
        _guest_id: guestId,
        _expected_updated_at: row.updated_at,
        _arrived_count: 1,
      });
    },
    async verify(expected, arrivals = 2, gift = null) {
      const guest = (await user.rpc("list_workspace_guests", args)).find((g) => g.id === guestId);
      const response = (await user.rpc("list_workspace_rsvps", args)).find(
        (r) => r.guest_id === guestId,
      );
      assert.equal(guest.arrived_count, arrivals);
      if (gift !== null) {
        assert.equal(guest.gift_amount, gift);
        assert.equal(guest.payment_method, "מזומן");
      }
      assert.equal(response.confirmed_count, expected);
      assert.deepEqual(await layouts(), original);
    },
  };
}

async function insertDuringReview(page, mobile, fixture) {
  const newcomer = "משפחת ניצן";
  stage = "another station changes the count before the operator saves";
  await button(page, "חזרה לניהול").click();
  const search = page.getByPlaceholder("חיפוש לפי שם, טלפון או פרטי קבוצה...");
  await search.fill(family);
  await fixture.updateAtOtherStation();
  await button(page, "סמן לא הגיע").click();
  const retry = button(page, "רענון רשימת המוזמנים");
  await retry.waitFor();
  const list = API_URL + "/rest/v1/rpc/list_workspace_guests**";
  const release = Promise.withResolvers();
  let inserts = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().includes("/rpc/create_workspace_guest")) inserts++;
  });
  const snapshot = Promise.withResolvers();
  const holdRead = async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch({ timeout: 8000 });
    snapshot.resolve(route.request());
    await release.promise;
    await route.fulfill({ response });
  };
  await page.route(list, holdRead);
  const timer = setTimeout(() => snapshot.reject(new Error("No guest list response")), 10000);
  try {
    await retry.click();
    await snapshot.promise;
    assert.ok(await retry.isDisabled());
    stage = mobile ? "import during guest refresh" : "add during guest refresh";
    if (mobile) {
      // Only text recognition is stubbed. Group writes and reads go to local Supabase.
      await page.route(API_URL + "/functions/v1/parse-guest-list*", (route) =>
        route.fulfill({
          json: { guests: [{ full_name: newcomer, group_size: 1 }] },
          headers: {
            "access-control-allow-origin": app,
            "access-control-allow-methods": "POST,OPTIONS",
            "access-control-allow-headers": "authorization,apikey,content-type,x-client-info",
          },
        }),
      );
      await button(page, "ייבוא רשימה").click();
      await page.getByLabel("או הדבק רשימת שמות:").fill(newcomer);
      await button(page, "סרוק וייבא →").click();
      await button(page, "ייבא הכל ✓").click();
    } else {
      await button(page, "הוסף אורח").click();
      await page.getByLabel("שם מלא *", { exact: true }).fill(newcomer);
      await button(page, "הוסף לרשימה").click();
      // The dialog keeps keyboard focus until the write has been confirmed.
      await page.getByRole("dialog", { name: "הוסף אורח" }).waitFor({ state: "hidden" });
    }
    await search.fill(newcomer);
    await page.getByText(newcomer, { exact: true }).filter({ visible: true }).first().waitFor();
  } finally {
    clearTimeout(timer);
    release.resolve();
  }
  const response = await (await snapshot.promise).response();
  assert.ok(response?.ok());
  await response.finished();
  await page.unroute(list, holdRead);
  stage = "superseded guest read leaves the conflict visible";
  await retry.waitFor();
  stage = "refresh button disabled after confirmed " + (mobile ? "list import" : "manual insert");
  assert.ok(await retry.isEnabled(), "An ignored list response must not leave refresh disabled");
  stage = "explicit review loads the new guest and the correct count without a second insert";
  assert.equal(inserts, 1);
  await retry.click();
  await retry.waitFor({ state: "hidden" });
  await search.fill("");
  await button(page, "מצב יום החתונה").click();
  await page.getByRole("heading", { name: newcomer, exact: true }).waitFor();
  await page.getByText("1 מתוך 4 הגיעו", { exact: true }).waitFor();
  await fixture.verify(3, 1, 318);
  assert.equal(inserts, 1);
}

async function checkEditorDuringRefresh(page, target, count, rpc) {
  const endpoint = API_URL + "/rest/v1/rpc/" + rpc;
  const field = target.getByLabel("מספר אנשים שהגיעו");
  stage = "editing during a background " + rpc + " refresh";
  await field.fill("2");
  await field.focus();
  // Inspect the original DOM node. A replacement with the same value loses the mobile keyboard.
  const original = await field.elementHandle();
  const response = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().startsWith(endpoint) && r.ok(),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await (await response).finished();
  await count(3);
  await button(target, "הצגת שולחן 3 בסקיצה").waitFor();
  stage = "the original count field remains mounted after " + rpc;
  assert.ok(await original.evaluate((input) => input.isConnected));
  stage = "the original count field retains focus after " + rpc;
  assert.ok(await original.evaluate((input) => document.activeElement === input));
  assert.equal(await field.inputValue(), "2");
}

async function exercise(browser, mobile) {
  stage = "local owner and invitation groups";
  const user = await account();
  const fixture = await setup(user);
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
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
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|45321)\/)/, (ws) =>
      ws.close(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    stage = "reception sign-in";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(user.email);
    await page.locator('input[type="password"]').fill(user.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/guests");
    await button(page, "מצב יום החתונה").click();
    const region = page.getByRole("region", { name: "מעקב לפי אישורי הגעה", exact: true });
    const count = (n) =>
      region
        .getByText("נותרו להגעה לפי האישורים", { exact: true })
        .locator("..")
        .getByText(String(n), { exact: true })
        .waitFor();
    const filter = button(page, "אישרו וטרם הגיעו");
    const refresh = button(page, "רענון רשימת המוזמנים");
    const cards = page.getByRole("article");
    const card = (name) => cards.filter({ has: page.getByRole("heading", { name, exact: true }) });
    const target = card(family);
    stage = "confirmed gap across groups";
    await count(3);
    await page.getByText(/3 מתוך 10 מוזמנים סומנו כהגיעו/).waitFor();
    await card(declined).waitFor();
    await card(unanswered).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    stage = "pending-only filter and search";
    await filter.click();
    assert.equal(await filter.getAttribute("aria-pressed"), "true");
    await card(declined).waitFor({ state: "hidden" });
    assert.equal(await cards.count(), 1);
    const search = page.getByRole("textbox", { name: /חיפוש מהיר/ });
    await search.fill(unanswered);
    await cards.first().waitFor({ state: "hidden" });
    await search.fill("נרקיס");
    await target.waitFor();
    if (!mobile) {
      await filter.click();
      await search.fill("שולחן 3");
    }

    stage = "partial check-in";
    await button(target, "הגעה חלקית / מתנה").click();
    await checkEditorDuringRefresh(
      page,
      target,
      count,
      mobile ? "list_workspace_rsvps" : "list_seating_layouts",
    );
    await search.fill(member);
    await target.getByText("בקבוצה · " + member).waitFor();
    await checkEditorDuringRefresh(page, target, count, "list_workspace_guest_members");
    stage = "save partial check-in after the refresh";
    await button(target, "שמור הגעה חלקית").click();
    await target.getByText("2 מתוך 4 הגיעו").waitFor();
    await search.fill("");
    if (!mobile) await filter.click();
    await count(1);
    await fixture.verify(3);

    stage = "unavailable RSVP must not show a false zero or stale count";
    const endpoint = API_URL + "/rest/v1/rpc/list_workspace_rsvps*";
    await page.route(endpoint, (route) =>
      route.fulfill({ status: 403, json: { message: "TEST_DENIED" } }),
    );
    await refresh.click();
    await page.getByText(/חלק מנתוני הקבלה לא התרעננו/).waitFor();
    await region.getByText(/לא ניתן לחשב/).waitFor();
    assert.doesNotMatch(await region.innerText(), /\d/);
    await page.unroute(endpoint);
    await refresh.click();
    await count(1);
    await page.getByText(/הרשימה עודכנה/).waitFor();

    stage = "public reply reduces expected count without moving seats or changing arrivals";
    if ((await filter.getAttribute("aria-pressed")) !== "true") await filter.click();
    await fixture.reply(2);
    await refresh.click();
    await count(0);
    assert.equal(await filter.getAttribute("aria-pressed"), "true");
    assert.equal(await cards.count(), 0);
    await filter.click();
    await card(declined).waitFor();
    await card(unanswered).waitFor();
    await target.getByText("אישרו חלקית · 2 מתוך 4").waitFor();
    await target.getByText("2 מתוך 4 הגיעו").waitFor();
    await fixture.verify(2);

    stage = "one extra place after a public reply, without releasing the seat";
    await target.getByText("3 מתוך 4 שובצו").waitFor();
    const extra = target.getByText("מקום אחד יותר ממספר המאשרים", { exact: true });
    await extra.waitFor();
    await button(target, "שיבוץ לשולחן · " + family).click();
    const dialog = page.getByRole("dialog", { name: "שיבוץ לשולחן · " + family });
    await dialog.getByRole("combobox").selectOption({ index: 1 });
    await dialog.getByText("2 מקומות יותר ממספר המאשרים", { exact: true }).waitFor();
    assert.equal(await button(dialog, "שמירת שיבוץ").isEnabled(), true);
    await button(dialog, "סגירה").click();
    await fixture.verify(2);

    stage = "no seating discrepancy inferred from unavailable responses";
    await page.route(endpoint, (route) =>
      route.fulfill({ status: 403, json: { message: "TEST_DENIED" } }),
    );
    await refresh.click();
    await region.getByText(/לא ניתן לחשב/).waitFor();
    await target.getByText("3 מתוך 4 שובצו").waitFor();
    assert.equal(await extra.count(), 0);
    await page.unroute(endpoint);

    stage = "a decline and a subsequent increase leave places and attendance intact";
    await fixture.reply(0);
    await refresh.click();
    await target.getByText("הקבוצה הודיעה שלא תגיע. בדקו את השיבוץ.").waitFor();
    await fixture.verify(0);
    await fixture.reply(4);
    await refresh.click();
    await target.getByText("חסר מקום אחד למאשרים").waitFor();
    await fixture.verify(4);

    stage = "international phone and spaced name in the expected-only list";
    await fixture.reply(3);
    await refresh.click();
    await count(1);
    await target.getByText("3 מתוך 4 שובצו").waitFor();
    assert.doesNotMatch(await target.innerText(), /ממספר המאשרים|בדקו את השיבוץ|חסר מקום/);
    await filter.click();
    await search.fill(unanswered);
    await target.waitFor({ state: "hidden" });
    await search.fill("משפחת  נרקיס");
    await target.waitFor();
    await search.fill(unanswered);
    await target.waitFor({ state: "hidden" });
    await search.fill(dial);
    await target.waitFor();

    stage = "keep the matching card for a gift after the last expected arrival";
    const arrivals = mobile ? 3 : 4;
    if (mobile) {
      await button(target, "הגעה חלקית / מתנה").click();
      await target.getByLabel("מספר אנשים שהגיעו").fill(String(arrivals));
      await button(target, "שמור הגעה חלקית").click();
    } else {
      await button(target, "סמן את כל קבוצת " + family + " כהגיעה").click();
    }
    await count(0);
    await target.getByText(arrivals + " מתוך 4 הגיעו").waitFor();
    assert.equal(await filter.getAttribute("aria-pressed"), "true");
    assert.equal(await search.inputValue(), dial);
    await target.getByLabel("סכום מתנה").fill("318");
    await target.getByLabel("אמצעי תשלום").selectOption("מזומן");
    await button(target, "שמור מתנה").click();
    await page.getByText("318 ₪", { exact: true }).waitFor();
    await fixture.verify(3, arrivals, 318);

    stage = "a new search must exclude the already checked-in group";
    await search.fill("נרקיס");
    await target.waitFor({ state: "hidden" });
    await search.fill(dial);
    assert.equal(await cards.count(), 0);
    await count(0);
    await insertDuringReview(page, mobile, fixture);
    await count(2);
    console.log(
      "PASS reception focus, gap, outage, seats, gift and manual refresh after interrupted review",
      mobile ? "mobile" : "desktop",
    );
  } finally {
    await context.close();
  }
}

const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
try {
  for (const mobile of [false, true]) {
    try {
      await exercise(browser, mobile);
    } catch {
      // Keep raw links, requests and credentials out of test logs.
      throw Error("Reception QA failed at " + stage + (mobile ? " (mobile)" : " (desktop)"));
    }
  }
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
