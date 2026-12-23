// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-reception-seating.mjs <wedding-os-qa directory> [Playwright package root]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

const [, , directory, packageRoot] = process.argv;
if (
  !directory ||
  !/^project_id\s*=\s*"wedding-os-qa"\s*$/m.test(
    readFileSync(resolve(directory, "supabase/config.toml"), "utf8"),
  )
)
  throw Error("Select the isolated wedding-os-qa workspace");

function localKeys() {
  try {
    return JSON.parse(
      execFileSync("supabase", ["status", "--workdir", directory, "-o", "json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    throw Error("Unable to read local Supabase status");
  }
}
const { API_URL, ANON_KEY, SERVICE_ROLE_KEY } = localKeys();
if (API_URL !== "http://127.0.0.1:54321" || !ANON_KEY || !SERVICE_ROLE_KEY)
  throw Error("Local keys required");

const app = "http://127.0.0.1:8097";
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
};
const service = createClient(API_URL, SERVICE_ROLE_KEY, options);
const owner = createClient(API_URL, ANON_KEY, options);
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");
const group = "משפחת גבעוני";
const assigned = "תמר שקד";
const unassigned = "ניר תבור";
const privateNote = "הערה חסויה לקבלת פנים";
const button = (root, name) => root.getByRole("button", { name, exact: true });

function checked({ error, data }, action) {
  if (error)
    throw Error("Local fixture failed at " + action + " (" + (error.code ?? "unknown") + ")");
  return data;
}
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
  const first = table(2, "אורנים כחולים", 250);
  const second = table(8, "רקפות זהב", 750);
  const other = table(11, "סביונים כתומים", 500);
  const primary = await saveLayout(
    eventId,
    "אולם הגבעות",
    [first, second],
    [
      { id: randomUUID(), tableId: first.id, guestId, memberId, count: 1, seatNumber: 3 },
      { id: randomUUID(), tableId: second.id, guestId, memberId: null, count: 2, seatNumber: null },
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
  return alternate;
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
  await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
  const page = await context.newPage();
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
async function checkReception(page, alternate) {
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
    await card.getByText("רקפות זהב").waitFor();
    await card.getByText("מושב 3").waitFor();
    await card.getByText("אישרו חלקית · 3 מתוך 4").waitFor();
    await card.getByText("0 מתוך 4 הגיעו").waitFor();
    assert.ok(!(await card.innerText()).includes("סביונים כתומים"));
    await checkScreen(page, card);
  };
  await enter.click();
  await checkSplit();
  for (const query of [
    "שולחן 2",
    "אורנים כחולים",
    "שולחן רקפות זהב",
    group,
    assigned,
    unassigned,
  ]) {
    // One group in scope. Force it out of the results before each positive search.
    await search.fill("שולחן 999");
    await card.waitFor({ state: "hidden" });
    await search.fill(query);
    await mapButton.waitFor();
  }
  assert.ok(memberOffsets.includes(0) && memberOffsets.includes(1));
  await mapButton.click();
  const dialog = page.getByRole("dialog", { name: "שולחן 2 · אורנים כחולים" });
  await dialog.getByRole("img", { name: "סקיצת האולם · שולחן 2 מודגש" }).waitFor();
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

  if (alternate) {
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
    await page.unroute(layoutRpc);
    await refresh.click();
    await checkSplit();
  }
}

const browser = await chromium.launch();
let userId;
try {
  const email = "qa-reception-" + randomUUID() + "@example.test";
  const password = randomUUID() + randomUUID();
  userId = checked(
    await service.auth.admin.createUser({ email, password, email_confirm: true }),
    "create user",
  ).user.id;
  checked(await owner.auth.signInWithPassword({ email, password }), "sign in");
  const alternate = await seed(userId);
  for (const mobile of [false, true]) {
    const page = await login(browser, mobile, email, password);
    await checkReception(page, mobile ? alternate : null);
    await page.context().close();
  }
} finally {
  try {
    await browser.close();
  } finally {
    if (userId) checked(await service.auth.admin.deleteUser(userId), "remove local user");
  }
}
console.log(
  "PASS desktop and mobile reception, member pagination, split seating, RSVP, partial arrival, map refresh, replacement and recovery",
);
