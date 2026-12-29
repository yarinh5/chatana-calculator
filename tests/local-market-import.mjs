// Use tests/local-browser-qa.mjs and an isolated wedding-os-qa with an empty catalog.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, service, chromium, checked, account, cleanupAccounts } =
  localAuthFixture(false);
const versions = [randomUUID(), randomUUID()];
const db = (sql) =>
  execFileSync(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_wedding-os-qa",
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atq",
      "-U",
      "postgres",
      "-d",
      "postgres",
    ],
    { encoding: "utf8", input: sql },
  ).trim();
const count = "select count(*) from private.market_catalog_revisions";
assert.equal(db(count), "0", "Use an empty isolated catalog");
let admin;
const browser = await chromium.launch();
try {
  const user = await account();
  admin = await account();
  checked(
    await service.from("user_roles").insert({ user_id: admin.id, role: "admin" }),
    "local admin",
  );
  const { id } = checked(
    await user.client.from("events").select("id").eq("owner_id", user.id).single(),
    "event",
  );
  checked(
    await user.client
      .from("guest_settings")
      .update({ total_invited: 50, attendance_rate: 50, reserve: 3 })
      .eq("event_id", id)
      .select("event_id")
      .single(),
    "guest settings",
  );
  const premium = async () =>
    checked(
      await service
        .from("subscriptions")
        .update({
          plan: "premium",
          premium_started_at: new Date().toISOString(),
          premium_expires_at: new Date(Date.now() + 86400000).toISOString(),
        })
        .eq("event_id", id)
        .select("event_id")
        .single(),
      "local premium",
    );
  const expenses = async () =>
    checked(
      await user.client
        .from("expenses")
        .select("id,name,price,meal_price,category")
        .eq("event_id", id)
        .order("position"),
      "read expenses",
    );
  const agorot = [1011, 202, 303, 404, 505, 606];
  const names = ["בסיס", "קהל", "מנה", "שולחן", "שעה", "חבילה"].map((n) => "בדיקה " + n);
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const publish = (rev, index) =>
    admin.rpc("admin_publish_market_catalog", {
      _expected_revision: rev,
      _catalog: {
        format: "range-v2",
        version: versions[index],
        source: "QA",
        currency: "ILS",
        effectiveDate: day,
        items: ["event", "guest", "meal", "table", "hour", "package"].map((pricingModel, i) => ({
          id: "fixture-" + i,
          name: names[i],
          pricingModel,
          category: "music",
          region: "בדיקה",
          source: "QA",
          updatedAt: day,
          min: 0.01,
          typical: (agorot[i] + index * 100) / 100,
          max: 25,
        })),
      },
    });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(9000);
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
  const open = () => button("הוסף הוצאות ממחירון").click();
  const dialog = page.getByRole("dialog").filter({ has: page.locator("#market-import-title") });
  const add = button("הוסף לטבלה", dialog);
  const close = () => button("סגור", dialog).click();
  const row = (i) => dialog.getByRole("checkbox", { name: new RegExp(names[i]) });
  const price = (i, u) => dialog.getByLabel("מחיר " + names[i] + " ל" + u, { exact: true });
  const rpc = API_URL + "/rest/v1/rpc/get_market_catalog";
  const write = API_URL + "/rest/v1/expenses?**";
  const posted = [];
  const normalize = (data) => (Array.isArray(data) ? data : [data]);
  page.on("request", (r) => {
    if (r.url().startsWith(API_URL + "/rest/v1/expenses?") && r.method() === "POST")
      posted.push(normalize(r.postDataJSON()));
  });
  const login = async () => {
    await page.goto(app + "/login");
    await page.evaluate(() => localStorage.setItem("wb-link-guests", "0"));
    await page.locator('input[type="email"]').fill(user.email);
    await page.locator('input[type="password"]').fill(user.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
  };
  const loseWrite = async () => {
    const status = Promise.withResolvers();
    const handle = async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await page.unroute(write, handle);
      const response = await route.fetch({ maxRedirects: 0 });
      status.resolve(response.status());
      await route.abort();
    };
    await page.route(write, handle);
    return status;
  };
  const manual = page.getByPlaceholder("למשל: צלם סטילס");
  const group = manual.locator("xpath=../../..");
  const amount = group.getByPlaceholder("0", { exact: true });
  const prepare = async (label, cost) => {
    await manual.fill(label);
    await amount.fill(cost);
    await group.getByRole("combobox").selectOption("music");
  };
  await login();
  await open();
  await dialog.getByText(/המחירים להמחשה בלבד/).waitFor();
  await close();
  const revision = await publish(0, 0);
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(
    rpc,
    async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      pending.resolve(response.status());
      await release.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await open();
  assert.equal(await pending.promise, 200);
  const stale = await dialog.getByRole("checkbox").count();
  release.resolve();
  await dialog.getByText(new RegExp(versions[0])).first().waitFor();
  console.log(
    "Selectable old prices while reopening and after latest reply:",
    stale,
    await dialog.getByRole("checkbox").count(),
  );
  assert.equal(stale, 0);
  assert.equal(await dialog.getByRole("checkbox").count(), 6);
  await row(0).check();
  await row(1).check();
  const lost = await loseWrite();
  await add.click();
  assert.equal(await lost.promise, 201);
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("2 מתוך 5", { exact: true }).waitFor();
  assert.equal(posted.length, 1);
  assert.equal((await expenses()).length, 2);
  assert.ok(posted[0].length === 2 && posted[0].every((x) => x.id && x.event_id === id));
  console.log(
    "PASS empty catalog, delayed new edition, lost bulk response leaves exactly two expenses",
  );

  const manualAdd = button("הוסף הוצאה");
  await prepare("בדיקה ידנית", "10.001");
  assert.ok(await manualAdd.isDisabled());
  await amount.press("Enter");
  assert.equal(posted.length, 1);
  await amount.fill("10.01");
  // Lose the successful insert AND its verification read. Retrying should only read.
  let blocked = 0;
  const cutRead = async (route) => {
    const r = route.request();
    if (
      r.method() === "GET" &&
      (new URL(r.url()).searchParams.get("select") ?? "").includes("position")
    ) {
      blocked++;
      return route.fulfill({ status: 403, json: { message: "temporary read failure" } });
    }
    return route.continue();
  };
  await page.route(write, cutRead);
  const lostManual = await loseWrite();
  await manualAdd.click();
  assert.equal(await lostManual.promise, 201);
  await page.waitForFunction(
    () => !!document.querySelector('input[placeholder="למשל: צלם סטילס"]:enabled'),
  );
  await page.unroute(write, cutRead);
  assert.ok(blocked > 0);
  assert.equal(await manual.inputValue(), "בדיקה ידנית");
  await manualAdd.click();
  await page.getByText("3 מתוך 5", { exact: true }).waitFor();
  assert.equal(posted.length, 2);
  assert.equal((await expenses()).length, 3);
  assert.equal(await manual.inputValue(), "");
  // A new intentional expense may have the same price and name.
  await prepare("בדיקה ידנית", "10.01");
  await manualAdd.click();
  await page.getByText("4 מתוך 5", { exact: true }).waitFor();
  assert.equal(posted.length, 3);
  assert.notEqual(posted[1][0].id, posted[2][0].id);
  await open();
  await row(2).check();
  await row(3).check();
  await add.click();
  await page.getByText("הגעתם למגבלת 5 הפריטים").waitFor();
  assert.equal(posted.length, 3);
  assert.equal((await expenses()).length, 4);
  console.log(
    "PASS lost single insert and readback, intentional repeat, Trial blocks oversized batch",
  );

  await page.waitForFunction(
    () => document.activeElement?.closest('[aria-labelledby="upgrade-dialog-title"]') != null,
  );
  await page.keyboard.press("Escape");
  await row(2).waitFor();
  assert.ok((await row(2).isChecked()) && (await row(3).isChecked()));
  await close();
  await dialog.waitFor({ state: "hidden" });
  const prior = (await expenses())[3];
  const fifth = "הפריט החמישי";
  await prepare(fifth, "8.12");
  await page.route(write, cutRead);
  const fifthLost = await loseWrite();
  await manualAdd.click();
  assert.equal(await fifthLost.promise, 201);
  await page.waitForFunction(
    () => !!document.querySelector('input[placeholder="למשל: צלם סטילס"]:enabled'),
  );
  await page.unroute(write, cutRead);
  const lastItem = (await expenses()).at(-1);
  assert.equal(lastItem.name, fifth);
  const updatePrevious = async (value) =>
    checked(
      await user.client
        .from("expenses")
        .update({ price: value })
        .eq("id", prior.id)
        .eq("event_id", id)
        .select("id")
        .single(),
      "concurrent edit",
    );
  await updatePrevious(10.05);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.getByText("5 מתוך 5", { exact: true }).waitFor();
  const beforeReview = posted.length;
  await button("בדיקת השמירה").click();
  await page.getByText(fifth, { exact: true }).first().waitFor({ state: "attached" });
  await page.getByText("10.05 ₪", { exact: true }).first().waitFor({ state: "attached" });
  assert.equal(posted.length, beforeReview);
  assert.equal((await expenses()).length, 5);
  await updatePrevious(10.01);
  checked(
    await user.client
      .from("expenses")
      .delete()
      .eq("event_id", id)
      .eq("id", lastItem.id)
      .select("id")
      .single(),
    "free fifth slot",
  );
  console.log(
    "PASS recording a fifth item can be confirmed at the cap without another insert, concurrent edit visible",
  );

  const edit = async (index, label, mobile, valid) => {
    const editButtons = page.getByRole("button", { name: "ערוך", exact: true });
    await editButtons.nth(index).click();
    const field = page.getByRole("spinbutton", { name: label, exact: true });
    const save = button("שמור");
    await field.waitFor();
    const before = await expenses();
    for (const wrong of ["-1", "10.001", ""]) {
      await field.fill(wrong);
      assert.ok(await save.isDisabled());
      assert.equal(await field.getAttribute("aria-invalid"), "true");
    }
    assert.deepEqual(await expenses(), before);
    await field.fill(valid);
    await save.click();
    await field.waitFor({ state: "hidden" });
    const after = (await expenses())[index];
    assert.equal(after.id, before[index].id);
    assert.equal(after.meal_price ?? after.price, Number(valid));
    console.log(
      "PASS",
      mobile ? "mobile" : "desktop",
      "rejects negative, sub-agora and empty prices, saves",
      valid,
    );
  };
  await premium();
  await page.reload();
  await manual.waitFor();
  await edit(1, "מחיר למנה או לאורח", true, "2.01");
  await page.setViewportSize({ width: 1366, height: 860 });
  await edit(0, "מחיר ההוצאה", false, "0");
  await open();
  for (let i = 0; i < 6; i++) await row(i).check();
  const quantity = (i) => dialog.getByLabel("כמות " + names[i], { exact: true });
  assert.equal(await quantity(3).inputValue(), "3");
  await quantity(4).fill("2");
  await quantity(5).fill("4");
  await dialog.getByText("197.97 ₪", { exact: true }).waitFor();
  await publish(revision, 1);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await dialog.getByText(/פורסמה גרסה/).waitFor();
  assert.equal(await price(0, "אירוע").inputValue(), "10.11");
  assert.equal(await quantity(4).inputValue(), "2");
  const priorPosts = posted.length;
  await add.dblclick();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(posted.length, priorPosts + 1);
  const saved = (await expenses()).slice(4);
  assert.deepEqual(
    saved.map((r) => [r.price, r.meal_price]),
    [
      [10.11, null],
      [0, 2.02],
      [0, 3.03],
      [12.12, null],
      [10.1, null],
      [24.24, null],
    ],
  );
  await page.reload();
  await manual.waitFor();
  await page.getByText("274.27 ₪", { exact: true }).first().waitFor();
  await open();
  await row(0).waitFor();
  assert.equal(await price(0, "אירוע").inputValue(), "11.11");
  await close();
  assert.deepEqual((await expenses()).slice(4), saved);
  console.log(
    "PASS six pricing models, pinned selection, current edition on reopen, correct total after reload",
  );
  // A non-confirming response must leave the dialog editable. A retry reuses IDs.
  await open();
  await row(2).check();
  const noReceipt = async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await page.unroute(write, noReceipt);
    return route.fulfill({ status: 201, json: [] });
  };
  await page.route(write, noReceipt);
  const empty = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().includes("/rest/v1/expenses?"),
  );
  await add.click();
  await empty;
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent.includes("הוסף לטבלה") && !b.disabled,
    ),
  );
  assert.equal((await expenses()).length, 10);
  const attempt = posted.at(-1)[0].id;
  await add.click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(posted.at(-1)[0].id, attempt);
  assert.equal((await expenses()).at(-1).id, attempt);
  console.log("PASS empty receipt is not a success, retry retains the same ID");
  await page.route(
    rpc,
    (route) => route.fulfill({ status: 403, json: { message: "fixture unavailable" } }),
    { times: 1 },
  );
  await open();
  await dialog.getByText(/לא ניתן לטעון את מחירון המערכת/).waitFor();
  assert.equal(await dialog.getByRole("checkbox").count(), 0);
  await button("הציגו הוצאות לדוגמה", dialog).click();
  await dialog.getByText(/המחירים להמחשה בלבד/).waitFor();
  assert.equal((await expenses()).length, 11);
  console.log("PASS catalog error hides cached edition, examples require explicit selection");

  // The previous deployed client multiplied the decimal price directly.
  // A valid unit price can then produce a payload outside the DB's agorot constraint.
  const invitation = "הזמנות מודפסות (לכרטיס)";
  const beforeInvitations = posted.length;
  await dialog.getByRole("checkbox", { name: invitation, exact: true }).check();
  await dialog.getByLabel("כמות " + invitation, { exact: true }).fill("30");
  await dialog.getByLabel("מחיר " + invitation + " למוזמן", { exact: true }).fill("8.05");
  await dialog.getByText("241.5 ₪", { exact: true }).first().waitFor();
  assert.equal(posted.length, beforeInvitations, "No write before explicit approval");
  await add.click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(posted.length, beforeInvitations + 1);
  const [invoice] = posted.at(-1);
  assert.equal(invoice.price, 241.5);
  assert.equal(invoice.meal_price, null);
  assert.equal(invoice.name, invitation + " × 30");
  const persisted = (await expenses()).find((row) => row.id === invoice.id);
  assert.equal(persisted.price, 241.5);
  const legacy = await user.client.from("expenses").insert([
    {
      event_id: id,
      name: invoice.name,
      price: 8.05 * 30,
      category: invoice.category,
      position: 12,
    },
  ]);
  assert.equal(legacy.error?.code, "23514", "Legacy multiplication must fail at the DB boundary");
  assert.ok(legacy.error.message.includes("expenses_fixed_price_valid"));
  const unchanged = await expenses();
  assert.equal(unchanged.length, 12);
  assert.equal(unchanged.find((row) => row.id === invoice.id).price, 241.5);
  console.log("PASS 30 printed invitations at 8.05 saved as 241.50, legacy payload rejected");
} finally {
  try {
    await browser.close();
    if (admin) {
      assert.match(admin.id, /^[a-f0-9-]{36}$/);
      db(
        "delete from private.market_catalog_revisions where published_by='" +
          admin.id +
          "'::uuid and version in ('" +
          versions.join("','") +
          "');",
      );
      checked(
        await service.from("user_roles").delete().eq("user_id", admin.id).eq("role", "admin"),
        "remove test admin",
      );
    }
  } finally {
    await cleanupAccounts();
  }
  assert.equal(db(count), "0");
}
