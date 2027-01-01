// Start tests/local-browser-qa.mjs first. --realtime selects the disposable sync stack.
// node tests/local-seating-background.mjs <local QA directory> [Playwright root] [--realtime] [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, service, account, created, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const engine = process.argv.includes("--webkit") ? webkit : chromium;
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
async function cleanup(eventId, attempts) {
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
    await cleanupAccounts();
    created.length = 0;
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

// Block the reads in both StrictMode mounts. Writes must use the browser's
// original request: route.fetch can forward an empty File from WebKit.
async function stall(page, url, action, { commit = false, file = false } = {}) {
  const seen = Promise.withResolvers();
  const hold = () => seen.resolve(true);
  if (commit) {
    await page.evaluate((url) => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        if (String(args[0]) !== url) return original(...args);
        window.fetch = original;
        const response = await original(...args);
        return new Promise((resolve) => {
          window.releaseReply = () => resolve(response);
        });
      };
    }, url);
  } else await page.route(url, hold);
  try {
    const replied = commit ? page.waitForResponse(url) : null;
    await action();
    if (replied) {
      assert.ok((await replied).ok());
      await page.waitForFunction(() => !!window.releaseReply);
    } else assert.equal(await Promise.race([seen.promise, page.waitForTimeout(6000)]), true);
    await page.clock.fastForward(file ? 121000 : 16000);
  } finally {
    if (!commit) await page.unroute(url, hold);
    else
      await page.evaluate(() => {
        window.releaseReply?.();
        delete window.releaseReply;
      });
  }
}

async function exercise(page, owner, eventId, attempts, mobile) {
  const rpc = (name) => API_URL + "/rest/v1/rpc/" + name;
  const list = rpc("list_seating_layouts");
  const writes = [];
  const uploads = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().startsWith(API_URL + "/storage/v1/object/"))
      uploads.push(new URL(req.url()).pathname);
    if (
      req.method() === "POST" &&
      req.url().startsWith(rpc("")) &&
      /\/(save|activate|delete)_seating_layout$/.test(req.url())
    ) {
      writes.push(req.url().split("/").at(-1));
    }
  });
  const recover = async (message) => {
    const alert = page.getByRole("alert").filter({ hasText: message });
    await alert.waitFor({ timeout: 4500 });
    assert.ok(await button(controls, "סקיצה חדשה").isDisabled());
    await button(alert, "רענון חלופות").click();
    await controls.locator("input:enabled").waitFor();
  };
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
    // Verify the referenced image actually decodes. Keep object URLs inside the browser.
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

  if (mobile) {
    await stall(page, list, () => page.goto(app + "/seating"));
    await recover("לא הצלחנו לטעון את הסקיצות");
    assert.deepEqual(writes, []);
    console.log("PASS interrupted initial seating read and explicit recovery");
  } else await page.goto(app + "/seating");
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
  const floorImage = await png(page);
  await input.setInputFiles(floorImage);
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
    await stall(page, rpc("begin_seating_background_upload"), () => save.click(), { commit: true });
    await page
      .getByText(/העלאת תמונת הרקע/)
      .first()
      .waitFor();
    await controls.locator("input:enabled").waitFor();
    assert.deepEqual(uploads, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(await checkImage(), geometry);
    // Explicit rejection by Storage on the first upload.
    await save.click();
    await page
      .getByText(/לא הצלחנו לאמת את העלאת תמונת הרקע/)
      .first()
      .waitFor();
    assert.equal(attempts.length, 1);
    assert.equal((await layouts()).length, 0);
    assert.equal((await objects(eventId)).length, 0);
    assert.deepEqual(await checkImage(), geometry);
    // The second upload reaches Storage, but the page never gets its reply.
    const storage = API_URL + "/storage/v1/object/" + bucketName + "/" + attempts[0];
    await stall(page, storage, () => save.click(), { commit: true, file: true });
    await controls.locator("input:enabled").waitFor();
    await page
      .getByText(/העלאת תמונת הרקע/)
      .first()
      .waitFor();
    assert.deepEqual(uploads, [new URL(storage).pathname, new URL(storage).pathname]);
    const stored = await objects(eventId);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].metadata.size, floorImage.buffer.length);
    assert.deepEqual(writes, []);
    assert.equal((await layouts()).length, 0);
    assert.deepEqual(await checkImage(), geometry);
    // On retry the reservation RPC must find the uploaded object. The write
    // itself is verified by reading back its revision, without a second POST.
    await stall(page, rpc("save_seating_layout"), () => save.click(), { commit: true });
    await page
      .getByText(/השמירה אומתה מול הסקיצה בשרת/)
      .first()
      .waitFor();
    console.log("PASS interrupted reservation, stored image, save acknowledgement and no replay");
  } else await saveDraft();
  assert.deepEqual(writes, ["save_seating_layout"]);
  assert.equal(uploads.length, mobile ? 2 : 1);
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
  const pattern = API_URL + "/storage/v1/object/**/seating/" + background.id + "*";
  if (mobile) {
    await stall(page, pattern, () => page.reload(), { file: true });
  } else {
    await page.route(pattern, (route) => route.abort(), { times: 1 });
    await page.reload();
  }
  await region.getByText(/לא הצלחנו להציג את התמונה/).waitFor();
  assert.equal(await image.count(), 0);
  assert.deepEqual((await layouts())[0].plan.background, background);
  await button(region, "נסו שוב").click();
  assert.deepEqual(await checkImage(), geometry);

  await button(controls, "סקיצה חדשה").click();
  const emptyId = await choice.inputValue();
  assert.ok(emptyId !== sourceId);
  await image.waitFor({ state: "detached" });
  assert.equal(await remove.count(), 0);
  if (mobile) {
    await stall(page, list, () => save.click());
    await recover("הסקיצה נשמרה, אך מצב החלופות לא אומת מחדש");
    assert.equal(await choice.inputValue(), emptyId);
    assert.equal(await save.isDisabled(), true);
  } else await saveDraft();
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
  assert.equal(uploads.length, mobile ? 2 : 1, "Switching and copying should reuse the image");
  await page.reload();
  assert.deepEqual(await checkImage(), geometry);
  assert.ok((await choice.inputValue()) === sourceId);
  await choice.selectOption(copyId);
  await image.waitFor({ state: "detached" });
  await checkLayout(region);
  await checkLayout(controls);
  if (mobile) {
    const activate = button(controls, "סמן כפעילה");
    await stall(page, rpc("activate_seating_layout"), () => activate.click(), { commit: true });
    await recover("לא הצלחנו לאמת איזו חלופה פעילה");
    assert.ok(await activate.isDisabled());
    assert.equal((await layouts()).find((row) => row.is_active)?.id, copyId);
    await choice.selectOption(emptyId);
    page.once("dialog", (d) => d.accept());
    await stall(page, rpc("delete_seating_layout"), () => button(controls, "מחק חלופה").click(), {
      commit: true,
    });
    await recover("מצב החלופות אינו מאומת");
    assert.equal(await choice.inputValue(), copyId);
    assert.equal(await choice.locator("option").count(), 2);
    assert.deepEqual((await layouts()).map((r) => r.id).sort(), [copyId, sourceId].sort());
    assert.deepEqual(writes, [
      ...Array(4).fill("save_seating_layout"),
      "activate_seating_layout",
      "delete_seating_layout",
    ]);
    console.log(
      "PASS download, save verification, activation and deletion recovery without replay",
    );
    // A longer disconnect costs both the write acknowledgement and the follow-up
    // read. Confirming the outcome must leave an unrelated local draft intact.
    const name = controls.getByRole("textbox", { name: "שם הסקיצה" });
    await choice.selectOption(sourceId);
    await name.fill("טיוטה נפרדת");
    await choice.selectOption(copyId);
    const previous = (await layouts()).find((row) => row.id === copyId);
    await name.fill("מפת קבלה");
    for (const commit of [false, true]) {
      const before = writes.length;
      await stall(page, list, () =>
        stall(page, rpc("save_seating_layout"), () => save.click(), { commit }),
      );
      await recover("שמירת הסקיצה לא אומתה");
      assert.equal(await choice.inputValue(), copyId);
      assert.equal(await name.inputValue(), "מפת קבלה");
      assert.equal(await save.isDisabled(), commit);
      assert.ok(
        await button(controls, "מחק חלופה").isEnabled(),
        "No false conflict after recovery",
      );
      const row = (await layouts()).find((layout) => layout.id === copyId);
      assert.equal(row.version, previous.version + Number(commit));
      assert.equal(row.name, commit ? "מפת קבלה" : previous.name);
      assert.equal(writes.length, before + 1);
    }
    await choice.selectOption(sourceId);
    assert.equal(await name.inputValue(), "טיוטה נפרדת");
    assert.ok(await save.isEnabled());
    console.log("PASS missed write and verification, exact recovery and independent edits");
  }
}

async function run(browser, mobile) {
  const credentials = await account();
  const attempts = [];
  let context, eventId;
  try {
    const owner = credentials.client;
    eventId = checked(
      await owner.from("events").select("id").eq("owner_id", credentials.id).single(),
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
    await context.routeWebSocket("**/*", (ws) => ws.close());
    const page = await context.newPage();
    await page.clock.install();
    page.setDefaultTimeout(9000);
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
      await cleanup(eventId, attempts);
    }
  }
}
const browser = await engine.launch();
try {
  await run(browser, true);
  await run(browser, false);
} finally {
  await browser.close();
}
console.log(
  engine.name(),
  "PASS local seating background preview, saved geometry, failed upload recovery, independent alternatives, mobile and desktop",
);
