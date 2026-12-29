// Start tests/local-browser-qa.mjs, then pass the isolated wedding-os-qa directory and Playwright root.
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

const { API_URL, app, service, chromium, checked, account, cleanupAccounts } =
  localAuthFixture(false);
const browser = await chromium.launch();
try {
  const owner = await account();
  const client = owner.client;
  const { id } = checked(
    await client.from("events").select("id").eq("owner_id", owner.id).single(),
    "event",
  );
  checked(
    await client
      .from("guest_settings")
      .update({ total_invited: 120, attendance_rate: 75, reserve: 5, avg_envelope_price: 400 })
      .eq("event_id", id)
      .select()
      .single(),
    "settings",
  );
  const [group] = await owner.rpc("create_workspace_guest", {
    _event_id: id,
    _full_name: "QA group",
    _group_size: 5,
  });
  checked(await client.from("event_budget_plans").insert({ event_id: id, amount: 20000 }), "plan");
  const vendor = checked(
    await client
      .from("vendors")
      .insert({ event_id: id, business_name: "QA vendor", category: "photo" })
      .select("id")
      .single(),
    "vendor",
  );
  checked(
    await client.from("expenses").insert([
      {
        event_id: id,
        name: "QA meal",
        category: "venue",
        price: 0,
        meal_price: 100,
        vendor_id: null,
      },
      {
        event_id: id,
        name: "QA fixed",
        category: "music",
        price: 123.45,
        meal_price: null,
        vendor_id: null,
      },
      {
        event_id: id,
        name: "QA photo",
        category: "photo",
        price: 9000.02,
        meal_price: null,
        vendor_id: vendor.id,
      },
    ]),
    "expenses",
  );
  const snapshot = async () =>
    Promise.all(
      ["guest_settings", "event_budget_plans", "expenses", "guests", "vendors"].map(async (table) =>
        checked(await client.from(table).select("*").eq("event_id", id), table).sort((a, b) =>
          String(a.id).localeCompare(String(b.id)),
        ),
      ),
    );
  const before = await snapshot();
  for (const mobile of [false, true]) {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 860 },
      isMobile: mobile,
      hasTouch: mobile,
      serviceWorkers: "block",
      reducedMotion: "reduce",
    });
    const writes = [];
    const errors = [];
    let simulator = false;
    await context.route("**/*", (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (![app, API_URL].includes(url.origin)) return route.abort();
      if (
        simulator &&
        url.pathname.startsWith("/rest/v1/") &&
        !["GET", "HEAD", "OPTIONS"].includes(req.method()) &&
        !["/rest/v1/rpc/list_workspace_guests", "/rest/v1/rpc/list_my_workspace_access"].includes(
          url.pathname,
        )
      ) {
        writes.push(url.pathname);
        return route.abort();
      }
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|54321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    page.on("pageerror", (error) => errors.push(error.name));
    const button = (name, root = page) =>
      root.getByRole("button", { name, exact: typeof name === "string" });
    const navigate = async (name) => {
      if (mobile) {
        await button(/תפריט/).click();
        await page.getByRole("menuitem", { name, exact: true }).click();
      } else await page.getByRole("link", { name, exact: true }).click();
    };
    const base = page.getByRole("group", { name: "תרחיש בסיס · נתוני האירוע" });
    const choice = page.getByRole("group", { name: "חלופה 1", exact: true });
    const price = (root, label) => root.getByRole("spinbutton", { name: label });
    const result = page.getByRole("heading", { name: "תוצאת התרחיש הקיים" }).locator("..");
    const read = (label) => result.getByText(label, { exact: true }).locator("+ dd").innerText();
    const fit = async () =>
      assert.equal(
        await page.evaluate(
          () =>
            document.documentElement.dir === "rtl" &&
            document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
    const calculator = page.getByRole("region", { name: "תחזית כספית" });
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button("התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await calculator.getByText("10,023.47 ₪", { exact: true }).waitFor();
    await button(/מסונכרן מרשימת המוזמנים/).click();
    await calculator.getByText("18,623.47 ₪", { exact: true }).waitFor();
    await page
      .getByRole("region", { name: "מדד מצב החתונה" })
      .getByText(/רשימת המוזמנים \(5\)/)
      .waitFor();
    await button("איך כדאי לבחון את התקציב?").click();
    await button("הצגת חישוב").click();
    await page
      .getByRole("region", { name: "תוצאות החישוב" })
      .getByText(/18,623\.47/)
      .first()
      .waitFor();
    simulator = true;
    await navigate("סימולציות");
    await result.getByText("הוצאות צפויות").waitFor();
    await price(base, /מסגרת תקציב/)
      .and(page.locator('input[value="20000"]'))
      .waitFor();
    const values = [
      await price(base, /מספר מוזמנים/).inputValue(),
      await price(base, /יתר העלויות/).inputValue(),
      await read("הוצאות צפויות"),
    ];
    console.log("Saved manual count, unlinked price and simulator total", values);
    assert.deepEqual(values, ["120", "123.45", "18,623.47 ₪"]);
    assert.equal(await read("מגיעים לפי שיעור ההגעה"), "90");
    assert.equal(await read("מתנה ממוצעת לאיזון"), "206.93 ₪");
    assert.equal(await read("רווח או הפסד צפוי"), "17,376.53 ₪");
    await button("העתק מהתרחיש הקיים", choice).click();
    await price(choice, /אורחים בפועל/).fill("80");
    const comparison = page
      .getByRole("heading", { name: "השוואת חלופה 1 לתרחיש הקיים" })
      .locator("..");
    await comparison.getByText("1,000 ₪", { exact: true }).waitFor();
    assert.match(await comparison.innerText(), /-3,000 ₪/);
    await button("הוסף חלופה מנתוני הבסיס").click();
    await page
      .getByRole("heading", { name: "תוצאת חלופה 2" })
      .locator("..")
      .getByText("18,623.47 ₪", { exact: true })
      .waitFor();
    await fit();
    await price(choice, /יתר העלויות/).fill("10.001");
    await page
      .getByRole("alert")
      .filter({ hasText: /אגורות/ })
      .waitFor();
    assert.equal(await comparison.getByText("חיסכון אפשרי בהוצאות").count(), 0);
    await price(choice, /יתר העלויות/).fill("10.01");
    await comparison.getByText("חיסכון אפשרי בהוצאות").waitFor();
    await navigate("סקירה ותקציב");
    simulator = false;
    await calculator.getByText("18,623.47 ₪", { exact: true }).waitFor();
    await button(/חישוב ידני/).click();
    await calculator.getByText("10,023.47 ₪", { exact: true }).waitFor();
    simulator = true;
    await navigate("סימולציות");
    await result.getByText("10,023.47 ₪", { exact: true }).waitFor();
    assert.equal(await price(base, /מספר מוזמנים/).inputValue(), "5");
    assert.equal(await read("מגיעים לפי שיעור ההגעה"), "4");
    await button("העתק מהתרחיש הקיים", choice).click();
    // Both results are individually representable, their profit difference is not.
    await price(base, /יתר העלויות/).fill("50000000000000");
    await price(choice, /אורחים בפועל/).fill("1");
    await price(choice, /מתנה ממוצעת/).fill("50000000000000");
    await comparison.getByRole("alert").waitFor();
    await fit();
    await price(base, /יתר העלויות/).fill("123.45");
    await comparison.getByText("חיסכון אפשרי בהוצאות").waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(await snapshot(), before);
    if (mobile) {
      // Start a separate Premium scenario only after comparing the original Trial snapshot.
      simulator = false;
      await navigate("סקירה ותקציב");
      await button(/מסונכרן מרשימת המוזמנים/).click();
      await calculator.getByText("18,623.47 ₪", { exact: true }).waitFor();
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
        "local Premium",
      );
      await owner.rpc("update_workspace_guest_attendance", {
        _guest_id: group.id,
        _arrived: true,
        _arrived_count: 2,
      });
      const premiumSnapshot = await snapshot();
      simulator = true;
      await page.goto(app + "/scenarios");
      await result.getByText("9,823.47 ₪", { exact: true }).waitFor();
      assert.equal(await read("אורחים בפועל"), "2");
      assert.equal(await price(base, /מספר מוזמנים/).inputValue(), "120");
      await price(base, /אורחים בפועל/).fill("");
      await result.getByText("18,623.47 ₪", { exact: true }).waitFor();
      assert.equal(await read("מגיעים לפי שיעור ההגעה"), "90");
      assert.deepEqual(await snapshot(), premiumSnapshot);
      assert.deepEqual(writes, []);
      assert.deepEqual(errors, []);
      console.log(
        "PASS Premium uses complete attendance independently, clearing the override restores the manual forecast",
      );
    }
    await context.close();
    console.log(
      "PASS",
      mobile ? "mobile" : "desktop",
      "linked/manual forecasts, advisor, comparison recovery and no event mutations",
    );
  }
} finally {
  await browser.close();
  await cleanupAccounts();
}
