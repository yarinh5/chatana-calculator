// node tests/local-contact-greeting-review.mjs <isolated sync QA directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Isolated local sync QA required");
const { API_URL, app, account, chromium, webkit, cleanupAccounts } = localAuthFixture(false);
const browser = await (process.argv.includes("--webkit") ? webkit : chromium).launch();
const button = (root, name) => root.getByRole("button", { name, exact: true });
const phone = (i) => "050" + (1250000 + i);
const localNumber = (i) => "+972" + phone(i).slice(1);
const count = 103;
const people = Array.from({ length: count }, (_, i) => ({
  name: [1, 101].includes(i) ? "משפחת לוי" : "קבוצה " + i,
  greeting: [1, 101].includes(i) ? "" : i === 99 ? "שירה" : "אור",
  phone: phone(i),
}));

async function exercise(mobile) {
  const owner = await account();
  const [{ event_id }] = await owner.rpc("list_my_workspace_access");
  const list = () => owner.rpc("list_workspace_guest_recipient_names", { _event_id: event_id });
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 860 },
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const writes = [];
  try {
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (![app, API_URL].includes(url.origin)) return route.abort();
      if (request.method() === "POST" && url.pathname.endsWith("/rpc/import_workspace_contacts"))
        writes.push(request.postDataJSON()._contacts.length);
      return route.continue();
    });
    await context.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:(8097|45321)\/)/, (ws) => ws.close());
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    await page.goto(app + "/login");
    await page.locator('input[type="email"]').fill(owner.email);
    await page.locator('input[type="password"]').fill(owner.password);
    await button(page, "התחבר").click();
    await page.waitForURL(app + "/dashboard");
    await page.goto(app + "/guests");
    await button(page, "ייבוא אנשי קשר מהטלפון").click();
    const dialog = page.getByRole("dialog", { name: "ייבוא אנשי קשר להזמנה" });
    await dialog
      .locator("input[type=file]")
      .first()
      .setInputFiles({
        name: "contacts.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(
          "Name,Given Name,Phone\n" +
            people.map(({ name, greeting, phone }) => [name, greeting, phone].join(",")).join("\n"),
        ),
      });
    await dialog.getByText(people[0].name, { exact: true }).waitFor();
    await dialog.getByRole("tab", { name: "סקירה ושמירה" }).click();
    await button(dialog, "סימון להזמנה (103)").click();
    await button(dialog, "בדיקת שמות לפנייה").click();
    const review = page.getByRole("dialog", { name: "שמות לפנייה אישית" });
    const field = (i) =>
      review
        .getByRole("listitem")
        .filter({ hasText: localNumber(i) })
        .getByRole("textbox");
    await field(1).fill("דנה");
    const nav = review.getByRole("navigation");
    await button(nav, "הבא").click();
    await field(99).fill("שירה2");
    await button(nav, "הבא").click();
    await field(101).waitFor();
    const search = review.getByRole("searchbox", { name: "חיפוש שם או טלפון לפנייה" });
    assert.equal(await search.count(), 1, "Cannot locate a missing greeting across pages");
    const missing = review.getByRole("checkbox", { name: /ללא הצעת שם/ });
    await missing.check();
    assert.equal(await review.getByRole("listitem").count(), 2);
    assert.equal(await field(1).inputValue(), "דנה");
    await search.fill("050-1250101");
    assert.equal(await review.getByRole("listitem").count(), 1);
    await field(101).pressSequentially("רוני");
    assert.equal(await field(101).inputValue(), "רוני");
    await search.fill("אין התאמה");
    await review.getByText("אין אנשי קשר שמתאימים לחיפוש ולסינון.").waitFor();
    await button(review, "ניקוי חיפוש וסינון").click();
    await search.fill("משפחת לוי");
    assert.equal(await field(101).inputValue(), "רוני");
    assert.equal(await field(1).inputValue(), "דנה");
    const apply = button(review, "החילו על הטיוטה");
    assert.ok(await apply.isDisabled());
    await review.getByRole("button", { name: /בדקו את השם עבור קבוצה 99/ }).click();
    await field(99).waitFor();
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("aria-invalid") === "true",
    );
    assert.ok(
      await field(99).evaluate((el) => {
        const list = el.closest("ul").getBoundingClientRect();
        const input = el.getBoundingClientRect();
        return list.top <= input.top && input.bottom <= list.bottom;
      }),
    );
    await field(99).fill("נעמה");
    await search.fill("שירה");
    assert.equal(await field(99).inputValue(), "נעמה");
    assert.ok(
      await review.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await apply.click();
    await dialog.getByText(/103 מתוך 103 עם שם לפנייה בטיוטה/).waitFor();
    assert.deepEqual(writes, []);
    assert.deepEqual(await list(), []);
    await button(dialog, "שמור 103 מוזמנים שנבחרו").click();
    await dialog.getByText("מוזמן נשמר", { exact: true }).first().waitFor();
    const persisted = await list();
    assert.deepEqual(writes, [100, 3]);
    assert.equal(persisted.length, count);
    const names = new Map(persisted.map((row) => [row.phone_snapshot, row.first_name]));
    const edits = new Map([
      [1, "דנה"],
      [99, "נעמה"],
      [101, "רוני"],
    ]);
    people.forEach((person, index) =>
      assert.equal(names.get(localNumber(index)), edits.get(index) ?? person.greeting),
    );
    console.log(
      "PASS greetings",
      mobile ? "mobile" : "desktop",
      "103 saved, same name, missing, search, hidden errors, focus, both batches",
    );
  } finally {
    await context.close();
  }
}
try {
  for (const mobile of [true, false]) await exercise(mobile);
} finally {
  await browser.close();
  await cleanupAccounts();
}
