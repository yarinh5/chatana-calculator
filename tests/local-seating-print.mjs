// Start tests/local-browser-qa.mjs first. Append --touch to check touch editing instead.
// node tests/local-seating-print.mjs <local QA directory> [Playwright package root] [--realtime]
// Append --download [--webkit] for actual file downloads instead of Chromium print emulation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const directory = process.argv[2];
const downloadTest = process.argv.includes("--download");
const { API_URL, ANON_KEY, app, service, chromium, webkit, checked } = localAuthFixture(false);
const owner = createClient(API_URL, ANON_KEY, {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: (url, init) => fetch(url, { ...init, redirect: "error" }) },
});
async function rpc(name, args) {
  return checked(await owner.rpc(name, args), name);
}

const eventName = "החתונה של נועה ויותם";
const privatePath = "/rsvp/qa-print-private";
const member = "אורן שחר";
const phone = "0500000133";
const privateNote = "הערה אישית חסויה";
const unseated = "משפחת טרם שובצה";
const layout = "גן הזיתים";
const renamed = "גן הזיתים בחלופה חדשה";
const names = [
  "משפחת הכלה",
  "משפחת החתן",
  "", // Table 3 has custom seats but no name. It still needs a map key.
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
      .update({ wedding_date: "2030-06-18" })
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
    ...(i === 2 ? { seatsBySide: { top: 4, right: 0, bottom: 3, left: 1 } } : {}),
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
  return eventId;
}

const downloadButton = (page) => page.getByRole("button", { name: "הורדת PDF", exact: true });

async function checkInterruptedDownloads(page) {
  const downloads = [];
  const record = (file) => downloads.push(file);
  page.on("download", record);
  // Hold the real page encoder while the user removes names from the export.
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      HTMLCanvasElement.prototype.toBlob = encode;
      window.finishEncoding = () => encode.apply(this, args);
    };
  });
  const content = page.getByLabel("תוכן לייצוא PDF");
  await content.selectOption("list");
  await downloadButton(page).click();
  await page.waitForFunction(() => typeof window.finishEncoding === "function");
  await content.selectOption("map");
  await page.evaluate(() => window.finishEncoding());
  await page.getByText(/אפשרויות הייצוא השתנו/).waitFor();

  // A browser that cannot encode a page must not produce a partial file.
  await content.selectOption("list");
  await page.evaluate(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback) {
      HTMLCanvasElement.prototype.toBlob = encode;
      callback(null);
    };
  });
  await downloadButton(page).click();
  await page.getByText(/לא ניתן להכין את הקובץ/).waitFor();
  await downloadButton(page).click({ trial: true });
  page.off("download", record);
  assert.equal(downloads.length, 0, "Stale or failed export triggered a download");
}

async function downloadPdf(page, paper, orientation, content, file = content, people = []) {
  await page.getByLabel("גודל דף לייצוא PDF").selectOption(paper);
  await page.getByLabel("כיוון דף לייצוא PDF").selectOption(orientation);
  await page.getByLabel("תוכן לייצוא PDF").selectOption(content);
  // The PDF contains raster pages. Inspect the actual drawing calls for private
  // data and seat labels, and inspect the downloaded bytes for size and pagination.
  await page.evaluate(() => {
    const draw = CanvasRenderingContext2D.prototype.fillText;
    const labels = [];
    CanvasRenderingContext2D.prototype.fillText = function (...args) {
      labels.push(args[0]);
      return draw.apply(this, args);
    };
    window.exportLabels = () => {
      CanvasRenderingContext2D.prototype.fillText = draw;
      return labels.join(" ");
    };
  });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    downloadButton(page).click(),
  ]);
  assert.equal(download.suggestedFilename(), "seating-plan.pdf");
  const path = resolve(directory, "direct-" + file + ".pdf");
  await download.saveAs(path);
  const bytes = (await readFile(path)).toString("latin1");
  assert.ok(bytes.startsWith("%PDF-") && bytes.trimEnd().endsWith("%%EOF"));
  const pages = bytes.match(/\/Type\s*\/Page\b/g)?.length ?? 0;
  assert.ok(pages >= (content === "both" || file === "multipage" ? 2 : 1), file + " page count");
  const sizes = [...bytes.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g)];
  assert.ok(sizes.length);
  const sides = paper === "A4" ? [595, 842] : [842, 1191];
  if (orientation === "landscape") sides.reverse();
  for (const [, width, height] of sizes)
    assert.ok(Math.abs(width - sides[0]) < 1 && Math.abs(height - sides[1]) < 1, file + " size");
  const normalize = (value) => value.replace(/[\s\u200e\u200f\u2066-\u2069]/gu, "");
  const labels = normalize(await page.evaluate(() => window.exportLabels()));
  for (const value of [privateNote, phone, privatePath, unseated, "נותרו לשיבוץ בחלופה זו"])
    assert.ok(!labels.includes(normalize(value)), "Private data drawn in export");
  const expected = people.length ? people : [member, "משפחת שרון", "מושב 3"];
  for (const value of expected)
    assert.equal(labels.includes(normalize(value)), content !== "map", file + " · " + value);
  for (const value of [
    eventName,
    "2030",
    people.length ? "48 משובצים" : "69 משובצים",
    file === "list" ? "שינויים שלא נשמרו" : "גרסה שמורה",
    file === "list" ? renamed : people.length ? "אולם הרימונים" : layout,
  ])
    assert.ok(labels.includes(normalize(value)), file + " · " + value);
  console.log("direct-" + file, paper, orientation, pages, "pages");
}

async function print(page, paper, orientation, content, dirty) {
  if (downloadTest) return downloadPdf(page, paper, orientation, content);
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
    assert.ok(!text.includes(unseated));
    assert.ok(!(await page.locator("body").innerText()).includes(unseated));
    for (const value of [
      eventName,
      "2030",
      dirty ? renamed : layout,
      dirty ? "שינויים שלא נשמרו" : "גרסה שמורה",
      "69 משובצים",
      "11 מקומות פנויים",
      ...names.map((name, i) => name || `שולחן ${i + 1}`),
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
    const custom = sheet
      .locator(content === "map" ? ".seating-print-table-legend li" : ".seating-print-table")
      .filter({ hasText: "שולחן 3" })
      .locator(".seating-print-sides");
    assert.equal(await sheet.locator(".seating-print-sides").count(), 1);
    assert.match(await custom.innerText(), /לפני סיבוב של 30°/);
    assert.deepEqual(await custom.locator('bdi[dir="rtl"]').allTextContents(), [
      "למעלה 1–4",
      "למטה 5–7",
      "משמאל 8",
    ]);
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

// One banquet table can span several printed pages. It must remain identifiable
// on each page, without disclosing guest names in map-only exports.
async function printLargeHall(page, eventId) {
  const count = 48;
  const [family] = await rpc("create_workspace_guest", {
    _event_id: eventId,
    _full_name: "משפחת אורן המורחבת",
    _group_size: count,
    _phone: phone,
    _notes: privateNote,
  });
  const members = checked(
    await owner
      .from("guest_members")
      .insert(
        Array.from({ length: count }, (_, i) => ({
          guest_id: family.id,
          position: i,
          full_name:
            ["מעין", "נעמי", "יובל", "אביגיל", "מתן", "רעות", "אלון", "גילי"][i % 8] +
            " " +
            families[Math.floor(i / 8)] +
            " בן־עמי",
          dietary_notes: privateNote,
        })),
      )
      .select("id,full_name,position")
      .order("position"),
    "long table members",
  );
  assert.equal(members.length, count);
  const head = {
    id: randomUUID(),
    number: 11,
    name: "המשפחה המורחבת",
    shape: "rectangle",
    capacity: count,
    seatsBySide: { top: 22, right: 2, bottom: 22, left: 2 },
    x: 1000,
    y: 180,
    rotation: 0,
    widthMeters: 15,
    depthMeters: 1.6,
    zone: "ליד הבמה",
    locked: false,
  };
  const layoutId = randomUUID();
  const tables = [
    head,
    ...Array.from({ length: 24 }, (_, i) => ({
      id: randomUUID(),
      number: 12 + i,
      name: i < names.length ? names[i] : "",
      shape: i % 2 ? "square" : "round",
      capacity: 10,
      x: 250 + (i % 6) * 300,
      y: 460 + Math.floor(i / 6) * 295,
      rotation: i === 1 ? 30 : 0,
      locked: false,
    })),
  ];
  await rpc("save_seating_layout", {
    _event_id: eventId,
    _layout_id: layoutId,
    _expected_version: null,
    _name: "אולם הרימונים",
    _activate: true,
    _plan: {
      hall: { widthMeters: 40, lengthMeters: 30, unit: "m", shape: "rectangle" },
      objects: [
        {
          id: randomUUID(),
          kind: "entrance",
          label: "כניסה",
          x: 75,
          y: 90,
          width: 180,
          height: 115,
          rotation: 0,
          locked: false,
        },
      ],
      tables,
      assignments: members.map((m, i) => ({
        id: randomUUID(),
        guestId: family.id,
        memberId: m.id,
        tableId: head.id,
        count: 1,
        seatNumber: i + 1,
      })),
    },
  });
  await page.goto(app + "/seating");
  const sheet = page.locator(".seating-print-sheet");
  await sheet
    .locator(".seating-print-table")
    .filter({ hasText: members.at(-1).full_name })
    .waitFor({ state: "attached" });
  if (downloadTest) {
    const people = [...members.map((person) => person.full_name), "מושב 48"];
    await downloadPdf(page, "A4", "landscape", "list", "multipage", people);
    // Synthetic local background. No upload or image metadata belongs in the download.
    const backdrop = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 400;
      canvas.height = 300;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#f5dcb0";
      ctx.fillRect(0, 0, 400, 300);
      ctx.fillStyle = "#83accc";
      ctx.fillRect(0, 0, 22, 300);
      return canvas.toDataURL().split(",")[1];
    });
    await page.getByLabel("בחרו תמונת אולם").setInputFiles({
      name: "synthetic-plan.png",
      mimeType: "image/png",
      buffer: Buffer.from(backdrop, "base64"),
    });
    await page.getByLabel("תוכן לייצוא PDF").selectOption("both");
    await sheet.locator(".seating-print-board image").waitFor({ state: "attached" });
    return downloadPdf(page, "A3", "portrait", "both", "large", people);
  }
  for (const [paper, orientation, content] of [
    ["A4", "landscape", "both"],
    ["A4", "portrait", "map"],
    ["A4", "portrait", "list"],
    ["A3", "portrait", "list"],
    ["A3", "landscape", "both"],
  ]) {
    await page.getByLabel("גודל דף לייצוא PDF").selectOption(paper);
    await page.getByLabel("כיוון דף לייצוא PDF").selectOption(orientation);
    await page.getByLabel("תוכן לייצוא PDF").selectOption(content);
    await page.emulateMedia({ media: "print" });
    const text = await sheet.innerText();
    assert.ok(!text.includes(privateNote) && !text.replace(/\D/g, "").includes(phone));
    assert.ok(text.includes("48 משובצים"));
    for (const person of members) assert.equal(text.includes(person.full_name), content !== "map");
    if (content !== "list") {
      const labels = await sheet.locator(".seating-print-board text").evaluateAll((nodes) =>
        nodes.map((node) => {
          const { a, b } = node.getScreenCTM();
          return {
            text: node.textContent,
            points: (parseFloat(getComputedStyle(node).fontSize) * Math.hypot(a, b) * 72) / 96,
          };
        }),
      );
      for (const table of tables) {
        const label = labels.find((item) => item.text === String(table.number));
        assert.ok(
          label?.points >= 9,
          `Table ${table.number} on ${paper} is missing or too small (${label?.points} pt)`,
        );
      }
    }
    const cards = sheet.locator(".seating-print-table");
    const seatKey = "למעלה 1–22 · מימין 23–24 · למטה 25–46 · משמאל 47–48";
    if (content === "map") {
      assert.equal(await cards.count(), 0);
      const key = sheet.locator(".seating-print-table-legend li");
      assert.equal(await key.count(), tables.length);
      const description = await key.filter({ hasText: head.name }).innerText();
      for (const detail of ["שולחן 11", "48/48", head.zone, seatKey])
        assert.ok(description.includes(detail));
    } else {
      const parts = cards.filter({ hasText: head.name });
      const sections = await parts.count();
      assert.ok(sections > 1);
      for (let i = 0; i < sections; i++) {
        const title = await parts.nth(i).innerText();
        for (const detail of [
          "שולחן 11",
          "48/48",
          head.zone,
          seatKey,
          `חלק ${i + 1} מתוך ${sections}`,
        ])
          assert.ok(title.includes(detail));
      }
      assert.deepEqual(
        await parts
          .locator("li")
          .evaluateAll((rows) =>
            rows.map((row) => [
              row.querySelector("span").textContent,
              row.querySelector("bdi").textContent,
            ]),
          ),
        members.map((person, i) => ["מושב " + (i + 1), person.full_name]),
      );
    }
    const file = "banquet-" + paper + "-" + content;
    const bytes = await page.pdf({
      path: resolve(directory, file + ".pdf"),
      preferCSSPageSize: true,
      printBackground: true,
      displayHeaderFooter: false,
    });
    const pages = bytes.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length;
    console.log(file, pages, "pages");
    await page.emulateMedia({ media: "screen" });
  }
}

async function checkTouch(page, eventId, guestId) {
  page.setDefaultTimeout(7000);
  const canvas = page.getByRole("img", { name: /^סקיצת אולם/ });
  const table = canvas.locator("[data-seating-table-id]").first();
  const floor = canvas.locator('[aria-label^="רחבת ריקודים,"]');
  const sheet = page.getByRole("dialog", { name: /^פרטי / });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const undo = button("בטל פעולה");
  const save = button("שמור סקיצה");
  const layouts = () => rpc("list_seating_layouts", { _event_id: eventId });
  const [original] = await layouts();
  const position = (node) => node.getAttribute("transform");
  const view = () => canvas.getAttribute("viewBox");
  const baseView = await view();
  const fit = async () => {
    await button("התאם למסך").tap();
    await canvas.and(page.locator(`svg[viewBox="${baseView}"]`)).waitFor();
  };
  const start = await position(table);
  const floorStart = await position(floor);
  const screen = async (x, y) =>
    canvas.evaluate(
      async (svg, [x, y]) => {
        svg.scrollIntoView({ block: "center", behavior: "instant" });
        await new Promise(requestAnimationFrame);
        const p = new DOMPoint(x, y).matrixTransform(svg.getScreenCTM());
        return { x: Math.round(p.x), y: Math.round(p.y) };
      },
      [x, y],
    );
  // Real browser pointer capture and cancellation require touch input, not JS-dispatched events.
  const session = await page.context().newCDPSession(page);
  const touch = async (type, ...points) => {
    await session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(({ x, y }, id) => ({ id: id + 1, x, y })),
    });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    // Model the time to lift a finger and reach the toolbar. Immediately after
    // a flick Chromium can send both pointer events without emitting a click.
    if (type === "touchEnd") await page.waitForTimeout(220);
  };
  const move = (p, dx, dy) => ({ x: p.x + dx, y: p.y + dy });
  const gesture = async (p, dx, dy, cancel = false) => {
    await touch("touchStart", p);
    await touch("touchMove", move(p, dx, dy));
    await touch(cancel ? "touchCancel" : "touchEnd");
  };
  assert.ok(await save.isDisabled());
  assert.ok(await undo.isDisabled());
  assert.equal(start, "translate(125 115) rotate(0)");
  for (const [node, x, y] of [
    [table, 125, 115],
    [floor, 500, 325],
  ]) {
    const initial = await position(node);
    await gesture(await screen(x, y), 3, 2);
    await sheet.waitFor();
    assert.equal(
      await position(node),
      initial,
      "Opening details with a small finger movement changed the plan",
    );
    await button("סגור").tap();
    await sheet.waitFor({ state: "hidden" });
    assert.ok(await undo.isDisabled());
    assert.ok(await save.isDisabled());
  }
  // A tap must not snap the table or move a multi-selection either.
  const snap = page.getByRole("button", { name: /הצמדה לרשת/ });
  await snap.tap();
  assert.equal(await snap.getAttribute("aria-pressed"), "true");
  const selection = page.locator("details").filter({ hasText: "בחירה מרובה ויישור" });
  await selection.locator("summary").tap();
  assert.ok(await selection.getByRole("checkbox", { name: "רחבת ריקודים" }).isChecked());
  await selection.getByRole("checkbox", { name: /משפחת הכלה/ }).tap();
  await selection.locator("summary").filter({ hasText: "2 נבחרו" }).waitFor();
  await selection.locator("summary").tap();
  await gesture(await screen(125, 115), 4, 2);
  await sheet.waitFor();
  assert.equal(await position(table), start);
  assert.equal(await position(floor), floorStart);
  assert.ok(await undo.isDisabled());
  await button("סגור").tap();
  await snap.tap();
  await snap.and(page.locator('[aria-pressed="false"]')).waitFor();
  const p = await screen(125, 115);
  await gesture(p, 32, 28, true);
  assert.equal(await position(table), start);
  assert.ok(await undo.isDisabled());
  const first = await screen(380, 325);
  const second = await screen(620, 325);
  await touch("touchStart", first, second);
  await touch("touchMove", move(first, -30, 4), move(second, 30, 4));
  await touch("touchEnd");
  assert.ok(Number((await view()).split(" ")[2]) < 1000, "Pinch should zoom in");
  assert.equal(await position(floor), floorStart);
  assert.ok(await undo.isDisabled());
  await fit();
  await gesture(await screen(250, 325), 30, -6);
  assert.notEqual(await view(), baseView, "Pan should change the viewport");
  await fit();
  assert.ok(await save.isDisabled());
  // Returning close to the start of a deliberate drag must not open details.
  const origin = await screen(125, 115);
  await touch("touchStart", origin);
  await touch("touchMove", move(origin, 28, 12));
  await touch("touchMove", move(origin, 2, 1));
  await touch("touchEnd");
  assert.equal(await sheet.count(), 0);
  await undo.tap();
  assert.equal(await position(table), start);
  await gesture(await screen(125, 115), 30, 27);
  const moved = await position(table);
  assert.notEqual(moved, start);
  assert.equal(await sheet.count(), 0);
  await undo.tap();
  assert.equal(await position(table), start);
  await button("בצע שוב").tap();
  assert.equal(await position(table), moved);
  await table.tap();
  await sheet.waitFor();
  await sheet.getByRole("combobox", { name: /קבוצת הזמנה/ }).selectOption(guestId);
  await sheet.getByRole("spinbutton", { name: "מספר אנשים מהקבוצה" }).fill("2");
  await button("שבצו לשולחן").tap();
  assert.equal(await table.getAttribute("data-seating-occupancy"), "full");
  await button("סגור").tap();
  await page.setViewportSize({ width: 844, height: 390 });
  assert.equal(await position(table), moved);
  assert.deepEqual(await layouts(), [original], "Only explicit save should persist a move");
  const saved = page.waitForResponse(
    (r) => r.url().includes("/rpc/save_seating_layout") && r.request().method() === "POST",
  );
  await save.tap();
  assert.ok((await saved).ok());
  await page.getByText(/הסקיצה נטענה מהאירוע/).waitFor();
  const [updated] = await layouts();
  assert.equal(updated.version, original.version + 1);
  assert.equal(updated.plan.assignments.length, original.plan.assignments.length + 1);
  const added = updated.plan.assignments.filter((a) => a.guestId === guestId);
  assert.equal(added.length, 1);
  assert.equal(added[0].count, 2);
  assert.equal(added[0].tableId, original.plan.tables[0].id);
  assert.deepEqual(
    updated.plan.assignments.filter((a) => a.guestId !== guestId),
    original.plan.assignments,
    "Existing groups and named seats must not change",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await table.waitFor();
  assert.equal(await position(table), moved);
  assert.equal(await position(floor), floorStart);
  assert.equal(await table.getAttribute("data-seating-occupancy"), "full");
  assert.ok(await save.isDisabled());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
}

const touchTest = process.argv.includes("--touch");

async function run(browser) {
  const credentials = {
    email: "qa-print-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({
      ...credentials,
      email_confirm: true,
      user_metadata: { full_name: "QA " + privatePath },
    }),
    "create test owner",
  );
  let context;
  try {
    checked(await owner.auth.signInWithPassword(credentials), "sign in");
    const eventId = await seed(user.id);
    if (!touchTest) {
      const [other] = await rpc("create_workspace_guest", {
        _event_id: eventId,
        _full_name: unseated,
        _group_size: 2,
      });
      await rpc("set_guest_rsvp_state", { _guest_id: other.id, _status: "confirmed" });
    }
    const [guest] = touchTest
      ? await rpc("create_workspace_guest", {
          _event_id: eventId,
          _full_name: "משפחת בדיקת מגע",
          _group_size: 2,
        })
      : [];
    context = await browser.newContext({
      viewport: touchTest ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      isMobile: touchTest,
      hasTouch: touchTest,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) =>
      [app, API_URL].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321|45321)\/)/, (ws) =>
      ws.close(),
    );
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
    if (touchTest) {
      await checkTouch(page, eventId, guest.id);
      return;
    }
    // An owner can still identify the original event. A printed copy is shared with others.
    await page
      .getByText("האירוע של QA " + privatePath, { exact: true })
      .first()
      .waitFor();
    await page.emulateMedia({ media: "print" });
    const shared = await page.locator(".seating-print-sheet").innerText();
    assert.ok(!shared.includes(privatePath), "A private invitation path appeared in print");
    assert.ok(shared.includes("החתונה שלנו"));
    await page.emulateMedia({ media: "screen" });
    checked(
      await owner
        .from("events")
        .update({ event_name: eventName })
        .eq("id", eventId)
        .select("id")
        .single(),
      "correct event name",
    );
    await page.reload();
    await page
      .locator(".seating-print-table")
      .filter({ hasText: member })
      .waitFor({ state: "attached" });
    const summary = page.getByRole("region", { name: "סיכום הושבה", exact: true });
    await summary.getByText("מאשרים שטרם שובצו", { exact: true }).click();
    await summary.getByText(unseated, { exact: true }).waitFor();
    await print(page, "A4", "landscape", "both", false);
    await print(page, "A3", "landscape", "map", false);
    if (downloadTest) {
      await page.setViewportSize({ width: 390, height: 844 });
      await checkInterruptedDownloads(page);
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      );
    }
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
    if (downloadTest) assert.ok(await downloadButton(page).isDisabled());
    assert.equal(await sheet.count(), 0);
    await page.getByLabel("תוכן לייצוא PDF").selectOption("map");
    await sheet.waitFor({ state: "attached" });
    assert.equal(await sheet.locator(".seating-print-table").count(), 0);
    assert.ok(!(await sheet.textContent()).includes(member));
    if (downloadTest) await downloadPdf(page, "A4", "portrait", "map", "denied-map");
    await page.unroute("**/rest/v1/rpc/list_workspace_guests*");
    await printLargeHall(page, eventId);
  } finally {
    try {
      await context?.close();
    } finally {
      checked(await service.auth.admin.deleteUser(user.id), "delete test owner");
    }
  }
}

const browser = await (
  downloadTest && process.argv.includes("--webkit") ? webkit : chromium
).launch();
try {
  await run(browser);
} finally {
  await browser.close();
}
if (touchTest)
  console.log(
    "PASS touch tap, cancelled drag, pan, pinch, undo/redo, assignment, rotation, save and reload",
  );
else
  console.log("PASS local PDF export, saved and modified layouts, named seat, privacy, pagination");
