// node tests/local-document-access.mjs <qa-dir> <playwright-root> --realtime [--webkit]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

assert.ok(process.argv.includes("--realtime"), "Requires the isolated wedding-os-qa-sync stack");
const { API_URL, app, service, chromium, webkit, checked, account, cleanupAccounts } =
  localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const bucket = "wedding-documents";
const paths = new Set();
let eid, unblock;
let stage = "create local workspace";
try {
  const owner = await account();
  const member = await account();
  eid = checked(
    await owner.client.from("events").select("id").eq("owner_id", owner.id).single(),
    "find event",
  ).id;
  checked(
    await service
      .from("subscriptions")
      .update({
        plan: "premium",
        premium_started_at: new Date().toISOString(),
        premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
      })
      .eq("event_id", eid)
      .select("id")
      .single(),
    "set local Premium",
  );
  const [invitation] = await owner.rpc("create_event_invitation", {
    _event_id: eid,
    _email: member.email,
    _role: "editor",
  });
  const [accepted] = await member.rpc("accept_event_invitation", { _token: invitation.token });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(10000);
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.routeWebSocket("**/*", (socket) => {
    if ([app, API_URL].includes(new URL(socket.url()).origin.replace(/^ws/, "http")))
      socket.connectToServer();
    else socket.close();
  });
  // A detached download anchor never bubbles a click to document.
  await page.addInitScript(() => {
    window.downloadClicks = 0;
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.hasAttribute("download")) window.downloadClicks++;
      return click.call(this);
    };
  });
  const downloads = [];
  page.on("download", (file) => downloads.push(file));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const row = (title) =>
    page.locator("article").filter({
      has: page.getByRole("heading", { name: title, exact: true }),
    });
  const action = (title, name) => row(title).getByRole("button", { name, exact: true });
  stage = "editor sign-in";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(member.email);
  await page.locator('input[type="password"]').fill(member.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.getByLabel("בחירת Workspace").selectOption(eid);
  await page.waitForFunction(
    ([key, id]) => localStorage.getItem(key) === id,
    ["wb-active-workspace:" + member.id, eid],
  );

  stage = "private owner uploads";
  const png = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 2;
      return canvas.toDataURL().split(",")[1];
    }),
    "base64",
  );
  const storage = owner.client.storage.from(bucket);
  async function upload(title) {
    const args = { _event_id: eid, _document_id: randomUUID() };
    const path = eid + "/" + args._document_id;
    paths.add(path);
    const [reservation] = await owner.rpc("begin_event_document_upload", {
      ...args,
      _title: title,
      _category: "quote",
      _note: null,
      _file_name: "qa.png",
      _file_size: png.length,
      _mime_type: "image/png",
      _vendor_id: null,
      _expense_id: null,
      _payment_id: null,
    });
    assert.ok(reservation.object_path === path);
    checked(await storage.upload(path, png, { contentType: "image/png" }), "upload fixture");
    assert.equal(await owner.rpc("finalize_event_document_upload", args), true);
    return { title, args, path, url: API_URL + "/storage/v1/object/" + bucket + "/" + path };
  }
  const removed = await upload("חוזה למחיקה");
  const ready = await upload("הצעת מחיר");
  await page.goto(app + "/documents");
  await row(removed.title).waitFor();

  // Hold real, authorized bytes. Account for cancellation either before or after release.
  async function delayed(doc, trigger, whileHeld) {
    const fetched = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const settled = Promise.withResolvers();
    let gets = 0,
      request;
    unblock = resume.resolve;
    const finished = (req) => {
      if (req === request) settled.resolve();
    };
    page.on("requestfailed", finished);
    page.on("requestfinished", finished);
    const handler = async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      if (++gets > 1) return route.abort();
      request = route.request();
      try {
        const response = await route.fetch({ maxRedirects: 0 });
        fetched.resolve(response.status());
        await resume.promise;
        await route.fulfill({ response });
      } catch {
        fetched.resolve(0);
        if (!request.failure()) settled.resolve("route error");
      }
    };
    await page.route(doc.url, handler);
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("Storage barrier timeout")), 35000);
    });
    try {
      await trigger();
      assert.equal(await Promise.race([fetched.promise, deadline]), 200, "Storage GET failed");
      await whileHeld();
      resume.resolve();
      assert.equal(await Promise.race([settled.promise, deadline]), undefined);
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      assert.equal(gets, 1, "duplicate Storage GET");
    } finally {
      clearTimeout(timer);
      resume.resolve();
      page.off("requestfailed", finished);
      page.off("requestfinished", finished);
      await page.unroute(doc.url, handler);
    }
  }

  stage = "late download after deletion";
  await delayed(
    removed,
    () => action(removed.title, "הורד").click(),
    async () => {
      const [deletion] = await owner.rpc("begin_event_document_delete", removed.args);
      assert.ok(deletion.object_path === removed.path);
      checked(await storage.remove([removed.path]), "remove file as owner");
      assert.equal(await owner.rpc("finalize_event_document_delete", removed.args), true);
      await button("רענן").click();
      await row(removed.title).waitFor({ state: "detached" });
      await row(ready.title).waitFor();
    },
  );
  assert.equal(await page.evaluate(() => window.downloadClicks), 0, "deleted file anchor clicked");
  assert.equal(downloads.length, 0, "deleted file downloaded");
  console.log("PASS deleted document cannot start a late download");

  stage = "retry after failed Storage GET";
  const failRead = (route) =>
    route.request().method() === "GET" ? route.abort() : route.fallback();
  await page.route(ready.url, failRead);
  await action(ready.title, "הורד").click();
  const failure = page.getByText("לא ניתן לפתוח את הקובץ. נסו לרענן את הרשימה.");
  await failure.waitFor();
  assert.ok(await action(ready.title, "הורד").isEnabled());
  assert.equal(await page.evaluate(() => window.downloadClicks), 0);
  await page.unroute(ready.url, failRead);

  stage = "single successful download under double click";
  const file = page.waitForEvent("download").catch(() => null);
  await delayed(
    ready,
    () =>
      action(ready.title, "הורד").evaluate((b) => {
        b.click();
        b.click();
      }),
    async () => {
      assert.ok(await action(ready.title, "מוריד…").isDisabled());
      assert.equal(await failure.count(), 0);
      assert.equal(downloads.length, 0);
    },
  );
  const saved = await file;
  assert.ok(saved && saved.suggestedFilename() === "qa.png");
  assert.ok((await saved.failure()) === null);
  assert.equal(await page.evaluate(() => window.downloadClicks), 1);
  assert.equal(downloads.length, 1);
  console.log("PASS retry after failure and double click issue one GET and one working download");

  const role = async (next) => {
    assert.equal(
      await owner.rpc("update_event_member_role", {
        _member_id: accepted.member_id,
        _role: next,
      }),
      true,
    );
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    if (next === "editor") await row(ready.title).waitFor();
    else await page.getByText("אין לך הרשאה לצפייה במסמכים באירוע הזה").waitFor();
  };
  stage = "close visible preview on permission loss";
  const preview = page.getByRole("dialog", { name: "תצוגת " + ready.title });
  const show = () => action(ready.title, "הצג").click();
  await show();
  await preview.locator("img").waitFor();
  await role("guest_manager");
  await preview.waitFor({ state: "detached" });
  await role("editor");
  stage = "discard delayed preview after role restoration";
  await delayed(ready, show, async () => {
    await role("guest_manager");
    await role("editor");
  });
  stage = "discard delayed download after role restoration";
  await delayed(
    ready,
    () => action(ready.title, "הורד").click(),
    async () => {
      await role("guest_manager");
      await role("editor");
    },
  );
  assert.ok(await action(ready.title, "הורד").isEnabled());
  assert.equal(await preview.count(), 0);
  assert.equal(downloads.length, 1);
  assert.equal(await page.evaluate(() => window.downloadClicks), 1);
  console.log("PASS role revocation closes visible previews and drops stale responses");
} catch (error) {
  // Never print Playwright traces containing credentials or private paths.
  if (error instanceof assert.AssertionError) throw error;
  throw Error("Local document test failed during " + stage + " (" + error.name + ")");
} finally {
  unblock?.();
  try {
    await browser.close();
  } finally {
    try {
      if (paths.size)
        checked(await service.storage.from(bucket).remove([...paths]), "remove local documents");
    } finally {
      await cleanupAccounts();
    }
    for (const path of paths)
      assert.equal(
        checked(
          await service.rpc("complete_document_cleanup", { _object_path: path }),
          "cleanup queue",
        ),
        true,
      );
    if (eid)
      assert.equal(
        checked(await service.storage.from(bucket).list(eid), "check local storage").length,
        0,
      );
  }
}
