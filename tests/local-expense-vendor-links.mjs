// Start tests/local-browser-qa.mjs, then run this file with the same wedding-os-qa
// directory and, optionally, the Playwright package root.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, chromium, checked, account, cleanupAccounts } = localAuthFixture(false);
let stage = "setup";
const failures = [];

async function exercise(browser, mobile) {
  const layout = mobile ? "mobile" : "desktop";
  stage = layout + " fixture";
  const user = await account();
  const [{ event_id }] = await user.rpc("list_my_workspace_access");
  const vendors = checked(
    await user.client
      .from("vendors")
      .insert(
        ["א", "ב", "ג"].map((letter) => ({
          event_id,
          category: "צילום",
          business_name: "צלם " + letter,
        })),
      )
      .select("id,business_name"),
    "create vendors",
  );
  const [a, b, c] = ["א", "ב", "ג"].map(
    (letter) => vendors.find((v) => v.business_name === "צלם " + letter).id,
  );
  const name = "צילום לאירוע";
  const renamed = "צילום סטילס";
  const { id } = checked(
    await user.client
      .from("expenses")
      .insert({ event_id, name, category: "photo", price: 4321.25, vendor_id: a })
      .select("id")
      .single(),
    "create linked expense",
  );
  const scoped = (query) => query.eq("event_id", event_id).eq("id", id);
  const changeLink = async (vendor_id, price) =>
    checked(
      await scoped(user.client.from("expenses").update({ vendor_id, price })).select("id").single(),
      "change link from another session",
    );
  async function verify(vendorId, price = 4321.25) {
    const row = checked(
      await scoped(user.client.from("expenses").select("name,price,vendor_id")).single(),
      "read saved expense",
    );
    if (row.vendor_id !== vendorId || row.name !== renamed || row.price !== price)
      failures.push(stage + " persisted unexpected expense");
  }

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
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const button = (label) => page.getByRole("button", { name: label, exact: true });
    const edit = button("ערוך");
    const save = button("שמור");
    const editor = page
      .getByRole("spinbutton", { name: "מחיר ההוצאה", exact: true })
      .locator("xpath=ancestor::*[self::tr or self::div[select]][1]");
    const description = editor.getByRole("textbox");
    const vendor = editor.locator("select").filter({ has: page.locator('option[value=""]') });
    async function openEditor(expected) {
      await edit.click();
      await vendor.locator('option[value="' + expected + '"]').waitFor({ state: "attached" });
      assert.ok((await vendor.inputValue()) === expected);
    }
    stage = layout + " login";
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(user.email);
    await page.locator('input[type="password"]').fill(user.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");

    stage = layout + " preserve concurrent reassignment on rename";
    await openEditor(a);
    await description.fill(renamed);
    await changeLink(b, 4199.99);
    await save.click();
    await edit.waitFor();
    await verify(b, 4199.99);

    stage = layout + " reject stale reassignment";
    await changeLink(a, 4321.25);
    await page.reload();
    await openEditor(a);
    await vendor.selectOption(c);
    await changeLink(b);
    await save.click();
    const warning = page.locator("[data-sonner-toast]").filter({ hasText: /ספק|הוצאה/ });
    await Promise.race([warning.waitFor(), edit.waitFor()]);
    await verify(b);
    if (
      !(await warning.isVisible()) ||
      !(await vendor.isVisible()) ||
      (await vendor.inputValue()) !== c
    )
      failures.push(stage + " missing warning or lost draft");

    stage = layout + " unlink current vendor";
    // Reset the fixture after a failed baseline case so unlink is still exercised.
    if (failures.length) await changeLink(b);
    await page.reload();
    await openEditor(b);
    await vendor.selectOption("");
    await save.click();
    await edit.waitFor();
    await verify(null);

    stage = layout + " reject stale price";
    await edit.click();
    const price = editor.getByRole("spinbutton", { name: "מחיר ההוצאה", exact: true });
    await price.fill("4200");
    await changeLink(null, 4010.3);
    await save.click();
    await Promise.race([warning.waitFor(), edit.waitFor()]);
    await verify(null, 4010.3);
    if (!(await price.isVisible()) || (await price.inputValue()) !== "4200")
      failures.push(stage + " lost price draft");

    stage = layout + " reject stale deletion after a link change";
    await page.reload();
    await button("מחק").click();
    const heading = page.getByRole("heading", { name: "למחוק את ההוצאה?" });
    const confirm = heading.locator("..").getByRole("button", { name: "מחק", exact: true });
    await confirm.waitFor();
    await changeLink(b, 4010.3);
    await confirm.click();
    // The confirm button changes its name while the request is still pending.
    await heading.waitFor({ state: "hidden" });
    await warning.waitFor();
    const remaining = checked(
      await scoped(user.client.from("expenses").select("vendor_id,price")),
      "verify stale delete",
    );
    if (remaining.length !== 1 || remaining[0].vendor_id !== b || remaining[0].price !== 4010.3)
      failures.push(stage + " unexpectedly deleted");
    if (remaining.length) {
      stage = layout + " fresh delete";
      await page.reload();
      await button("מחק").click();
      await confirm.click();
      await heading.waitFor({ state: "hidden" });
      assert.equal(
        checked(await scoped(user.client.from("expenses").select("id")), "verify fresh delete")
          .length,
        0,
      );
    }
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch();
try {
  await exercise(browser, false);
  await exercise(browser, true);
} catch {
  throw Error("Local expense link check failed at " + stage);
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
assert.deepEqual(failures, []);
console.log(
  "PASS desktop and mobile expense rename, vendor and price conflicts, fresh unlink and safe delete",
);
