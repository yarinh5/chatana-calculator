// node tests/local-contact-categories.mjs <isolated QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { app, API_URL, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
let stage = "local owner and categories";

try {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const names = ["מיכל", "תמר", "אורי"];
  const categories = ["משפחה", "עבודה", "לימודים"];
  const created = checked(
    await owner.client
      .from("guest_categories")
      .insert(categories.map((name, sort_order) => ({ event_id, name, sort_order })))
      .select("id,sort_order"),
    stage,
  );
  const read = () => owner.rpc("list_workspace_guests", { _event_id: event_id });
  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(12000);
  const sent = [];
  const responses = [];
  let categoryOutage = false;
  const dropAcknowledgement = Promise.withResolvers();
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.route("**/*", async (route) => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (![app, API_URL].includes(origin) || pathname.startsWith("/functions/"))
      return route.abort();
    if (categoryOutage && origin === API_URL && pathname === "/rest/v1/guest_categories")
      return route.abort("failed");
    if (
      origin !== API_URL ||
      pathname !== "/rest/v1/rpc/import_workspace_contacts" ||
      req.method() !== "POST"
    )
      return route.continue();

    sent.push(req.postDataJSON()._contacts);
    const attempt = sent.length;
    // A second signed-in session removes the last row's category just before the write.
    if (attempt === 1 || attempt === 3) {
      const category = created.find((row) => row.sort_order === (attempt === 1 ? 1 : 2));
      await owner.rpc("delete_guest_category", { _category_id: category.id });
    }
    const response = await route.fetch({ maxRedirects: 0 });
    const body = await response.json();
    responses.push([response.status(), body.code, body.message]);
    if (attempt === 2) {
      await response.dispose();
      await dropAcknowledgement.promise;
      return route.abort("failed");
    }
    if (attempt === 1 && mobile) categoryOutage = true;
    await route.fulfill({ response });
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const open = button("ייבוא אנשי קשר מהטלפון");
  const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
  const review = dialog.getByRole("tab", { name: "סקירה ושמירה" });
  const select = (i) => dialog.getByLabel("החלטה עבור " + names[i], { exact: true });
  const category = (i) =>
    dialog
      .getByLabel("סקירת החלטות אנשי קשר")
      .getByRole("combobox", { name: "קטגוריה", exact: true })
      .nth(i);
  const invite = async (i) => {
    await select(i).selectOption("invite");
    await category(i).selectOption({ label: categories[i] });
  };
  const save = (n) => button("שמור " + n + " מוזמנים שנבחרו");
  const reject = async (n) => {
    await save(n).click();
    await dialog
      .getByRole("alert")
      .filter({ hasText: /קטגוריה/ })
      .waitFor();
    await save(n).click({ trial: true });
    assert.deepEqual(responses.at(-1), [409, "PT409", "IMPORT_CATEGORY_CHANGED"]);
  };

  stage = "sign in and opt in to a device draft";
  await page.goto(app + "/login");
  await page.locator('input[type="email"]').fill(owner.email);
  await page.locator('input[type="password"]').fill(owner.password);
  await button("התחבר").click();
  await page.waitForURL(app + "/dashboard");
  await page.goto(app + "/guests");
  await open.click();
  await dialog.getByLabel("בחירת קובצי אנשי קשר").setInputFiles({
    name: "family.vcf",
    mimeType: "text/vcard",
    buffer: Buffer.from(
      names
        .map((name, i) =>
          ["BEGIN:VCARD", "VERSION:3.0", "FN:" + name, "TEL:050123415" + i, "END:VCARD", ""].join(
            "\r\n",
          ),
        )
        .join(""),
    ),
  });
  await review.click();
  await invite(0);
  await invite(1);
  await dialog.getByRole("tab", { name: "ייבוא", exact: true }).click();
  await button("שמור את הטיוטה במכשיר הזה").click();
  await dialog.getByText("הטיוטה שמורה במכשיר", { exact: true }).waitFor();
  await review.click();
  stage = "device storage rejected the first save before dispatch";
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...args) {
      const request = put.call(this, value, ...args);
      if (
        this.transaction.db.name === "wb-contact-import-drafts" &&
        value.rows.some((row) => row.request)
      ) {
        IDBObjectStore.prototype.put = put;
        this.transaction.abort();
      }
      return request;
    };
  });
  await save(2).click();
  await dialog.getByText(/מזהי הייבוא לא נשמרו במכשיר/).waitFor();
  await save(2).click({ trial: true });
  assert.equal(sent.length, 0);
  stage = "unsent rows must remain editable";
  assert.ok((await select(0).isEnabled()) && (await select(1).isEnabled()));
  stage = "rollback on second row";
  await reject(2);
  assert.equal((await read()).length, 0);
  assert.equal(sent.length, 1);
  stage = "rejected batch must remain editable";
  assert.ok(await select(0).isEnabled());
  assert.ok(await category(1).isEnabled());
  assert.equal(await dialog.getByText(/ניסיון שמירה שלא אומת יישלח שוב/).count(), 0);
  if (mobile) {
    stage = "background category retries do not lock editing or replay the import";
    // PostgREST and React Query both retry failed GETs with backoff.
    await dialog.getByText(/רשימת הקטגוריות לא התעדכנה/).waitFor({ timeout: 50000 });
    assert.ok((await select(0).isEnabled()) && (await category(1).isEnabled()));
    assert.ok(await save(2).isDisabled());
    categoryOutage = false;
    await button("רענון קטגוריות").click();
    await button("רענון קטגוריות").waitFor({ state: "hidden" });
    assert.equal(sent.length, 1);
  }
  await category(1)
    .locator("option:checked")
    .filter({ hasText: "אינה זמינה" })
    .waitFor({ state: "attached" });
  stage = "reload the rejected draft without explicitly closing it";
  await page.reload();
  await open.click();
  await button("המשך טיוטה שמורה במכשיר").click();
  await review.click();
  await category(1).waitFor();
  assert.ok((await select(0).isEnabled()) && (await select(1).isEnabled()));
  assert.equal(await category(0).inputValue(), created.find((row) => !row.sort_order).id);
  assert.match(await category(1).locator("option:checked").innerText(), /אינה זמינה/);
  stage = "reveal the missing assignment outside the current filter before writing";
  const search = dialog.getByLabel("חיפוש אנשי קשר לפי שם או טלפון");
  await search.fill(names[0]);
  await select(1).waitFor({ state: "hidden" });
  await save(2).click();
  await dialog.getByRole("alert").filter({ hasText: "הקטגוריה של תמר" }).waitFor();
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("data-contact-category") === "1",
  );
  assert.equal(await search.inputValue(), "");
  assert.equal(sent.length, 1);
  await category(1).selectOption({ label: "ללא קטגוריה" });
  stage = "lose a successful response and keep both request ids";
  try {
    await Promise.all([
      page.waitForRequest(
        (req) =>
          req.url() === API_URL + "/rest/v1/rpc/import_workspace_contacts" &&
          req.method() === "POST",
      ),
      save(2).click(),
    ]);
    assert.equal(await dialog.getByText(/ניסיון שמירה שלא אומת יישלח שוב/).count(), 0);
  } finally {
    dropAcknowledgement.resolve();
  }
  await dialog
    .getByRole("alert")
    .filter({ hasText: /לחצו שוב על שמירה/ })
    .waitFor();
  await dialog.getByText(/ניסיון שמירה שלא אומת יישלח שוב/).waitFor();
  assert.equal(responses[1][0], 200);
  assert.equal((await read()).length, 2);
  stage = "old requests are locked after losing the acknowledgement";
  assert.ok((await select(0).isDisabled()) && (await select(1).isDisabled()));
  stage = "reject only the new part of a mixed retry";
  await invite(2);
  await reject(3);
  assert.equal((await read()).length, 2);
  assert.ok((await select(0).isDisabled()) && (await select(1).isDisabled()));
  assert.ok((await select(2).isEnabled()) && (await category(2).isEnabled()));
  await category(2)
    .locator("option:checked")
    .filter({ hasText: "אינה זמינה" })
    .waitFor({ state: "attached" });
  await category(2).selectOption({ label: categories[0] });
  stage = "verify old writes and create the third group once";
  await save(3).click();
  await dialog.getByText(/אומתה שמירה קודמת/).waitFor();
  assert.equal(sent.length, 4);
  assert.deepEqual(sent[2].slice(0, 2), sent[1]);
  assert.deepEqual(sent[3].slice(0, 2), sent[1]);
  const guests = await read();
  assert.equal(guests.length, 3);
  assert.deepEqual(
    names.map((name) => guests.find((g) => g.full_name === name)?.group_category),
    [categories[0], null, categories[0]],
  );
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  console.log(
    mobile ? "WebKit mobile" : "Chromium desktop",
    "PASS category rollback, draft reload, individual clear, mixed retry, stable ids, three groups",
  );
} catch (error) {
  throw Error("Contact categories failed at " + stage + " (" + error.name + ")");
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
