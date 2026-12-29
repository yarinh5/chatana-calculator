// Start tests/local-browser-qa.mjs first, then run:
// node tests/local-seating-background.mjs <wedding-os-qa directory> [Playwright package root]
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
const require = createRequire(packageRoot ? resolve(packageRoot, "package.json") : import.meta.url);
const { chromium } = require("playwright");
const button = (root, name) => root.getByRole("button", { name, exact: true });

const bucketName = "wedding-documents";
const bucket = service.storage.from(bucketName);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function checked({ error, data }, action) {
  if (error) throw Error("Local seating fixture failed at " + action);
  return data;
}
async function objects(eventId) {
  return checked(await bucket.list(eventId + "/seating"), "list seating images");
}

// Auth deletion cascades the layouts. Only finish cleanup jobs for this test's
// disposable event, never drain or acknowledge the rest of the local outbox.
async function cleanup(userId, eventId, attempts) {
  const prefix = eventId + "/seating/";
  const paths = new Set(attempts);
  try {
    if (!eventId) return;
    // Storage ownership can prevent deletion of an Auth user.
    const present = await objects(eventId);
    for (const row of present) {
      if (!uuid.test(row.name)) throw Error("Unexpected local image name");
      const path = prefix + row.name;
      paths.add(path);
      checked(await bucket.remove([path]), "remove test image");
    }
  } finally {
    checked(await service.auth.admin.deleteUser(userId), "delete test owner");
  }
  const jobs = async () =>
    checked(
      await service.rpc("list_pending_document_cleanup", { _limit: 100 }),
      "read cleanup jobs",
    )
      .map((job) => job.object_path)
      .filter((path) => path.startsWith(prefix));
  for (const job of await jobs()) paths.add(job);
  for (const path of paths) {
    if (!path.startsWith(prefix) || !uuid.test(path.slice(prefix.length)))
      throw Error("Unexpected local image path");
    assert.equal(
      checked(
        await service.rpc("complete_document_cleanup", { _object_path: path }),
        "complete image cleanup",
      ),
      true,
    );
  }
  assert.equal((await objects(eventId)).length, 0);
  assert.equal((await jobs()).length, 0);
}

async function png(page) {
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 96;
    canvas.height = 60;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#c1e4ff";
    ctx.fillRect(0, 0, 96, 60);
    ctx.fillStyle = "#006377";
    ctx.fillRect(12, 10, 28, 36);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  return {
    name: "synthetic-floor.png",
    mimeType: "image/png",
    buffer: Buffer.from(encoded, "base64"),
  };
}

async function checkLayout(region) {
  assert.ok(
    await region.evaluate(
      (el) =>
        getComputedStyle(el).direction === "rtl" &&
        el.scrollWidth <= el.clientWidth &&
        document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
    "RTL or horizontal overflow in seating",
  );
}

async function exercise(page, owner, eventId, attempts, mobile) {
  const layouts = async () =>
    checked(
      await owner.rpc("list_seating_layouts", { _event_id: eventId }),
      "read saved alternatives",
    );
  const controls = page.getByRole("region", { name: "חלופות סקיצה" });
  const choice = controls.getByRole("combobox");
  const save = button(controls, "שמור סקיצה");
  const region = page.getByRole("region", { name: "תמונת רקע לסקיצה" });
  const remove = button(region, "הסר רקע");
  const image = page.getByRole("img", { name: /^סקיצת אולם/ }).locator("image");
  const fit = region.getByRole("combobox", { name: /התאמה/ });
  const scale = region.getByRole("slider", { name: /קנה מידה/ });
  const opacity = region.getByRole("slider", { name: /שקיפות/ });
  const checkImage = async () => {
    await image.waitFor();
    assert.equal(await fit.inputValue(), "cover");
    assert.equal(Number(await scale.inputValue()), 1.25);
    assert.equal(Number(await opacity.inputValue()), 0.65);
    // Verify the referenced image actually decodes. Keep object URLs inside Chromium.
    const geometry = await image.evaluate(async (el) => {
      const probe = new Image();
      probe.src = el.href.baseVal;
      try {
        await probe.decode();
      } catch {
        return null;
      }
      if (probe.naturalWidth !== 96 || probe.naturalHeight !== 60) return null;
      return ["x", "y", "width", "height", "opacity"].map((name) => Number(el.getAttribute(name)));
    });
    assert.ok(geometry && geometry[2] > 0 && geometry[3] > 0 && geometry[4] === 0.65);
    await checkLayout(region);
    return geometry;
  };
  const saveDraft = async () => {
    await save.click();
    await controls.locator("button:disabled").filter({ hasText: "שמור סקיצה" }).waitFor();
    await page.getByText("הסקיצה נשמרה בסביבת העבודה.", { exact: true }).waitFor();
  };

  await page.goto(app + "/seating");
  const input = region.locator('input[type="file"]:enabled');
  await input.waitFor();
  const sourceId = await choice.inputValue();
  if (!mobile) {
    await input.setInputFiles({
      name: "invalid.png",
      mimeType: "image/png",
      buffer: Buffer.from("invalid"),
    });
    await region.getByText(/לא הצלחנו לפענח/).waitFor();
    assert.equal(await button(region, "צרפו לשמירת הסקיצה").count(), 0);
    await button(region, "בטלו תצוגה מקדימה").click();
    const large = await png(page);
    await input.setInputFiles({
      ...large,
      buffer: Buffer.concat([large.buffer, Buffer.alloc(10 * 1024 * 1024)]),
    });
    await region.getByText(/אפשר להציג את הקובץ במכשיר בלבד/).waitFor();
    assert.equal(await button(region, "צרפו לשמירת הסקיצה").count(), 0);
    await button(region, "בטלו תצוגה מקדימה").click();
  }
  await input.setInputFiles(await png(page));
  await fit.selectOption("cover");
  await scale.fill("1.25");
  await opacity.fill("0.65");
  const geometry = await checkImage();
  assert.equal(attempts.length, 0);
  await button(region, "צרפו לשמירת הסקיצה").click();
  assert.equal((await layouts()).length, 0);
  assert.equal((await objects(eventId)).length, 0);
  assert.equal(attempts.length, 0, "Attaching an image may only change the draft");

  if (mobile) {
    await save.click();
    await page
      .getByText(/העלאת תמונת הרקע נכשלה/)
      .first()
      .waitFor();
    assert.equal(attempts.length, 1);
    assert.equal((await layouts()).length, 0);
    assert.equal((await objects(eventId)).length, 0);
    assert.deepEqual(await checkImage(), geometry);
  }
  await saveDraft();
  assert.equal(attempts.length, mobile ? 2 : 1);
  const first = await layouts();
  assert.equal(first.length, 1);
  assert.ok(first[0].id === sourceId && first[0].is_active);
  const background = first[0].plan.background;
  assert.ok(
    background &&
      uuid.test(background.id) &&
      background.fit === "cover" &&
      background.scale === 1.25 &&
      background.opacity === 0.65,
  );
  assert.deepEqual(Object.keys(background).sort(), ["fit", "id", "opacity", "scale"]);
  assert.ok(attempts.at(-1) === eventId + "/seating/" + background.id);
  const files = await objects(eventId);
  assert.ok(files.length === 1 && files[0].name === background.id);
  // A failed private download must not erase geometry or silently drop the stored reference.
  if (!mobile) {
    const pattern = "**/storage/v1/object/**/seating/" + background.id + "*";
    await page.route(pattern, (route) => route.abort(), { times: 1 });
    await page.reload();
    await region.getByText(/לא הצלחנו להציג את התמונה/).waitFor();
    assert.equal(await image.count(), 0);
    assert.deepEqual((await layouts())[0].plan.background, background);
    await button(region, "נסו שוב").click();
  } else await page.reload();
  assert.deepEqual(await checkImage(), geometry);

  await button(controls, "סקיצה חדשה").click();
  const emptyId = await choice.inputValue();
  assert.ok(emptyId !== sourceId);
  await image.waitFor({ state: "detached" });
  assert.equal(await remove.count(), 0);
  await saveDraft();
  const empty = (await layouts()).find((row) => row.id === emptyId);
  assert.ok(empty && !empty.plan.background);
  await choice.selectOption(sourceId);
  assert.deepEqual(await checkImage(), geometry);

  await button(controls, "שכפל חלופה").click();
  const copyId = await choice.inputValue();
  assert.ok(copyId !== sourceId && copyId !== emptyId);
  assert.deepEqual(await checkImage(), geometry);
  await saveDraft();
  const copy = (await layouts()).find((row) => row.id === copyId);
  assert.ok(copy?.plan.background?.id === background.id);
  await remove.click();
  await image.waitFor({ state: "detached" });
  await saveDraft();
  const final = await layouts();
  assert.equal(final.length, 3);
  const detached = final.find((row) => row.id === copyId);
  assert.ok(detached && !detached.plan.background);
  const original = final.find((row) => row.id === sourceId);
  assert.ok(original?.is_active && original.plan.background?.id === background.id);
  assert.equal(attempts.length, mobile ? 2 : 1, "Switching and copying should reuse the image");
  await page.reload();
  assert.deepEqual(await checkImage(), geometry);
  assert.ok((await choice.inputValue()) === sourceId);
  await choice.selectOption(copyId);
  await image.waitFor({ state: "detached" });
  await checkLayout(region);
  await checkLayout(controls);
}

async function run(browser, mobile) {
  const credentials = {
    email: "qa-background-" + randomUUID() + "@example.test",
    password: randomUUID() + randomUUID(),
  };
  const { user } = checked(
    await service.auth.admin.createUser({ ...credentials, email_confirm: true }),
    "create test owner",
  );
  const attempts = [];
  let context, eventId;
  try {
    const owner = createClient(API_URL, ANON_KEY, options);
    checked(await owner.auth.signInWithPassword(credentials), "test sign in");
    eventId = checked(
      await owner.from("events").select("id").eq("owner_id", user.id).single(),
      "owner event",
    ).id;
    assert.ok(uuid.test(eventId));
    context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    const prefix = "/storage/v1/object/" + bucketName + "/";
    await context.route("**/*", (route) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (origin !== API_URL && origin !== app) return route.abort();
      if (
        origin === API_URL &&
        pathname.startsWith(prefix) &&
        ["POST", "PUT"].includes(request.method())
      ) {
        const path = pathname.slice(prefix.length);
        if (!path.startsWith(eventId + "/seating/") || !uuid.test(path.split("/").at(-1)))
          return route.abort();
        attempts.push(path);
        if (mobile && attempts.length === 1)
          return route.fulfill({
            status: 403,
            headers: { "Access-Control-Allow-Origin": app },
            json: { error: "Forbidden", message: "Synthetic QA denial", statusCode: "403" },
          });
      }
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    try {
      await page.goto(app + "/login");
      await page.locator('input[type="email"]').fill(credentials.email);
      await page.locator('input[type="password"]').fill(credentials.password);
      await button(page, "התחבר").click();
      await page.waitForURL(app + "/dashboard");
    } catch {
      throw Error("Local browser login failed");
    }
    await exercise(page, owner, eventId, attempts, mobile);
  } finally {
    try {
      await context?.close();
    } finally {
      await cleanup(user.id, eventId, attempts);
    }
  }
}
const browser = await chromium.launch();
try {
  await run(browser, true);
  await run(browser, false);
} finally {
  await browser.close();
}
console.log(
  "PASS local seating background preview, saved geometry, failed upload recovery, independent alternatives, mobile and desktop",
);
