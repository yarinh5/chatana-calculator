// node tests/local-document-stall.mjs <isolated QA directory> <Playwright root> --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";
import { stall } from "./local-request-stall.mjs";

assert.ok(process.argv.includes("--realtime"), "Requires the isolated wedding-os-qa-sync stack");
const { API_URL, app, service, chromium, webkit, checked, account, cleanupAccounts } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
let eventId;
try {
  const owner = await account();
  [{ event_id: eventId }] = await owner.rpc("list_my_workspace_access");
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  await page.clock.install();
  await page.routeWebSocket("**/*", (socket) => socket.close());
  page.setDefaultTimeout(8000);
  await page.route("**/*", (route) => {
    if ([app, API_URL].includes(new URL(route.request().url()).origin)) return route.continue();
    return route.abort();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");

  await page.goto(app + "/documents");
  const name = page.getByLabel("שם המסמך");
  await name.waitFor();
  const png = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 2;
      return canvas.toDataURL().split(",")[1];
    }),
    "base64",
  );
  const rpc = (name) => API_URL + "/rest/v1/rpc/" + name;
  const form = page.locator("form").filter({ has: name });
  const submit = form.getByRole("button", { name: "שמור מסמך" });

  const prepare = async (title) => {
    await name.fill(title);
    await form
      .locator('input[type="file"]')
      .setInputFiles({ name: "qa.png", mimeType: "image/png", buffer: png });
  };
  const row = (title) =>
    page
      .locator("article")
      .filter({ has: page.getByRole("heading", { name: title, exact: true }) });

  const list = () => owner.rpc("list_event_documents", { _event_id: eventId });
  const listUrl = rpc("list_event_documents") + "**";
  const begin = rpc("begin_event_document_upload");
  const finish = rpc("finalize_event_document_upload");
  const storage = API_URL + "/storage/v1/object/wedding-documents/";
  const requests = [];
  const files = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    if (request.url() === begin) requests.push(request.postDataJSON()._document_id);
    if (request.url().startsWith(storage)) files.push(request.url());
  });
  const remove = async (title) => {
    page.once("dialog", (dialog) => dialog.accept());
    await row(title).getByRole("button", { name: "מחק" }).click();
  };
  const save = () => submit.click();
  // The native file picker resets immediately. React commits the controlled title separately.
  const waitForClearedDraft = async () => {
    await page.waitForFunction(
      (field) =>
        field.value === "" && field.form.querySelector("input[type=file]").files.length === 0,
      await name.elementHandle(),
    );
  };
  const title = "חוזה בדיקה";
  const complete = row(title).getByRole("button", { name: "השלם העלאה" });
  const download = row(title).getByRole("button", { name: "הורד" });
  await page.getByText("אין מסמכים להצגה.").waitFor();
  await stall(page, listUrl, () => button("רענן").click());
  await page.getByText(/לא הצלחנו לטעון מסמכים/).waitFor({ timeout: 4000 });
  await button("נסה שוב").click();
  await page.getByText(/לא הצלחנו לטעון מסמכים/).waitFor({ state: "hidden" });
  console.log("PASS stalled list unlocks refresh");

  await prepare(title);
  await stall(page, begin, save, { commit: true });
  await complete.waitFor();
  await submit.waitFor();
  assert.equal(files.length, 0);
  assert.equal(await name.inputValue(), title);
  const path = eventId + "/" + requests[0];
  await stall(page, storage + path, save, { commit: true, file: true });
  await submit.waitFor();
  assert.deepEqual(requests, [requests[0], requests[0]]);
  assert.deepEqual(files, [storage + path]);
  assert.deepEqual(
    (await list()).map((x) => x.state),
    ["pending"],
  );
  assert.equal(await name.inputValue(), title);
  console.log("PASS late reservation and upload keep one path and the original draft");

  await stall(page, finish, () => complete.click(), { commit: true });
  await download.waitFor();
  await waitForClearedDraft();
  assert.deepEqual(
    (await list()).map((x) => x.state),
    ["ready"],
  );
  assert.equal(files.length, 1);
  console.log("PASS readback after stalled manual confirmation releases only the saved draft");
  await stall(page, API_URL + "/storage/v1/object/**", () => download.click(), { file: true });
  await page.getByText(/לא ניתן לפתוח את הקובץ/).waitFor();
  assert.equal(await download.isEnabled(), true);
  await stall(page, rpc("finalize_event_document_delete"), () => remove(title), { commit: true });
  await row(title).waitFor({ state: "hidden" });
  assert.equal((await list()).length, 0);
  console.log("PASS stalled file read releases controls and lost delete confirmation reconciles");

  await prepare(title);
  const noList = (route) => route.abort();
  await page.route(listUrl, noList);
  await stall(page, finish, save, { commit: true });
  await submit.waitFor();
  await page.unroute(listUrl, noList);
  assert.equal(await name.inputValue(), title);
  assert.deepEqual(
    (await list()).map((x) => x.state),
    ["ready"],
  );
  const nextDraft = "טיוטת חוזה נוספת";
  await page.route(
    listUrl,
    async (route) => {
      await name.fill(nextDraft);
      await route.continue();
    },
    { times: 1 },
  );
  await button("רענן").click();
  await download.waitFor();
  assert.equal(await name.inputValue(), nextDraft);
  assert.equal(await form.locator("input[type=file]").evaluate((input) => input.files.length), 1);
  console.log("PASS editing while refresh is in flight preserves the new draft");
  await name.fill(title);
  await button("רענן").click();
  await waitForClearedDraft();
  assert.equal(files.length, 2);
  await remove(title);
  await row(title).waitFor({ state: "hidden" });
  console.log("PASS failed verification followed by explicit refresh recovers without resending");

  await prepare(title);
  await page.route(storage + "**", (route) => route.abort(), { times: 1 });
  await save();
  await complete.waitFor();
  await submit.waitFor();
  const [{ object_path }] = await list();
  checked(
    await owner.client.storage
      .from("wedding-documents")
      .upload(object_path, png.subarray(0, -1), { contentType: "image/png" }),
    "store short fixture",
  );
  await complete.click();
  await page.getByText(/גודל הקובץ או סוגו/).waitFor();
  assert.equal(await name.inputValue(), title);
  assert.equal(await download.count(), 0);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  await remove(title);
  await row(title).waitFor({ state: "hidden" });
  assert.equal((await list()).length, 0);
  console.log(
    "PASS wrong file size is explained in Hebrew and remains removable without publishing",
  );
} finally {
  let docs = [];
  try {
    await browser.close();
    if (eventId) {
      docs = checked(
        await service.from("event_documents").select("id,object_path").eq("event_id", eventId),
        "find local fixtures",
      );
      for (const doc of docs) {
        assert.equal(doc.object_path, eventId + "/" + doc.id);
        checked(
          await service.storage.from("wedding-documents").remove([doc.object_path]),
          "local Storage cleanup",
        );
      }
    }
  } finally {
    await cleanupAccounts();
  }
  if (eventId) {
    for (const doc of docs)
      checked(
        await service.rpc("complete_document_cleanup", { _object_path: doc.object_path }),
        "cleanup queue",
      );
    assert.equal(
      checked(await service.storage.from("wedding-documents").list(eventId), "check local storage")
        .length,
      0,
    );
  }
}
