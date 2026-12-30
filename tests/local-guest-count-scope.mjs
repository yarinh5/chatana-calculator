// node tests/local-guest-count-scope.mjs <wedding-os-qa-sync directory> [Playwright root] --realtime [--webkit]
import assert from "node:assert/strict";
import { localAuthFixture } from "./local-auth-fixture.mjs";

if (!process.argv.includes("--realtime")) throw Error("Requires the local sync stack");
const { API_URL, app, account, checked, cleanupAccounts, chromium, webkit } =
  localAuthFixture(false);
const mobile = process.argv.includes("--webkit");
const browser = await (mobile ? webkit : chromium).launch();
let stage = "seed independent invitation lists and manual counts";

async function seed(owner, listed, manual) {
  const [{ event_id: id }] = await owner.rpc("list_my_workspace_access");
  checked(
    await owner.client
      .from("guest_settings")
      .update({ total_invited: manual, attendance_rate: 100, reserve: 0, avg_envelope_price: 300 })
      .eq("event_id", id)
      .select("event_id")
      .single(),
    "guest settings",
  );
  await owner.rpc("create_workspace_guest", {
    _event_id: id,
    _full_name: "קבוצה לבדיקת תקציב",
    _group_size: listed,
  });
  checked(
    await owner.client.from("expenses").insert({
      event_id: id,
      category: "venue",
      name: "מנה",
      price: 0,
      meal_price: 100,
    }),
    "meal",
  );
  return id;
}

try {
  // Cleanup removes the editor before the owner of the shared workspace.
  const owner = await account();
  const editor = await account();
  const personal = await seed(editor, 5, 120);
  const shared = await seed(owner, 7, 180);
  const [{ token }] = await owner.rpc("create_event_invitation", {
    _event_id: shared,
    _email: editor.email,
    _role: "editor",
  });
  await editor.rpc("accept_event_invitation", { _token: token });

  const page = await browser.newPage({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 860 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(12000);
  await page.route("**/*", (route) =>
    [app, API_URL].includes(new URL(route.request().url()).origin)
      ? route.continue()
      : route.abort(),
  );
  await page.routeWebSocket("**/*", (ws) => ws.close());
  const picker = page.getByLabel("בחירת Workspace");
  const linked = page.getByRole("button", { name: /מסונכרן מרשימת המוזמנים/ });
  const manual = page.getByRole("button", { name: /חישוב ידני/ });
  const forecast = page.getByRole("region", { name: "תחזית כספית" });
  const base = page.getByRole("group", { name: "תרחיש בסיס · נתוני האירוע" });
  const result = page.getByRole("heading", { name: "תוצאת התרחיש הקיים" }).locator("..");
  async function login(user) {
    await page.locator('input[type="email"]').fill(user.email);
    await page.locator('input[type="password"]').fill(user.password);
    await page.getByRole("button", { name: "התחבר", exact: true }).click();
    await page.waitForURL(app + "/dashboard");
  }
  async function checkBudget(source, count, total) {
    await source.waitFor();
    await forecast.getByText(total, { exact: true }).waitFor();
    const invited = page.getByRole("spinbutton", { name: "מספר מוזמנים", exact: true });
    assert.equal(await invited.inputValue(), count);
    assert.equal(await invited.isDisabled(), source === linked);
  }
  async function checkScenario(count, total) {
    await result.getByText(total, { exact: true }).waitFor();
    assert.equal(await base.getByRole("spinbutton", { name: /מספר מוזמנים/ }).inputValue(), count);
  }

  stage = "manual count in personal calculator";
  await page.goto(app + "/login");
  await login(editor);
  await picker.selectOption(personal);
  await checkBudget(linked, "5", "500 ₪");
  await linked.click();
  await checkBudget(manual, "120", "12,000 ₪");
  stage = "shared calculator still uses its list";
  await picker.selectOption(shared);
  await checkBudget(linked, "7", "700 ₪");
  stage = "return to personal calculator restores manual choice";
  await picker.selectOption(personal);
  await checkBudget(manual, "120", "12,000 ₪");

  stage = "manual baseline after navigation";
  await page.goto(app + "/scenarios");
  await checkScenario("120", "12,000 ₪");
  stage = "live simulator switch to shared list";
  await picker.selectOption(shared);
  await checkScenario("7", "700 ₪");
  stage = "live simulator switch back to personal manual count";
  await picker.selectOption(personal);
  await checkScenario("120", "12,000 ₪");

  stage = "editor selects manual count in shared calculator";
  await page.goto(app + "/dashboard");
  await picker.selectOption(shared);
  await checkBudget(linked, "7", "700 ₪");
  await linked.click();
  await checkBudget(manual, "180", "18,000 ₪");
  stage = "owner on the same browser retains the default shared list";
  if (mobile) {
    await page.getByRole("button", { name: /תפריט/ }).click();
    await page.getByRole("menuitem", { name: "התנתק", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "התנתק", exact: true }).click();
  }
  await page.waitForURL(app + "/login");
  await login(owner);
  await checkBudget(linked, "7", "700 ₪");
  await page.goto(app + "/scenarios");
  await checkScenario("7", "700 ₪");
  stage = "legacy device setting moves once to the active owner's workspace";
  await page.evaluate(() => localStorage.setItem("wb-link-guests", "0"));
  await page.reload();
  await checkScenario("180", "18,000 ₪");
  assert.equal(await page.evaluate(() => localStorage.getItem("wb-link-guests")), null);
  await page.goto(app + "/dashboard");
  await checkBudget(manual, "180", "18,000 ₪");
  console.log(
    "PASS",
    mobile ? "WebKit mobile" : "Chromium desktop",
    "guest count source and meal totals by workspace and user in the calculator and simulator",
  );
} catch {
  throw Error("Guest count scope failed at " + stage);
} finally {
  try {
    await browser.close();
  } finally {
    await cleanupAccounts();
  }
}
