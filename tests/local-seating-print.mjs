// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-seating-print.mjs <wedding-os-qa directory> [Playwright package root]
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
function checked({ error, data }, action) {
  if (error)
    throw Error("Local fixture failed at " + action + " (" + (error.code ?? "unknown") + ")");
  return data;
}
async function rpc(name, args) {
  return checked(await owner.rpc(name, args), name);
}

const eventName = "החתונה של נועה ויותם";
const member = "אורן שחר";
const phone = "0500000133";
const privateNote = "הערה אישית חסויה";
const layout = "גן הזיתים";
const renamed = "גן הזיתים בחלופה חדשה";
const names = [
  "משפחת הכלה",
  "משפחת החתן",
  "בני דודים",
  "חברים מהצבא",
  "צוות המחלקה",
  "חברי ילדות",
  "מהלימודים",
  "חברים מהעבודה",
  "חברים מהשכונה",
  "קבוצת הריצה",
];
const families = [
  "שחר",
  "זיו",
  "גבע",
  "לביא",
  "גפן",
  "תמיר",
  "גיל",
  "ניצן",
  "אלמוג",
  "גל",
  "שקד",
  "ברק",
  "אור",
  "שדה",
  "חורש",
  "רון",
  "דגן",
  "בר",
  "אילן",
  "שרון",
];

async function seed(userId) {
  const { id: eventId } = checked(
    await owner
      .from("events")
      .update({ event_name: eventName, wedding_date: "2030-06-18" })
      .eq("owner_id", userId)
      .select("id")
      .single(),
    "test event",
  );
  const tables = names.map((name, i) => ({
    id: randomUUID(),
    number: i + 1,
    name,
    shape: ["round", "square", "rectangle"][i % 3],
    capacity: 8,
    x: i < 8 ? 125 + 250 * (i % 4) : i === 8 ? 125 : 875,
    y: i < 4 ? 115 : i < 8 ? 535 : 325,
    rotation: i === 2 ? 30 : 0,
    ...(i < 2 ? { zone: "מול הבמה" } : {}),
    locked: false,
    notes: privateNote,
  }));
  const assignments = [];
  for (const [i, family] of families.entries()) {
    const size = i % 2 ? 3 : 3 + ((i / 2) % 3);
    const [guest] = await rpc("create_workspace_guest", {
      _event_id: eventId,
      _full_name: "משפחת " + family,
      _group_size: size,
      _notes: privateNote,
      ...(i === 0 ? { _phone: phone } : {}),
    });
    const ref = { guestId: guest.id, tableId: tables[Math.floor(i / 2)].id };
    if (i === 0) {
      const person = checked(
        await owner
          .from("guest_members")
          .insert({
            guest_id: guest.id,
            full_name: member,
            position: 0,
            dietary_notes: privateNote,
          })
          .select("id")
          .single(),
        "named participant",
      );
      assignments.push({ ...ref, id: randomUUID(), memberId: person.id, seatNumber: 3, count: 1 });
    }
    assignments.push({
      ...ref,
      id: randomUUID(),
      memberId: null,
      seatNumber: null,
      count: i === 0 ? size - 1 : size,
    });
  }
  const layoutId = randomUUID();
  const [saved] = await rpc("save_seating_layout", {
    _event_id: eventId,
    _layout_id: layoutId,
    _expected_version: null,
    _name: layout,
    _activate: true,
    _plan: {
      hall: { widthMeters: 20, lengthMeters: 13, unit: "m", shape: "rectangle" },
      objects: [
        {
          id: randomUUID(),
          kind: "dance_floor",
          label: "רחבת ריקודים",
          x: 350,
          y: 235,
          width: 300,
          height: 180,
          locked: false,
          rotation: 0,
        },
      ],
      tables,
      assignments,
    },
  });
  assert.equal(saved.id, layoutId);
}

async function print(page, paper, orientation, content, dirty) {
  await page.getByLabel("גודל דף לייצוא PDF").selectOption(paper);
  await page.getByLabel("כיוון דף לייצוא PDF").selectOption(orientation);
  await page.getByLabel("תוכן לייצוא PDF").selectOption(content);
  // Let Chromium produce the PDF with the real page CSS instead of opening an OS dialog.
  await page.evaluate(() => {
    window.printInvoked = false;
    window.print = () => {
      window.printInvoked = true;
    };
  });
  await page.getByRole("button", { name: /הדפסה.*PDF/ }).click();
  assert.equal(await page.evaluate(() => window.printInvoked), true);
  await page.emulateMedia({ media: "print" });
  try {
    const sheet = page.locator(".seating-print-sheet");
    await sheet.waitFor();
    const text = await sheet.innerText();
    for (const value of [
      eventName,
      "2030",
      dirty ? renamed : layout,
      dirty ? "שינויים שלא נשמרו" : "גרסה שמורה",
      "69 משובצים",
      "11 מקומות פנויים",
      ...names,
    ])
      assert.ok(text.includes(value), "Missing print label: " + value);
    assert.ok(!text.includes(privateNote) && !text.replace(/\D/g, "").includes(phone));
    assert.equal(await sheet.locator(".seating-print-board").count(), content === "list" ? 0 : 1);
    assert.equal(
      await sheet.locator(".seating-print-table").count(),
      content === "map" ? 0 : names.length,
    );
    for (const value of [member, "מושב 3", "משפחת שרון"])
      assert.equal(text.includes(value), content !== "map", value);
    const pdf = await page.pdf({
      path: resolve(directory, "print-133-" + content + ".pdf"),
      preferCSSPageSize: true,
      printBackground: true,
      displayHeaderFooter: false,
    });
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    const pages = pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length ?? 0;
    assert.equal(pages, content === "map" ? 1 : 2, content + " pages");
    console.log(content, paper, orientation, pages, "pages");
  } finally {
    await page.emulateMedia({ media: "screen" });
  }
}

async function run(browser) {
  const credentials = {
    email: "qa-print-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "create test owner",
  );
  let context;
  try {
    checked(await owner.auth.signInWithPassword(credentials), "sign in");
    await seed(user.id);
    context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    try {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(credentials.email);
      await page.locator('input[type="password"]').fill(credentials.password);
      await page.getByRole("button", { name: "התחבר", exact: true }).click();
      await page.waitForURL(app + "/dashboard");
    } catch {
      throw Error("Local browser login failed");
    }
    await page.goto(app + "/seating");
    await page
      .locator(".seating-print-table")
      .filter({ hasText: member })
      .waitFor({ state: "attached" });
    await print(page, "A4", "landscape", "both", false);
    await print(page, "A3", "landscape", "map", false);
    await page.getByLabel("שם הסקיצה", { exact: true }).fill(renamed);
    await print(page, "A4", "portrait", "list", true);

    const choice = page.getByRole("region", { name: "חלופות סקיצה" }).getByRole("combobox");
    const savedId = await choice.inputValue();
    await page.getByRole("button", { name: "סקיצה חדשה", exact: true }).click();
    const sheet = page.locator(".seating-print-sheet");
    assert.match(await sheet.textContent(), /טיוטה מקומית/);
    assert.match(await sheet.textContent(), /אין שולחנות/);
    await choice.selectOption(savedId);
    await page.getByLabel("שם הסקיצה", { exact: true }).fill(layout);
    assert.match(await sheet.textContent(), /גרסה שמורה/);
    await page.getByLabel("רוחב (מטרים)", { exact: true }).fill("8");
    await page.getByRole("button", { name: "החל מידות", exact: true }).click();
    await page.getByLabel("תוכן לייצוא PDF").selectOption("map");
    await page.emulateMedia({ media: "print" });
    assert.match(await sheet.innerText(), /חריגות לבדיקה/);
    // At x=875 the right-hand tables are now outside the hall (width 400).
    assert.ok(
      await sheet.locator(".seating-print-board").evaluate((svg) => {
        const frame = svg.viewBox.baseVal;
        const drawing = svg.getBBox();
        return (
          drawing.x + drawing.width > 875 &&
          frame.x <= drawing.x &&
          frame.y <= drawing.y &&
          frame.x + frame.width >= drawing.x + drawing.width &&
          frame.y + frame.height >= drawing.y + drawing.height
        );
      }),
      "Print view must include the whole drawing after a hall resize",
    );
    await page.emulateMedia({ media: "screen" });

    // A failed names request must also block the browser's own print shortcut.
    await page.route("**/rest/v1/rpc/list_workspace_guests*", (route) =>
      route.fulfill({ status: 403, json: { message: "Test denial" } }),
    );
    await page.goto(app + "/seating");
    await page.getByText(/נתוני המוזמנים בשיבוצים חסרים/).waitFor();
    assert.ok(await page.getByRole("button", { name: /הדפסה.*PDF/ }).isDisabled());
    assert.equal(await sheet.count(), 0);
    await page.getByLabel("תוכן לייצוא PDF").selectOption("map");
    await sheet.waitFor({ state: "attached" });
    assert.equal(await sheet.locator(".seating-print-table").count(), 0);
    assert.ok(!(await sheet.textContent()).includes(member));
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id), "delete test owner");
    }
  }
}

const browser = await chromium.launch();
try {
  await run(browser);
} finally {
  await browser.close();
}
console.log("PASS local PDF export, saved and modified layouts, named seat, privacy, pagination");
